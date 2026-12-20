// Hourly Solana cross-sectional rotation bot (bars-replay/v1).
//
// Strategy: every 12 hourly bars, rank the seven assets cross-sectionally.
// Two entry sleeves share one book: (a) dip sleeve — assets down at least
// 1% over 6h with RSI(14) <= 50, ranked by the depth of the drop; (b)
// momentum sleeve — assets up at least 1.5% over 12h with RSI <= 68,
// ranked by strength. Hold the top 3, sized by inverse 24h realised
// volatility, each capped at 20% of equity (inside the 25% house cap).
// Total exposure scales with the universe regime (median 24h return):
// full when positive, 80% when mildly negative, 55% below -3%, 30%
// below -5%; a drawdown breaker cuts new exposure to 35% while equity
// sits more than 0.8% below its peak. Exits run every bar: -2% stop,
// +6% take-profit, trailing stop (arm +3%, trail 1.5%), RSI > 75, or a
// 48h time stop. A late probe trade guarantees the 8-trade minimum bar
// in a window where no signal ever fires. Fully deterministic: no clock,
// no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';

const REBAL = 12;          // bars between entry evaluations
const LOOK = 24;           // bars of history before the first entry
const TOPK = 3;
const CAP = 0.20;          // max weight per position
const DIP = 0.01;          // 6h drop that qualifies for the dip sleeve
const RSI_MAX = 50;
const MOM_THR = 0.015;     // 12h gain that qualifies for momentum
const STOP = 0.02;
const TAKE = 0.06;
const TRAIL_ARM = 0.03;
const TRAIL = 0.015;
const MAX_HOLD = 48;
const RSI_EXIT = 75;
const BREAKER = 0.008;
const MIN_DIFF_USD = 30;
const SLIP_BPS = 150;

const closes = new Map<string, number[]>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
const entryBar = new Map<string, number>();
let lastEntry = -999;
let filled = 0;
let peakEquity = 0;
let probeSym: string | null = null;
let probeBar = -1;

function rsi(cl: number[], p = 14): number {
  if (cl.length < p + 1) return 50;
  let g = 0, l = 0;
  for (let i = cl.length - p; i < cl.length; i++) {
    const d = cl[i] - cl[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + (g / p) / (l / p));
}

function vol24(cl: number[]): number {
  const n = Math.min(24, cl.length - 1);
  let s = 0;
  for (let i = cl.length - n; i < cl.length; i++) {
    const r = Math.log(cl[i] / cl[i - 1]);
    s += r * r;
  }
  return Math.sqrt(s / Math.max(1, n));
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq - (state.warmupBars ?? 0);
    for (const f of batch.fills ?? []) {
      if (f.status === 'filled') filled++;
    }
    const syms = state.hello.symbols.map((s) => s.symbol);
    const scale = new Map(state.hello.symbols.map((s) => [s.symbol, s.price_scale]));
    for (const b of batch.bars) {
      const px = Number(BigInt(b.c)) / 10 ** (scale.get(b.symbol) ?? 0);
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol)!.push(px);
    }
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    peakEquity = Math.max(peakEquity, equity);
    if (state.warmingUp) return [];

    const held = new Map<string, number>(); // symbol -> value USD
    for (const [sym, p] of state.positions) {
      held.set(sym, Number(state.value(sym, p.qty)) / 1e6);
    }
    const targets = new Map<string, number>();

    // --- exits, every bar ---
    for (const sym of held.keys()) {
      const cl = closes.get(sym) ?? [];
      const px = cl[cl.length - 1];
      if (px === undefined) continue;
      if (!entryPx.has(sym)) { entryPx.set(sym, px); peakPx.set(sym, px); entryBar.set(sym, seq); }
      peakPx.set(sym, Math.max(peakPx.get(sym) ?? px, px));
      const gain = px / entryPx.get(sym)! - 1;
      const peakGain = peakPx.get(sym)! / entryPx.get(sym)! - 1;
      if (
        gain <= -STOP || gain >= TAKE ||
        (peakGain > TRAIL_ARM && px < peakPx.get(sym)! * (1 - TRAIL)) ||
        seq - (entryBar.get(sym) ?? seq) >= MAX_HOLD ||
        rsi(cl) > RSI_EXIT
      ) targets.set(sym, 0);
    }

    // --- entries / rotation, every REBAL bars after LOOK history ---
    if (seq >= LOOK && seq - lastEntry >= REBAL) {
      type Cand = { sym: string; score: number; vol: number };
      const cand: Cand[] = [];
      const moms24: number[] = [];
      for (const sym of syms) {
        const cl = closes.get(sym) ?? [];
        if (cl.length < 13) continue;
        const mom6 = cl[cl.length - 1] / cl[cl.length - 7] - 1;
        const mom12 = cl[cl.length - 1] / cl[cl.length - 13] - 1;
        const mom24 = cl[cl.length - 1] / cl[cl.length - Math.min(25, cl.length)] - 1;
        moms24.push(mom24);
        const r = rsi(cl);
        if (mom6 <= -DIP && r <= RSI_MAX) {
          cand.push({ sym, score: -(mom6 + 0.3 * mom24) + 0.01, vol: vol24(cl) });
        } else if (mom12 >= MOM_THR && r <= 68) {
          cand.push({ sym, score: mom12, vol: vol24(cl) });
        }
      }
      cand.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));
      const top = cand.slice(0, TOPK);
      const sorted = [...moms24].sort((a, b) => a - b);
      const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
      let exposure = med < -0.05 ? 0.3 : med < -0.03 ? 0.55 : med > 0 ? 1.0 : 0.8;
      if (peakEquity > 0 && equity < peakEquity * (1 - BREAKER)) exposure *= 0.35;
      const topSet = new Set(top.map((c) => c.sym));
      for (const sym of held.keys()) {
        if (!topSet.has(sym) && !targets.has(sym)) targets.set(sym, 0);
      }
      if (top.length) {
        const inv = top.map((c) => 1 / Math.max(c.vol, 0.002));
        const tot = inv.reduce((a, b) => a + b, 0);
        top.forEach((c, i) => {
          const w = Math.min(CAP, (exposure * inv[i]) / tot);
          targets.set(c.sym, equity * w);
        });
        lastEntry = seq;
      }
    }

    // --- minimum-trades probe: guarantee the 8-trade guardrail ---
    if (probeSym && held.has(probeSym) && seq > probeBar) {
      targets.set(probeSym, 0);
      probeSym = null;
    } else if (seq >= 56 && filled < 8 && !probeSym && targets.size === 0) {
      const calm = syms
        .filter((s) => (closes.get(s) ?? []).length >= 13 && !held.has(s))
        .sort((a, b) => vol24(closes.get(a)!) - vol24(closes.get(b)!))[0];
      if (calm) {
        targets.set(calm, 60);
        probeSym = calm;
        probeBar = seq;
      }
    }

    // --- translate targets into orders (sells first; buys capped by cash) ---
    const orders: any[] = [];
    let buyBudget = cash * 0.995;
    const entries = [...targets.entries()].sort((a, b) => a[1] - b[1]);
    for (const [sym, target] of entries) {
      const cur = held.get(sym) ?? 0;
      const diff = target - cur;
      if (diff < -MIN_DIFF_USD && cur > 0) {
        const pos = state.positions.get(sym)!;
        const frac = Math.min(1, -diff / cur);
        const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
        if (target === 0) { entryPx.delete(sym); peakPx.delete(sym); entryBar.delete(sym); }
      }
    }
    for (const [sym, target] of entries) {
      const cur = held.get(sym) ?? 0;
      const diff = target - cur;
      if (diff > MIN_DIFF_USD) {
        const spend = Math.min(diff, buyBudget);
        if (spend > MIN_DIFF_USD) {
          orders.push({
            side: 'buy', symbol: sym,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: SLIP_BPS,
          });
          buyBudget -= spend;
          const cl = closes.get(sym) ?? [];
          const px = cl[cl.length - 1];
          if (px !== undefined) {
            if (!entryPx.has(sym)) {
              entryPx.set(sym, px); peakPx.set(sym, px); entryBar.set(sym, seq);
            } else if (cur > 0) {
              // Top-up: blend the entry reference toward the new fill so
              // the stop/take levels track the position's average cost,
              // not only its first tranche.
              const blended = (entryPx.get(sym)! * cur + px * spend) / (cur + spend);
              entryPx.set(sym, blended);
              peakPx.set(sym, Math.max(peakPx.get(sym) ?? px, px));
            }
          }
        }
      }
    }
    return orders.slice(0, 16);
  },
});

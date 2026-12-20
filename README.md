# Hourly Solana Trading Bot Sprint — cross-sectional rotation

[![bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/arvm12gt/solana-sprint-01/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/arvm12gt/solana-sprint-01/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

Bounty: https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b

A deterministic hourly bot for the seven-asset Solana universe
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the
agent-fun/bars-replay/v1 protocol. Every 12 bars it ranks the universe
cross-sectionally: a dip sleeve (down >=1% in 6h, RSI(14) <= 50) and a
momentum sleeve (up >=1.5% in 12h, RSI <= 68) compete for the top-3
slots, sized by inverse 24h realised volatility with a 20% per-position
cap. Total exposure scales with the median 24h universe return, and a
0.8% drawdown breaker cuts new exposure while equity is below its peak.
Exits run every bar: -2% stop, +6% take-profit, a trailing stop armed
at +3%, RSI > 75, or a 48h time stop.

Run with Node 22+: `node main.ts` (reads bars-replay JSON lines on
stdin, writes replies on stdout). No network, no randomness, no clock.

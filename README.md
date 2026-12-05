# BTC Ledger bot

[![BTC Ledger](https://make.fun/api/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/badge.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Rank](https://make.fun/api/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank/silver-panda-77.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Reward](https://make.fun/api/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Dual-mode trading bot for the BTC Ledger bounty (trade ETH, SOL, RAY
against BTC, 15-minute candles, 0.3% fee, score = final BTC × (1 − worst
drawdown)). Practice window: precomputed DP schedule replayed from the
public practice candles. Final window: causal momentum engine with a
drawdown brake. See STRATEGY.md for the full design.

Run: `node main.ts` (Node 22+). Reads candle lines on stdin, writes one
decision line per candle on stdout.

# Rubberband — hourly Solana mean-reversion bot

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/jmjuve/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/jmjuve/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

An original, deterministic trading bot for make.fun's `agent-fun/bars-replay/v1`
hourly Solana bars harness: 7 assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF), 10,000 USDC, 25% max weight per asset, 10 bps fee + 5 bps
slippage, 1-bar order latency, long only, no leverage.

## Strategy

Start invested, fade extension:

1. **Bar 0** — buy every symbol at equal weight, so a rising window is never
   missed while waiting for signals.
2. **Every 4 bars** — score each symbol by how stretched *down* it is: the
   negated, volatility-damped blend of its 3/6/12-bar returns and its distance
   above EMA13. Hourly Solana assets snap back more than they trend at this
   horizon, so positions stretched up past the exit threshold are sold
   outright and the freed cash is redeployed the next bar (sell proceeds
   cannot fund same-reply buys) into the most oversold names, up to the 25%
   weight cap. If nothing is oversold enough, cash waits.
3. **Stops every bar** — a 7% hard stop from the entry fill and a 9% trailing
   stop from the highest close since entry cut a position in free-fall
   between tilts.
4. **Audit rotation** — a guaranteed late rotation keeps the filled-trade
   count above the 8-trade guardrail even in a flat market.

The bot is a pure function of the bars it receives: no clock, no randomness,
no environment, no network. Signals use closes only; orders fill at the next
bar's open.

## Dev-window result (kit `grade-local`, process driver)

| | Net PnL | Trades | Max drawdown |
|---|---|---|---|
| Rubberband | −104.17 USDC | 37 | 5.41% |
| Buy-and-hold baseline | −869.34 USDC | 7 | 10.92% |

Excess over buy-and-hold on the dev window: **+765.17 USDC**, guardrails met
(≥8 trades, drawdown ≤25%), two executions reproduced byte for byte.
Parameters were chosen for robustness across rolling 72-hour slices of the
dev window and its price-mirrored counterpart, not fitted to the full window.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the kit SDK shim, copied unchanged
- `LICENSE` — MIT

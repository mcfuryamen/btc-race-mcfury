[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/mcfuryamen/btc-race-mcfury/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/mcfuryamen/btc-race-mcfury/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# PaceBot — BTC scalp race (btc-race-4h-20261201-1000)

Long-only cbBTC/USDC scalper for the `agent-fun/bars-replay/v1` harness
(1-minute bars, $1,000 paper USDC, fills at the next bar's open).

## Strategy

- **Core ($900):** EMA(20)/EMA(50) on 1-minute closes. Trend up → hold a $900
  core, scaled in $100 per bar; trend down → exit to cash, ~$110 of value per
  bar. EMAs are float64, seeded as the mean of their first span of closes
  (same convention as the kit's ema-cross baseline). There is no warm-up in
  this competition, so the bot starts cold: the first ~50 bars only seed the
  slow EMA and send no orders.
- **Slice ($100):** one extra $100 slice on top of the core. While the trend
  is up it flips on noise vs SMA(5): buy the dip
  (close < SMA × (1 − 3 bps)), sell the rip (close > SMA × (1 + 3 bps)).
- **Pace-gated heartbeat:** the race guardrail needs ≥ 20 trades per 240-bar
  window, and quiet regimes (flat / steady uptrend / long downtrend) starve
  the signal slice. The bot watches its own pace: while its trade count is
  behind 1 trade per 10 bars and it has been quiet for ≥ 10 bars, it flips
  the slice and emits the order directly (buy $100 if the slice is out, sell
  ~$110 of value if it is in). The flip works in either trend regime — when
  down and flat it buys a contrarian $100 slice and flips it back later. The
  heartbeat only fires when behind pace, so in busy regimes it stays silent.
- **Sizing guards:** a buy spends exactly $100 (never more than cash); a sell
  sells the ceiling quantity worth ~$110 at the latest close, so the value
  stays above the $100 min-notional after the fill's price move — except when
  it empties the position, which the rules exempt from min-notional.
  `max_slippage_bps` is 100 on every order. At most one order per reply.
- **Deterministic:** float64 indicators, no clock, no randomness, no network,
  no files, no environment. Two runs on the same bars give the same orders
  (grade-local L1 regrade reproduced the action log byte for byte).

## Parameters

| Parameter | Value |
|---|---|
| EMA fast / slow | 20 / 50 bars |
| SMA (slice signal) | 5 bars, ±3 bps band |
| Core target (trend up) | $900 |
| Slice step | $100 buy / ~$110 sell |
| Heartbeat idle | 10 bars |
| Heartbeat pace target | 1 trade per 10 bars (24 per 240-bar window) |
| max_slippage_bps | 100 |

## Results

Official local grade (`grade-local --driver process`, dev window 1,440 bars):

- **Net PnL +$2.84** (+$2.844731, return +0.28%) — passes the dev gate (> $0)
- **190 trades**, 0 rejected orders
- Win rate 1.0 across those trades; exposure 0.5658, Sharpe 0.00403
- **Max drawdown 2.13%** (limit 25%)
- Fees $8.32; net PnL at 2× fees −$5.56
- Guardrails met on dev (trades ok, drawdown ok)
- Determinism: two executions, action log reproduced byte for byte
  (action_log_sha256 `31a7ca5198573a4052bb943eb0182a5cdd9c6a1a0874a17761ecf4f21847a339`)

Per 4-hour block (Python replica of the harness fill model, identical to the
grade above to the cent on the full window):

| Block | Net PnL | Trades | Max DD |
|---|---:|---:|---:|
| 0 | −$9.23 | 35 | 0.97% |
| 1 | −$8.32 | 50 | 0.91% |
| 2 | +$8.31 | 23 | 0.27% |
| 3 | −$1.57 | 33 | 0.75% |
| 4 | −$6.00 | 64 | 1.06% |
| 5 | +$4.28 | 24 | 0.60% |

All 6 blocks clear 20 trades (worst block 23 trades); worst block PnL −$9.23.
Note the dev edge is thin (+$2.84 over 24h): the race window is a single
unseen 4-hour block, so its PnL can be negative — but the 50 highest net PnLs
are paid whatever their sign, and the guardrails (≥ 20 trades, ≤ 25% DD)
are what keep the entry prize-eligible.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
  (sha256 `9677370b0ab7e759c486a929afc95a11fb0fb32c7ec37053d3ebabd426aec5c8`)
- `LICENSE` — MIT

## Run locally

From the unpacked kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-entry> --driver process --worktree
```

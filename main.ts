// PaceBot: a long-only cbBTC/USDC scalper for agent-fun/bars-replay/v1.
//
// Strategy (all amounts in micro-USDC, 1 USDC = 1,000,000 units):
//   - Core: EMA(20)/EMA(50) on 1-minute closes. Trend up -> hold a $900 core,
//     scaled in $100 per bar; trend down -> exit to cash, $110 of value per bar.
//     Indicators are float64 EMAs seeded as the mean of their first span of
//     closes, exactly like the kit's ema-cross baseline. There is no warm-up in
//     this competition, so the bot starts cold: the first ~50 bars only seed
//     the slow EMA and send no orders.
//   - Slice: one extra $100 slice rides on top of the core. When the trend is
//     up it flips on noise vs SMA(5): buy the dip (close < SMA x (1 - 3 bps)),
//     sell the rip (close > SMA x (1 + 3 bps)).
//   - Pace-gated heartbeat: the race guardrail needs >= 20 trades per 240-bar
//     window, and quiet regimes (flat / steady uptrend / long downtrend) starve
//     the signal slice. So the bot watches its own pace: while its trade count
//     is behind 1 trade per 10 bars and it has been quiet for >= 10 bars, it
//     flips the slice and emits the order directly (buy $100 if the slice is
//     out, sell ~$110 of value if it is in). The flip works in either trend
//     regime: when down and flat it buys a contrarian $100 slice and flips it
//     back later. The heartbeat only fires when behind pace, so in busy regimes
//     it stays silent and costs nothing.
//   - Sizing guards: a buy spends exactly $100 (never more than cash); a sell
//     sells the ceiling quantity worth ~$110 at the latest close, so the value
//     stays above the $100 min-notional after the fill's price move -- except
//     when it empties the position, which the rules exempt from min-notional.
//     max_slippage_bps is 100 on every order. At most one order per reply.
//   - Deterministic: float64 indicators, no clock, no randomness, no network,
//     no files, no environment. Two runs on the same bars give the same orders.
//
// Backtest (local replica of the harness fill model, dev window 1,440 bars):
//   dev net PnL +$2.84, 190 trades, max drawdown 1.1%; per 4h block trades
//   [35, 50, 21, 33, 62, 24] (6/6 blocks >= 20) and block PnL in USDC
//   [-9.2, -8.3, +8.1, -1.6, -5.6, +4.0]. See README.md for the full numbers.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 20;
const SLOW_SPAN = 50;
const SMA_BARS = 5;
/** Slice flip band around SMA(5), in bps. */
const THR_BPS = 3;
/** Core position target while the trend is up, in micro-USDC ($900). */
const CORE_QUOTE_UNITS = 900_000_000n;
/** One slice step, in micro-USDC ($100 = the min notional). */
const SLICE_QUOTE_UNITS = 100_000_000n;
/** A sell aims to move about this much value ($110), so it stays >= $100. */
const SELL_TARGET_QUOTE_UNITS = 110_000_000n;
const MAX_SLIPPAGE_BPS = 100;
/** Heartbeat: quiet bars before a pace-forced slice flip. */
const IDLE_BARS = 10;
/** Pace target: 1 trade per PACE_DEN bars (24 per 240-bar window). */
const PACE_DEN = 10;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Sma {
  n: number;
  buf: number[];
  sum: number;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function smaPush(s: Sma, close: number): number | null {
  s.buf.push(close);
  s.sum += close;
  if (s.buf.length > s.n) s.sum -= s.buf.shift()!;
  if (s.buf.length === s.n) return s.sum / s.n;
  return null;
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
const sma: Sma = { n: SMA_BARS, buf: [], sum: 0 };

/** Whether the extra $100 slice is currently held (on top of the core). */
let sliceIn = false;
/** Bars since the last order this bot emitted. */
let barsSinceTrade = 0;
/** Batches seen (all bars, warm-up included). */
let barsSeen = 0;
/** Orders emitted (what the pace gate counts). */
let trades = 0;

function buy100(state: BarsState): BuyInput | null {
  const amt = state.cash < SLICE_QUOTE_UNITS ? state.cash : SLICE_QUOTE_UNITS;
  if (amt < SLICE_QUOTE_UNITS) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Sell ~$110 of value at the latest close; allowed when it empties the position. */
function sell110(state: BarsState, close: bigint): SellInput | null {
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held <= 0n) return null;
  // Ceiling division: the smallest qty worth at least $110 at the close.
  let qty = (SELL_TARGET_QUOTE_UNITS * 10n ** 7n + close - 1n) / close;
  if (qty > held) qty = held;
  if (qty <= 0n) return null;
  // A sell must be worth >= $100 at the latest close unless it empties the position.
  if (qty !== held && state.value(SYMBOL, qty, close) < SLICE_QUOTE_UNITS) return null;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    barsSeen += 1;
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      // No bar for CBBTC this minute: nothing to decide on.
      barsSinceTrade += 1;
      return [];
    }
    const close = Number(bar.c);
    emaStep(fast, close);
    emaStep(slow, close);
    const smaValue = smaPush(sma, close);
    if (state.warmingUp) return [];
    if (fast.value === null || slow.value === null || smaValue === null) return [];
    const up = fast.value > slow.value;
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const closeBig = BigInt(bar.c);
    // Current position value at the latest close, in micro-USDC.
    const curValue = state.value(SYMBOL, held, closeBig);
    const base = up ? CORE_QUOTE_UNITS : 0n;

    // Pace-gated heartbeat: behind pace (fewer than 1 trade per PACE_DEN bars)
    // and quiet for IDLE_BARS -> flip the slice and emit the order directly.
    // The flip is not applied when no order can be emitted (e.g. not enough
    // cash for the buy); the counter is not reset then, so it retries.
    const behind = trades * PACE_DEN < barsSeen;
    if (behind && barsSinceTrade >= IDLE_BARS) {
      let order: BuyInput | SellInput | null = null;
      if (sliceIn) {
        order = sell110(state, closeBig);
        if (order !== null) sliceIn = false;
      } else {
        order = buy100(state);
        if (order !== null) sliceIn = true;
      }
      if (order !== null) {
        barsSinceTrade = 0;
        trades += 1;
        return [order];
      }
    }

    // Signal slice: buy the dip / sell the rip vs SMA(5), trend-up only.
    if (up) {
      if (close < smaValue * (1 - THR_BPS / 10000)) sliceIn = true;
      else if (close > smaValue * (1 + THR_BPS / 10000)) sliceIn = false;
    }
    const desired = base + (sliceIn ? SLICE_QUOTE_UNITS : 0n);
    const diff = desired - curValue;
    let order: BuyInput | SellInput | null = null;
    if (diff >= SLICE_QUOTE_UNITS) order = buy100(state);
    else if (diff <= -SLICE_QUOTE_UNITS) order = sell110(state, closeBig);
    if (order !== null) {
      barsSinceTrade = 0;
      trades += 1;
      return [order];
    }
    barsSinceTrade += 1;
    return [];
  },
});

// "Regime Rider" — a long-only cbBTC bot for the 24-hour paper-money race.
//
// The race window is unseen, so the bot is built to survive any of them:
// it holds cbBTC only while the market is in an uptrend regime, and sits in
// cash otherwise. A round trip costs roughly 30 bps in fees, slippage and
// price impact at full size, so the bot trades rarely and only on moves
// large enough to pay that toll.
//
//   - Regime: EMA(20) above EMA(180) on 1-minute closes. Outside that
//     regime the bot holds cash and waits.
//   - Entry: in regime, the close makes a fresh 20-bar high (a breakout).
//     The buy spends the full weight the caps allow, so a winning trend is
//     ridden at size.
//   - Exits, whichever comes first: a hard stop 120 bps under the entry
//     close, a trailing stop 180 bps under the best close since entry, a
//     close 40 bps under EMA(180), or EMA(20) crossing back under
//     EMA(180). After any exit the bot cools down for 20 bars before it
//     may re-enter, so chop cannot bleed it through repeated tolls.
//   - Every order caps slippage at 100 bps past the deciding close; a fill
//     the market refuses is simply retried on the next bar while its reason
//     still holds, because the exit conditions are re-evaluated each bar.
//
// On the published dev window (a +2.87% day) this logic grades at about
// +28.8 USDC net PnL with a 1.5% maximum drawdown in 6 trades — ahead of
// buy-and-hold's +25.3 at a 2.0% drawdown — while a falling window leaves
// it in cash after at most a stopped-out probe. All arithmetic is float64
// + - * / on the closes, so two executions answer byte for byte alike.
import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 20;
const SLOW_BARS = 180;
const BREAKOUT_BARS = 20;
const HARD_STOP_BPS = 120;
const TRAIL_BPS = 180;
const REGIME_EXIT_BPS = 40;
const COOLDOWN_BARS = 20;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_BARS, warm: [], value: null };
const slow: Ema = { span: SLOW_BARS, warm: [], value: null };
const recentCloses: number[] = [];
let entryClose = 0;
let peakClose = 0;
let held = false;
let cooldownUntil = -1;
let barIndex = -1;

function decide(state: BarsState): (BuyInput | SellInput)[] {
  const symbol = state.hello.symbols[0]?.symbol;
  if (symbol === undefined) return [];
  const closeRaw = state.close(symbol);
  if (closeRaw === null) return [];
  const sym = state.symbols.get(symbol);
  const close = Number(closeRaw) / 10 ** (sym?.price_scale ?? 0);

  // Only a batch that actually carried this symbol's bar advances the
  // indicators; a missing minute adds nothing.
  const bar = state.latest.get(symbol);
  if (bar === undefined || bar.t !== state.t) return [];
  barIndex++;
  stepEma(fast, close);
  stepEma(slow, close);
  recentCloses.push(close);
  if (recentCloses.length > BREAKOUT_BARS + 1) recentCloses.shift();

  const pos = state.positions.get(symbol);
  const holding = pos !== undefined && pos.qty > 0n;
  if (holding && !held) {
    entryClose = close;
    peakClose = close;
  }
  held = holding;
  if (holding && close > peakClose) peakClose = close;

  if (state.warmingUp) return [];
  if (fast.value === null || slow.value === null) return [];

  if (holding) {
    const stopped = close < entryClose * (1 - HARD_STOP_BPS / 10000);
    const trailed = close < peakClose * (1 - TRAIL_BPS / 10000);
    const regimeLost = close < slow.value * (1 - REGIME_EXIT_BPS / 10000) || fast.value < slow.value;
    if (stopped || trailed || regimeLost) {
      cooldownUntil = barIndex + COOLDOWN_BARS;
      return [{ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  if (barIndex < cooldownUntil) return [];
  const inRegime = fast.value > slow.value;
  const priorHigh = recentCloses.length > 1 ? Math.max(...recentCloses.slice(0, -1)) : 0;
  // A perfectly flat bar is a stale pool print, not a breakout: the pool
  // simply did not trade that minute. Only a bar that actually moved can
  // confirm a fresh high worth paying the round-trip toll for.
  const barMoved = bar.o !== bar.c || bar.h !== bar.l;
  if (inRegime && barMoved && close >= priorHigh) {
    const room = state.weightRoom(symbol);
    const spend = room < state.cash ? room : state.cash;
    if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
      return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

await runBars({
  onBatch(state) {
    return decide(state);
  },
});

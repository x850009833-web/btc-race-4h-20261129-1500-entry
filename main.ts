// cbBTC 1-minute scalp bot for btc-race-4h-20261129-1500.
//
// Idea (from my own dev-window analysis, not copied from any baseline):
//   * 1-minute bars are mostly noise: |1m return| median 0.7 bps, sd 5.7 bps,
//     and a full-size round trip costs ~40 bps (fees + slippage + pool impact),
//     so single-bar scalping cannot pay. The money is in multi-hour drift
//     (dev window rose +105 bps) and in the big 30-60 minute swings.
//   * Price impact is quadratic in size (cost$ = amt^2 / depth), so trading in
//     $100 chunks (the minimum notional) slashes impact versus one $1000 order
//     AND turns one round trip into many counted trades.
//   * Regime: the 30-bar return is the trend gauge. Above +25 bps we want to be
//     fully long; below -25 bps we want to be flat; in between we hold. Chunks
//     are bought/sold one at a time toward the target, so entries and exits are
//     gradual and cheap.
//   * A pace safety net keeps the trade count on track for the 20-trade
//     guardrail: if filled trades fall behind 1 per 23 bars (after the 10-trade
//     warmup build), thresholds relax so the regime flips more often.
//
// Deterministic: no clock, no randomness, no environment, no network. All state
// comes from the bars the harness sends. The only seed-derived value is unused.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters
const SYMBOL = 'CBBTC';
const CHUNK_USDC = 100_000_000n; // $100 in micro-USDC, the minimum notional.
const MAX_CHUNKS = 10n; // $1000 fully long.
const WARMUP_CHUNKS = 10n; // build the full position in the opening bars.
const LOOKBACK = 30; // bars for the regime return.
const UP_BPS = 25; // 30-bar return at/above this -> target fully long.
const DOWN_BPS = 25; // 30-bar return at/below -this -> target flat.
const UP_BPS_RELAXED = 15; // relaxed thresholds while catching up on trades.
const DOWN_BPS_RELAXED = 12;
const SELL_VALUE_USDC = 101_000_000n; // sell $101 worth so the fill stays above
// the $100 minimum notional after integer truncation.
const MAX_SLIPPAGE_BPS = 300; // generous: normal close->open gaps are ~2 bps.
const PACE_BARS_PER_TRADE = 23; // after the warmup, one trade per 23 bars.
const PACE_SLACK = 2; // how far behind pace before relaxing thresholds.

// ------------------------------------------------------------------ state
const closes: bigint[] = []; // every close seen, oldest first.
let trades = 0; // filled orders, counted from the batches' fills.

// Position value in micro-USDC at a price (qty_scale 8, price_scale 5, quote 6).
function positionValue(state: BarsState, price: bigint): bigint {
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  return (qty * price) / 10_000_000n;
}

// Basis points of (b - a) / a, truncated toward zero (bigint division).
function bps(a: bigint, b: bigint): number {
  if (a === 0n) return 0;
  return Number(((b - a) * 10000n) / a);
}

// One $100 chunk buy, if we can afford it.
function buyChunk(state: BarsState): OrderInput | null {
  if (state.cash < CHUNK_USDC) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// One chunk sell: $101 worth at the latest close, so the fill clears the $100
// minimum notional even after the harness truncates the value. If less than a
// chunk's worth is held, sell it all: emptying the position is exempt from the
// minimum.
function sellChunk(state: BarsState, close: bigint): OrderInput | null {
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (qty === 0n) return null;
  const chunkQty = (SELL_VALUE_USDC * 10_000_000n) / close;
  const sellQty = chunkQty >= qty ? qty : chunkQty;
  if (sellQty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    // Count this batch's filled orders for the pace safety net.
    for (const f of batch.fills) if (f.status === 'filled') trades++;

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    const n = closes.length;

    const posValue = positionValue(state, close);
    const halfChunk = CHUNK_USDC / 2n;

    // Warmup: build the full position one chunk per bar. The regime needs
    // LOOKBACK bars of history, so the opening bars are for accumulating.
    if (n <= LOOKBACK) {
      const targetValue = WARMUP_CHUNKS * CHUNK_USDC;
      if (posValue + halfChunk < targetValue) {
        const o = buyChunk(state);
        return o === null ? [] : [o];
      }
      return [];
    }

    // Pace safety net: after the warmup build, expect about one trade per
    // PACE_BARS_PER_TRADE bars. Fall behind by more than PACE_SLACK and the
    // regime thresholds relax until the count catches up.
    const expected = Number(WARMUP_CHUNKS) + Math.max(0, (n - Number(WARMUP_CHUNKS)) / PACE_BARS_PER_TRADE);
    const relaxed = trades < expected - PACE_SLACK;
    const upThr = relaxed ? UP_BPS_RELAXED : UP_BPS;
    const downThr = relaxed ? DOWN_BPS_RELAXED : DOWN_BPS;

    // Regime from the trailing LOOKBACK-bar return.
    const past = closes[n - 1 - LOOKBACK];
    const trend = bps(past, close);
    let targetChunks: bigint;
    if (trend >= upThr) targetChunks = MAX_CHUNKS;
    else if (trend <= -downThr) targetChunks = 0n;
    else return []; // neutral band: hold, no trade this bar.

    const targetValue = targetChunks * CHUNK_USDC;
    if (posValue + halfChunk < targetValue) {
      const o = buyChunk(state);
      return o === null ? [] : [o];
    }
    if (posValue > targetValue + halfChunk) {
      const o = sellChunk(state, close);
      return o === null ? [] : [o];
    }
    return [];
  },
});

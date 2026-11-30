// SPDX-License-Identifier: MIT
//
// Tidewatch: a long-only cbBTC/USDC scalp-race bot for agent-fun/bars-replay/v1.
//
// Every batch brings one closed 1-minute bar, the fills of the orders decided on the previous
// batch and the account. The bot answers with the orders for the next bar's open. All money maths
// is bigint; nothing here reads a clock, the environment, the network or a file, so two runs on
// the same window write the same action log.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- the quota clips -------------------------------------------------------------------------
// The race only ranks a bot that made 20 trades of its own, so the bot walks a fixed ladder of
// small round trips until it has QUOTA_FILLS filled orders on its book. A clip spends just over
// the 100 USDC minimum, which keeps the cost of the whole ladder near a quarter of a percent of
// the stake.
const QUOTA_FILLS = 24;
const CLIP_QUOTE_UNITS = 101_000_000n; // 101 USDC
const CLIP_HOLD_BARS = 6; // bars a clip stays open after its buy filled
const CLIP_REST_BARS = 7; // bars spent flat between two clips
const CLIP_BUY_SLIP_BPS = 100;
const EXIT_SLIP_BPS = 200;

// ---- the dip swing ---------------------------------------------------------------------------
// Once enough history is on hand the bot waits for the close to sit well under the highest close
// of the look-back, follows the lowest close seen while it stays there, and buys when the price
// has lifted off that low. A full-size round trip costs roughly half a percent on this pool, so
// the swing only aims at moves a good deal larger than that and gives the trade room and time.
const LOOKBACK_BARS = 360; // closes the peak is taken over
const DIP_BPS = 120n; // armed while close <= peak * (1 - 1.2%)
const LIFT_BPS = 40n; // buy once close >= lowest armed close * (1 + 0.4%)
const SWING_CASH_SHARE_BPS = 9_000n; // share of cash a swing buy spends
const TAKE_BPS = 150n; // leave when the position is worth 1.5% more than it cost
const STOP_BPS = 120n; // leave when it is worth 1.2% less than it cost
const SWING_MAX_BARS = 300; // leave after this many bars whatever it is worth
const SWING_COOLDOWN_BARS = 30; // bars to stay out of a new swing after one closed
const SWING_BUY_SLIP_BPS = 80;
const BPS = 10_000n;

type Role = 'none' | 'clip' | 'swing';

interface Book {
  symbol: string;
  ownFills: number; // filled orders that were ours (the replay's own closes are not)
  role: Role; // what the open position is for
  asked: Role; // what the buy sent on the previous batch was for
  enteredAt: number; // seq of the batch that reported the buy fill
  nextClipAt: number; // first seq on which the next clip may be bought
  closes: bigint[]; // every close seen so far, oldest first
  armedLow: bigint | null; // lowest close since the dip armed, null while it is not armed
  leaving: boolean; // a swing exit was decided and stays decided until the position is gone
  swingFreeAt: number; // first seq on which a new swing may be bought
}

const book: Book = {
  symbol: '', ownFills: 0, role: 'none', asked: 'none', enteredAt: -1, nextClipAt: 0,
  closes: [], armedLow: null, leaving: false, swingFreeAt: 0,
};

/** Highest of the last LOOKBACK_BARS + 1 closes, or null while the history is still short. */
function recentPeak(): bigint | null {
  const n = book.closes.length;
  if (n <= LOOKBACK_BARS) return null;
  let peak = 0n;
  for (let i = n - 1 - LOOKBACK_BARS; i < n; i += 1) {
    if (book.closes[i] > peak) peak = book.closes[i];
  }
  return peak;
}

/** Track the dip on this bar's close and say whether the lift off its low is there. */
function swingSignal(close: bigint): boolean {
  const peak = recentPeak();
  if (peak === null || close * BPS > peak * (BPS - DIP_BPS)) {
    book.armedLow = null; // not deep enough under the peak: nothing to follow
    return false;
  }
  if (book.armedLow === null || close < book.armedLow) book.armedLow = close;
  return close * BPS >= book.armedLow * (BPS + LIFT_BPS);
}

/** Fold the fills a batch carries into the book: they answer the orders of the batch before. */
function settle(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) continue; // the replay's own close, never a trade of ours
    if (fill.status !== 'filled') continue; // a refusal changes nothing: the next bar decides again
    book.ownFills += 1;
    if (fill.side === 'buy') {
      book.role = book.asked;
      book.enteredAt = batch.seq;
    } else {
      if (book.role === 'swing') book.swingFreeAt = batch.seq + SWING_COOLDOWN_BARS;
      book.role = 'none';
      book.leaving = false;
      book.armedLow = null;
      book.nextClipAt = batch.seq + CLIP_REST_BARS;
    }
  }
  book.asked = 'none';
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  settle(batch);
  const symbol = book.symbol;
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return []; // no bar this minute: nothing new to decide on
  const close = BigInt(bar.c);
  book.closes.push(close);
  const lifted = swingSignal(close); // run on every bar so the armed low never goes stale
  if (state.warmingUp) return []; // a warm-up batch only builds history

  const position = state.positions.get(symbol);
  const held = position?.qty ?? 0n;
  if (held > 0n) {
    const age = batch.seq - book.enteredAt;
    if (book.role === 'swing') {
      const worth = state.value(symbol, held);
      const cost = position?.cost ?? 0n;
      if (worth * BPS >= cost * (BPS + TAKE_BPS)) book.leaving = true;
      if (worth * BPS <= cost * (BPS - STOP_BPS)) book.leaving = true;
      if (age >= SWING_MAX_BARS) book.leaving = true;
      if (!book.leaving) return [];
      return [{ side: 'sell', symbol, qty: held, max_slippage_bps: EXIT_SLIP_BPS }];
    }
    if (age >= CLIP_HOLD_BARS) {
      return [{ side: 'sell', symbol, qty: held, max_slippage_bps: EXIT_SLIP_BPS }];
    }
    return [];
  }

  // Flat. A swing comes first: it is the only trade here that is meant to earn.
  if (lifted && batch.seq >= book.swingFreeAt) {
    const spend = (state.cash * SWING_CASH_SHARE_BPS) / BPS;
    if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
      book.asked = 'swing';
      book.armedLow = null;
      return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SWING_BUY_SLIP_BPS }];
    }
  }

  const quotaOpen = book.ownFills < QUOTA_FILLS;
  if (quotaOpen && batch.seq >= book.nextClipAt && state.cash >= CLIP_QUOTE_UNITS) {
    book.asked = 'clip';
    return [{ side: 'buy', symbol, notional_quote_units: CLIP_QUOTE_UNITS, max_slippage_bps: CLIP_BUY_SLIP_BPS }];
  }
  return [];
}

await runBars({
  onHello(state) {
    book.symbol = state.hello.symbols[0].symbol;
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});

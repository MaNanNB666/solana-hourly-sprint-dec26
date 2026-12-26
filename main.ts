// Hourly momentum rotation for the Dec 26 Solana sprint.
//
// The idea is deliberately plain: every few hourly bars, rank the whole
// universe by how strongly it has been climbing, keep only the leaders
// that are still above their own trend line, and let everything else go.
// Chasing a single hot candle is how hourly bots donate their fees to
// the pool, so the score blends a half-day move with a two-day move and
// then divides by recent volatility — a steady climb outranks a spike
// that arrived with violent swings attached.
//
// Risk controls sit outside the ranking. A position that falls far
// enough below what it cost is sold on the next bar rather than waiting
// for the scheduled rotation, and a trailing peak locks in part of a
// good run. Buys are sized from live equity, clipped by the contest's
// weight cap, the cash actually on hand, and an estimate of pool
// impact, because a theoretically perfect order that the market refuses
// earns exactly nothing.
//
// Everything is deterministic: no clock, no randomness, ties broken by
// symbol name, so two replays of the same bars produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- tuning knobs -----------------------------------------------------------
// Rebalance cadence in bars. Hourly bars plus a six-bar cadence means
// four decisions a day: frequent enough to follow a rotation, rare
// enough that fees and slippage do not eat the edge.
const ROTATE_EVERY = 6;
// How many leaders to hold at once, before the contest cap is applied.
const WANTED_HOLDINGS = 3;
// Lookbacks for the fast and slow momentum legs, in bars.
const FAST_WINDOW = 12;
const SLOW_WINDOW = 48;
// Trend filter length: price must sit above this average to qualify.
const TREND_WINDOW = 24;
// A holding down this fraction from its cost is cut immediately.
const HARD_STOP = 0.08;
// A holding down this fraction from its best mark since entry is cut.
const TRAIL_STOP = 0.12;
// Fraction of equity we are willing to have invested at full tilt.
const DEPLOY_FRACTION = 0.92;
// Refuse buys whose estimated pool impact exceeds this many bps; the
// fill would start too far underwater for an hourly strategy to recover.
const MAX_IMPACT_BPS = 80n;
// Slippage tolerance handed to the harness on every order. Hourly bars
// can gap between decision and fill, so this is wider than a minute-bar
// bot would accept, but still tight enough to refuse a broken pool.
const SLIPPAGE_BPS = 175;

// --- bookkeeping ------------------------------------------------------------
// Close history per symbol, oldest first, as plain numbers in USDC.
// Prices arrive scaled by each symbol's price_scale, so normalise once
// on arrival and keep all later maths in ordinary units.
const closes = new Map<string, number[]>();
// Best mark seen for each symbol while we hold it, for the trailing stop.
const peakMark = new Map<string, number>();

function remember(state: BarsState, symbol: string, rawClose: string): void {
  const meta = state.symbols.get(symbol);
  if (!meta) return;
  const price = Number(BigInt(rawClose)) / 10 ** meta.price_scale;
  if (!Number.isFinite(price) || price <= 0) return;
  const series = closes.get(symbol) ?? [];
  series.push(price);
  // Keep a little more than the slowest window needs; older bars only
  // slow the volatility maths down without changing any decision.
  const keep = SLOW_WINDOW * 3;
  if (series.length > keep) series.splice(0, series.length - keep);
  closes.set(symbol, series);
}

// Return over the last `window` bars, or null when history is too short.
function windowReturn(series: number[], window: number): number | null {
  if (series.length <= window) return null;
  const then = series[series.length - 1 - window]!;
  const now = series[series.length - 1]!;
  return now / then - 1;
}

// Standard deviation of hourly log returns across the slow window.
// This is the denominator that stops one wild asset from winning the
// ranking purely by being loud.
function realisedVol(series: number[]): number {
  const slice = series.slice(-(SLOW_WINDOW + 1));
  if (slice.length < 8) return 0.02;
  const steps: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    steps.push(Math.log(slice[i]! / slice[i - 1]!));
  }
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance =
    steps.reduce((acc, step) => acc + (step - mean) ** 2, 0) / steps.length;
  return Math.sqrt(variance);
}

// Exponential average with the usual 2/(n+1) smoothing factor, seeded
// from the first available close so short histories still give a value.
function trendLine(series: number[], window: number): number {
  const alpha = 2 / (window + 1);
  let ema = series[0]!;
  for (const price of series.slice(1)) ema = alpha * price + (1 - alpha) * ema;
  return ema;
}

interface Candidate {
  symbol: string;
  score: number;
}

// Score every symbol that has enough history and a rising fast leg.
// Symbols still warming up, flat, or falling simply do not appear.
function rankUniverse(state: BarsState): Candidate[] {
  const ranked: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    const series = closes.get(symbol);
    if (!series || series.length <= FAST_WINDOW) continue;
    const fast = windowReturn(series, FAST_WINDOW);
    if (fast === null || fast <= 0) continue;
    const slow = windowReturn(series, SLOW_WINDOW) ?? fast;
    const last = series[series.length - 1]!;
    if (last <= trendLine(series, TREND_WINDOW)) continue;
    // Blend the legs, then punish turbulence. The small constant keeps
    // a suspiciously calm series from producing an infinite score.
    const blended = 0.6 * fast + 0.4 * slow;
    const score = blended / (realisedVol(series) + 0.004);
    ranked.push({ symbol, score });
  }
  // Highest score first; alphabetical order settles exact ties so the
  // result never depends on map insertion order.
  ranked.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  return ranked;
}

// Decide whether a held position has breached either stop. Cost comes
// from the account snapshot, so this reflects real fills and fees, not
// the price we hoped for when the order was placed.
function stopTriggered(state: BarsState, symbol: string): boolean {
  const held = state.positions.get(symbol);
  if (!held || held.qty === 0n) return false;
  const worth = state.value(symbol, held.qty);
  if (held.cost > 0n && worth * 100n < held.cost * BigInt(Math.round((1 - HARD_STOP) * 100))) {
    return true;
  }
  const series = closes.get(symbol);
  const last = series?.[series.length - 1];
  const peak = peakMark.get(symbol);
  if (last !== undefined && peak !== undefined && peak > 0) {
    if (last < peak * (1 - TRAIL_STOP)) return true;
  }
  return false;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) remember(state, bar.symbol, bar.c);

    // Track peaks for anything currently held; forget peaks for symbols
    // we no longer own so a later re-entry starts with a clean slate.
    for (const symbol of [...peakMark.keys()]) {
      if (!state.positions.has(symbol)) peakMark.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      const series = closes.get(symbol);
      const last = series?.[series.length - 1];
      if (last !== undefined) {
        peakMark.set(symbol, Math.max(peakMark.get(symbol) ?? last, last));
      }
    }

    // Warm-up bars exist only to build history; orders on them are
    // rejected by the harness, so stay silent and keep collecting.
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_bar;
    const heldSymbols = [...state.positions.keys()].filter(
      (symbol) => (state.positions.get(symbol)?.qty ?? 0n) > 0n,
    );

    const rotationDue = state.seq % ROTATE_EVERY === 0;
    const leaders = rotationDue ? rankUniverse(state) : [];
    const slots = Math.max(
      1,
      Math.min(WANTED_HOLDINGS, state.hello.caps.max_open_positions),
    );
    const wanted = new Set(leaders.slice(0, slots).map((c) => c.symbol));

    // Exits first: stopped positions leave on any bar, and on rotation
    // bars anything that fell out of the leader set leaves too. Sell
    // proceeds cannot fund buys in the same reply, so freeing cash now
    // sets up the next rotation rather than this one.
    for (const symbol of heldSymbols) {
      const leaving = stopTriggered(state, symbol) || (rotationDue && !wanted.has(symbol));
      if (!leaving) continue;
      const qty = state.positions.get(symbol)!.qty;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      peakMark.delete(symbol);
    }

    // Entries only on rotation bars, and only into leaders we do not
    // already hold. Topping up an existing winner is skipped on purpose:
    // the weight cap and impact checks make partial adds fiddly, and a
    // clean rotation keeps turnover predictable.
    if (rotationDue) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const perSlot =
        (state.equity * BigInt(Math.round(DEPLOY_FRACTION * 100))) /
        BigInt(100 * slots);
      let cashLeft = state.cash;
      for (const candidate of leaders.slice(0, slots)) {
        if (state.positions.has(candidate.symbol)) continue;
        if (orders.length >= orderCap) break;
        let spend = perSlot;
        const room = state.weightRoom(candidate.symbol);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < minNotional || spend <= 0n) continue;
        const impact = state.impactBps(candidate.symbol, spend);
        if (impact !== null && impact > MAX_IMPACT_BPS) continue;
        orders.push({
          side: 'buy',
          symbol: candidate.symbol,
          notional_quote_units: spend,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
    }

    // Never hand the harness more orders than the cap allows; exits were
    // queued first, so truncation can only drop the least urgent buys.
    return orders.slice(0, orderCap);
  },
});

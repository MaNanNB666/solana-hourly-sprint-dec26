// Hourly Solana momentum rotation, written for this sprint.
//
// Idea in one breath: rank every symbol the harness offers by a blend of
// its last few hourly returns and its half-day return, discounted by how
// jumpy those hours were; hold only the strongest few, size the whole
// book by market breadth (how many symbols are actually rising), cut any
// position that is down 8% from what it cost, and rebalance every six
// bars rather than chasing every tick.  Sells go out a bar before the
// buys they fund, because sale proceeds cannot fund same-reply buys.
//
// Deterministic by construction: no clock, no randomness, no network,
// ties broken alphabetically.  All amounts are bigint quote units.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between scheduled rotations
const STOP_LOSS = 0.92; // exit below 92% of cost, checked every bar
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 250;
const MAX_IMPACT_BPS = 90n; // refuse trades whose pool impact alone is worse

// Close history per symbol, as plain numbers.  Prices arrive scaled, but
// every score below is a ratio of two closes of the same symbol, so the
// scale cancels and floats are plenty precise for ranking.
const closes = new Map<string, number[]>();
const lastRecordedAt = new Map<string, number>();
let tradableBars = 0;
let buysPending = false; // sells went out last bar; deploy the cash now

function record(state: BarsState): void {
  for (const symbol of state.symbols.keys()) {
    const bar = state.latest.get(symbol);
    if (!bar) continue;
    // Only append when this batch actually carried a fresh bar, and
    // never twice for the same close time.
    if (bar.t !== state.t || lastRecordedAt.get(symbol) === bar.t) continue;
    lastRecordedAt.set(symbol, bar.t);
    const list = closes.get(symbol) ?? [];
    list.push(Number(BigInt(bar.c)));
    if (list.length > 72) list.shift();
    closes.set(symbol, list);
  }
}

function logReturn(list: number[], lookback: number): number | null {
  if (list.length <= lookback) return null;
  const now = list[list.length - 1]!;
  const then = list[list.length - 1 - lookback]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(list: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, list.length - 24); i < list.length; i++) {
    if (list[i]! > 0 && list[i - 1]! > 0) rets.push(Math.log(list[i]! / list[i - 1]!));
  }
  if (rets.length < 3) return 0.02; // assume 2%/h until proven otherwise
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

interface Ranked {
  symbol: string;
  score: number;
  halfDay: number;
}

function rank(): Ranked[] {
  const rows: Ranked[] = [];
  for (const [symbol, list] of closes) {
    const fast = logReturn(list, 3);
    const halfDay = logReturn(list, 12) ?? logReturn(list, Math.max(1, list.length - 1));
    if (halfDay === null) continue;
    // Recent hours count, but the half-day trend is the anchor; dividing
    // by volatility keeps a single wild candle from winning the book.
    const blended = 0.65 * halfDay + 0.35 * (fast ?? halfDay);
    rows.push({ symbol, score: blended / (0.01 + hourlyVol(list)), halfDay });
  }
  rows.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return rows;
}

function targetWeights(state: BarsState): Map<string, number> {
  const ranked = rank();
  const targets = new Map<string, number>();
  if (ranked.length === 0) {
    // No history at all (no warm-up, first bar): spread evenly over the
    // first few symbols so the sprint is invested from the start, and
    // let the first scheduled rotation fix the selection.
    const names = [...state.symbols.keys()].sort();
    const take = Math.min(names.length, state.hello.caps.max_open_positions, 4);
    for (const name of names.slice(0, take)) targets.set(name, 0.9 / take);
    return targets;
  }

  const rising = ranked.filter((r) => r.halfDay > 0).length;
  const breadth = rising / ranked.length;
  // Weak breadth means most of the board is falling: hold less overall
  // instead of heroically picking the least-bad names at full size.
  const gross = breadth >= 0.5 ? 0.92 : breadth >= 0.34 ? 0.65 : breadth > 0 ? 0.4 : 0.15;

  const slots = Math.min(state.hello.caps.max_open_positions, 4);
  const picked = ranked.filter((r) => r.score > 0).slice(0, slots);
  const chosen = picked.length > 0 ? picked : ranked.slice(0, 1);
  const weightCap = state.hello.caps.max_weight_bps / 10_000;

  // Weight by score, with a floor so the weakest pick still matters.
  const raw = chosen.map((r) => Math.max(r.score, 0) + 0.25);
  const total = raw.reduce((a, b) => a + b, 0);
  chosen.forEach((r, i) => {
    targets.set(r.symbol, Math.min((gross * raw[i]!) / total, weightCap));
  });
  return targets;
}

function heldValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

await runBars({
  onBatch(state) {
    record(state);
    if (state.warmingUp) return []; // build history, orders would bounce
    tradableBars++;

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orderCap = state.hello.caps.max_orders_per_bar;

    // Hard stop first, every bar, rotation schedule or not.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && pos.cost > 0n) {
        const value = state.value(symbol, pos.qty);
        if (Number(value) < STOP_LOSS * Number(pos.cost)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          stopped.add(symbol);
        }
      }
    }
    if (orders.length > 0) {
      buysPending = true; // redeploy whatever the stop frees, next bar
      return orders.slice(0, orderCap);
    }

    const scheduled = tradableBars === 1 || tradableBars % REBALANCE_EVERY === 0;
    if (!scheduled && !buysPending) return [];

    const targets = targetWeights(state);
    const equity = state.equity;
    if (equity <= 0n) return [];

    // Phase one: trim or exit anything above its target by a real margin.
    // Small drifts are left alone; churn only pays fees and impact.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || stopped.has(symbol)) continue;
      const value = heldValue(state, symbol);
      const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
      const excess = value - targetValue;
      if (excess > equity / 50n && excess > minNotional) {
        const qty = excess >= value ? pos.qty : (pos.qty * excess) / value;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }
    if (sells.length > 0 && !buysPending) {
      buysPending = true;
      return sells.slice(0, orderCap);
    }

    // Phase two: buy up to target with the cash actually on hand.  Leave
    // a 1% buffer for fees, respect the per-symbol weight cap, and skip
    // any order whose modelled pool impact already eats the edge.
    buysPending = false;
    let spendable = (state.cash * 99n) / 100n;
    const buys: OrderInput[] = [];
    const openCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;
    let newSlots = Math.max(0, state.hello.caps.max_open_positions - openCount);

    const byGap = [...targets.entries()]
      .map(([symbol, weight]) => ({
        symbol,
        gap: BigInt(Math.floor(weight * Number(equity))) - heldValue(state, symbol),
      }))
      .filter((row) => row.gap > minNotional)
      .sort((a, b) => (b.gap > a.gap ? 1 : b.gap < a.gap ? -1 : a.symbol < b.symbol ? -1 : 1));

    for (const { symbol, gap } of byGap) {
      if (buys.length >= orderCap || spendable <= minNotional) break;
      const alreadyHeld = (state.positions.get(symbol)?.qty ?? 0n) > 0n;
      if (!alreadyHeld && newSlots <= 0) continue;
      let amount = gap < spendable ? gap : spendable;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount <= minNotional) continue;
      const impact = state.impactBps(symbol, amount);
      if (impact !== null && impact > MAX_IMPACT_BPS) {
        // Halve once; if the pool is still too thin, skip this name.
        amount /= 2n;
        const retry = state.impactBps(symbol, amount);
        if (amount <= minNotional || (retry !== null && retry > MAX_IMPACT_BPS)) continue;
      }
      buys.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      spendable -= amount;
      if (!alreadyHeld) newSlots--;
    }
    return buys;
  },
});

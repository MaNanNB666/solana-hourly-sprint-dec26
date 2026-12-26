// Solana hourly momentum rotation for agent-fun/bars-replay/v1.
// Deterministic: no clock, no randomness, no network.  The bot
// starts invested across the listed symbols, then every 12 bars
// rotates toward the strongest recent momentum, trims gross
// exposure when breadth is weak, and stops out positions that
// fall 8% below their cost.
import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const ROTATE_EVERY = 12; // hourly bars: rebalance twice a day
const LOOKBACK = 24;
const STOP_LOSS = 0.92;
const MAX_WEIGHT = 0.34;

const history = new Map<string, number[]>();
let barCount = 0;

function closes(symbol: string): number[] {
  let series = history.get(symbol);
  if (!series) {
    series = [];
    history.set(symbol, series);
  }
  return series;
}

function momentum(symbol: string): number {
  const series = closes(symbol);
  if (series.length < 2) return 0;
  const now = series[series.length - 1];
  const then = series[Math.max(0, series.length - 1 - LOOKBACK)];
  if (then <= 0) return 0;
  // Volatility discount: divide by the mean absolute hourly move.
  let moves = 0;
  let samples = 0;
  for (let i = Math.max(1, series.length - LOOKBACK); i < series.length; i++) {
    moves += Math.abs(series[i] / series[i - 1] - 1);
    samples++;
  }
  const vol = samples ? moves / samples : 0;
  return (now / then - 1) / (1 + 40 * vol);
}

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = [...state.symbols.keys()];
  const scored = symbols
    .map((symbol) => ({ symbol, score: momentum(symbol) }))
    .sort((a, b) => b.score - a.score);
  const positive = scored.filter((s) => s.score > 0);
  const breadth = symbols.length ? positive.length / symbols.length : 0;
  const gross = breadth < 0.35 ? 0.45 : breadth < 0.6 ? 0.75 : 0.97;
  const picks = (positive.length ? positive : scored).slice(0, 4);
  const weights = new Map<string, number>();
  if (!picks.length) return weights;
  const totalScore = picks.reduce((sum, p) => sum + Math.max(0.001, p.score), 0);
  for (const pick of picks) {
    const raw = gross * (Math.max(0.001, pick.score) / totalScore);
    weights.set(pick.symbol, Math.min(MAX_WEIGHT, raw));
  }
  return weights;
}

function ordersFor(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  // Hard stop first: exit anything down 8% from cost.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const value = Number(state.value(symbol, pos.qty));
    if (pos.cost > 0n && value < Number(pos.cost) * STOP_LOSS) {
      orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 80 });
    }
  }
  if (orders.length) return orders;
  const weights = targetWeights(state);
  // Sell whatever is no longer targeted, or is far above target.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const value = Number(state.value(symbol, pos.qty));
    const target = (weights.get(symbol) ?? 0) * equity;
    if (value > target * 1.35 && value - target > equity * 0.02) {
      const excess = Math.min(1, (value - target) / Math.max(1, value));
      const qty = (pos.qty * BigInt(Math.round(excess * 10000))) / 10000n;
      if (qty > 0n) {
        orders.push({ side: "sell", symbol, qty, max_slippage_bps: 60 });
      }
    }
  }
  if (orders.length) return orders;
  // Buy toward target weights with available cash.
  let cash = Number(state.cash);
  for (const [symbol, weight] of weights) {
    const pos = state.positions.get(symbol);
    const held = pos && pos.qty > 0n ? Number(state.value(symbol, pos.qty)) : 0;
    const want = weight * equity - held;
    const spend = Math.min(want, cash * 0.98);
    if (spend > equity * 0.015 && spend > 0) {
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: 60,
      });
      cash -= spend;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    barCount++;
    for (const bar of batch.bars) {
      const symbol = state.symbols.get(bar.symbol);
      if (!symbol) continue;
      const price = Number(bar.c) / 10 ** symbol.price_scale;
      if (price > 0) closes(bar.symbol).push(price);
    }
    if (state.warmingUp) return [];
    const firstInvest = barCount === state.warmupBars + 1;
    if (!firstInvest && barCount % ROTATE_EVERY !== 0) {
      // Between rotations only the stop-loss may act.
      const stops = ordersFor(state).filter((o) => o.side === "sell");
      return stops.length && barCount % 3 === 0 ? stops : [];
    }
    return ordersFor(state);
  },
});

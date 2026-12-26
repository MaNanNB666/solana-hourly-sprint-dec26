// Solana hourly momentum rotation
// Deterministic paper-trading bot for make.fun's solana-bars-1h replay
// (agent-fun/bars-replay/v1). No clock, no randomness, no network: the same
// hello/batch stream always produces the same orders.
// Idea: start invested (the prize bar is buy-and-hold), then rotate every
// 12 bars toward the strongest names on volatility-discounted momentum,
// holding less gross exposure when breadth is weak. A hard stop cuts any
// position down 8% from its cost. Guardrails in view: at least 8 trades,
// at most 25% weight per symbol, drawdown kept well under 25%.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const INIT = 0.10;          // starting weight per symbol
const CORE = false;          // true: majors start heavier than memecoins
const REBALANCE = 12;    // bars between rotations
const LOOK = 24;          // long momentum lookback (bars)
const SHORT = 6;        // short momentum lookback (bars)
const TOP = 4;           // names held after a rotation
const GROSS_UP = 0.88;  // gross exposure when breadth is positive
const GROSS_DOWN = 0.45; // gross exposure when breadth is weak
const DEADBAND = 0.035;      // ignore weight drift smaller than this
const STOP = 0.92;          // sell when value/cost falls to this
const DIP = 0;            // bonus score for a washed-out name (0 = pure momentum)
const MAJORS = new Set(['SOL', 'WETH', 'JITOSOL']);

const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let lastRotation = -1000;
let started = false;

function ret(hist: number[], bars: number): number {
  if (hist.length <= bars) return 0;
  const a = hist[hist.length - 1 - bars];
  const b = hist[hist.length - 1];
  return a > 0 && b > 0 ? Math.log(b / a) : 0;
}

function vol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 3) return 0.02;
  let mean = 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = Math.log(hist[i] / hist[i - 1]);
    rs.push(r);
    mean += r;
  }
  mean /= n;
  let v = 0;
  for (const r of rs) v += (r - mean) * (r - mean);
  return Math.sqrt(v / n) + 0.002;
}

function score(symbol: string): number {
  const hist = closes.get(symbol) ?? [];
  const long = ret(hist, LOOK);
  const blend = 0.65 * long + 0.35 * ret(hist, SHORT);
  const dipBonus = DIP * Math.max(0, -long - 0.03);
  return (blend + dipBonus) / (1 + 18 * vol(hist, LOOK));
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 6;
      const price = Number(BigInt(bar.c)) / 10 ** scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      if (hist.length > 96) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];
    const seq = batch.seq;
    const equity = state.equity;
    if (equity <= 0n) return [];
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const weight = (symbol: string): number => {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      return Number((state.value(symbol, qty) * 100000n) / equity) / 100000;
    };

    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      if (value * 1000n <= pos.cost * BigInt(Math.round(STOP * 1000))) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 1000 });
        stopped.add(symbol);
        cooldownUntil.set(symbol, seq + 6);
      }
    }

    const first = !started;
    const due = seq - lastRotation >= REBALANCE && symbols.every((s) => (closes.get(s)?.length ?? 0) > LOOK);
    if (!first && !due) return orders;
    started = true;
    lastRotation = seq;

    const target = new Map<string, number>();
    if (first) {
      for (const symbol of symbols) target.set(symbol, CORE && !MAJORS.has(symbol) ? INIT * 0.45 : INIT);
    } else {
      const ranked = symbols
        .filter((s) => !stopped.has(s) && seq >= (cooldownUntil.get(s) ?? 0))
        .map((s) => ({ s, score: score(s) }))
        .sort((a, b) => b.score - a.score || (a.s < b.s ? -1 : 1));
      const breadth = ranked.filter((r) => r.score > 0).length / Math.max(1, ranked.length);
      const gross = breadth >= 0.5 ? GROSS_UP : GROSS_DOWN;
      const picked = ranked.slice(0, TOP);
      const ladder = picked.map((_, i) => TOP - i);
      const ladderSum = ladder.reduce((a, b) => a + b, 0);
      picked.forEach((r, i) => target.set(r.s, Math.min(0.22, (gross * ladder[i]) / ladderSum)));
    }

    // Sells first (their proceeds do not fund buys in the same reply).
    for (const symbol of symbols) {
      if (stopped.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const cur = weight(symbol);
      const want = target.get(symbol) ?? 0;
      if (cur - want > DEADBAND && cur > 0) {
        const frac = Math.min(1, (cur - want) / cur);
        const qty = (pos.qty * BigInt(Math.round(frac * 100000))) / 100000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 1000 });
      }
    }
    let cashLeft = (state.cash * 98n) / 100n;
    for (const symbol of symbols) {
      if (stopped.has(symbol) || seq < (cooldownUntil.get(symbol) ?? 0)) continue;
      const want = target.get(symbol) ?? 0;
      const cur = stopped.has(symbol) ? 0 : weight(symbol);
      if (want - cur <= DEADBAND) continue;
      let notional = (equity * BigInt(Math.round((want - cur) * 100000))) / 100000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      // Skip dust: fees would eat it and it would not move the result.
      if (notional < 20000000n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: 800 });
      cashLeft -= notional;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

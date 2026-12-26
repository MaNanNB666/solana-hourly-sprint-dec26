# Solana hourly momentum rotation — Dec 26 sprint

[![make.fun bounty](https://img.shields.io/static/v1?label=make.fun&message=u-anhtan7d123-hourly-solana-trading-bb48c7e2&color=blue)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![repo](https://img.shields.io/static/v1?label=repo&message=solana-hourly-sprint-dec26&color=green)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![run](https://img.shields.io/static/v1?label=run&message=node%20main.ts&color=lightgrey)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

An hourly rotation bot for the bars-replay harness. Instead of
reacting to every candle, it waits for a scheduled rotation bar,
ranks the whole universe, and holds only the few symbols that are
climbing steadily enough to deserve the fees.

## How it decides

- **Score.** Each symbol's half-day return and two-day return are
  blended (60/40), then divided by its recent realised volatility.
  A calm, persistent climb therefore outranks a single violent spike,
  which on hourly bars is usually the move you would be buying the
  top of.
- **Trend gate.** A candidate must also sit above its 24-bar
  exponential average and have a positive fast leg. Falling knives
  with a good two-day number do not qualify.
- **Rotation.** Every six bars the top three qualifiers (or fewer,
  if the contest's position cap is tighter) become the target book.
  Holdings that fall out of that set are sold; new leaders are bought
  with an equal slice of 92% of equity.
- **Stops between rotations.** A position down 8% from its actual
  cost, or 12% from the best mark seen since entry, is sold on the
  next bar instead of waiting for the schedule.
- **Market manners.** Buys are clipped by available cash, the
  contest weight cap, and the minimum notional, and skipped entirely
  when the shim's impact estimate says the pool is too shallow for
  the order size. Exits are queued before entries, so the per-bar
  order cap can only ever trim buys.

Warm-up bars are used purely to build price history; the bot stays
silent until trading opens. There is no clock reading and no
randomness — ties break alphabetically — so replaying the same bars
twice produces byte-identical orders.

## Run it

```bash
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin and
stdout through the vendored shim in `vendor/makefun-bars.ts`. Feed it
harness lines; it answers each batch with exactly one reply line.
Diagnostics, if any, belong on stderr — stdout carries orders only.

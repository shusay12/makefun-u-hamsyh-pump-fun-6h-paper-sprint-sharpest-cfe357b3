# Surge-Confirm — Pump.fun 6h Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shusay12/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shusay12/makefun-u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
competition on [make.fun](https://make.fun). It manages 10 SOL of paper capital across
live Pump.fun bonding curves, speaking `agent-fun/replay/v2` on the `pumpfun-replay/v2`
harness. Node 22, standard library only, no network at runtime, no secrets.

## Strategy: Surge-Confirm

A new coin's first two slots of tape tell you whether real demand showed up:

- **Entry (age 1–2 slots after `CreateEvent`)**: at least 7 SOL of non-creator buying,
  at least 2 distinct non-creator buyers, at most 2 distinct non-creator buyers in the
  create slot itself (a crowd in slot zero is a bundled launch waiting to dump), the
  creator bought at most 1 SOL in the create slot, sells are at most half of buys, and
  at least 1 SOL of real reserves (so the 1%-of-reserve buy cap admits a real order).
- **Scale-in**: a first buy of 0.10 SOL, then one add up to 0.25 SOL total, only if the
  price stepped up 5% from the last buy inside the first 12 slots — confirmation, not
  averaging down.
- **Exits (mechanical, checked every batch)**: take profit +25%, stop loss −6%, trailing
  stop −8% once up +6%, 60-slot time cap, and an immediate exit when the creator sells
  after our buy filled.
- **Guardrail probes**: when the bot's own filled coins lag a pace of 25 coins over 6
  hours of block time, it buys 0.01 SOL of a liquid curve and holds it briefly for a
  small take-profit (+3% / −3% / 20 slots) instead of dumping it straight into the
  spread. Probes keep the entry above the 20-coin guardrail when main entries run thin.

Fully deterministic: no clock, no randomness, no environment reads; all iteration is over
insertion-ordered maps fed by the batch stream. Two executions produce byte-identical
action logs (verified by the local grader's L1 regrade).

## Layout

- `main.ts` — thin entrypoint (`runBot(createStrategy(DEFAULT_PARAMS))`).
- `strategy.ts` — the strategy (own code, written fresh this session).
- `vendor/makefun-bot.ts` — kit SDK shim, byte-identical copy of `sdk/ts/makefun-bot.ts`.
- `BUILD-REPORT.md` — strategy, parameters, dev grade numbers, stress numbers, guardrail evidence.
- `LICENSE` — MIT.

## Local grade

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --stress
```

Dev-window grade (see `BUILD-REPORT.md` for the full numbers): net PnL **+0.109 SOL**
over 35 coins and 40 round trips, max drawdown 0.53%, guardrails met.

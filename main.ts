// Surge-Confirm: deterministic paper-trading bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2, template pumpfun-replay).
//
// The grader executes `node /bot/main.ts`. All trading logic lives in
// strategy.ts; the SDK shim under vendor/ is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte and not edited here.
//
// Entry point: nothing is decided here.
//
// It builds the Surge-Confirm strategy with its default settings and
// hands it to the kit runner, which feeds it replay batches and places
// the orders it returns. All trading rules live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

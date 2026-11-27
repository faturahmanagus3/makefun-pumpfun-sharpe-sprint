// Whale-Dip Fade — a Sharpe-first paper-trading bot for the pump.fun replay.
// Fades a whale-sized sell that knocks a deep, established curve down 4% or
// more, exits on a fixed take profit, a hard stop or a short time stop, and
// spreads its round trips across many mints so the hourly equity curve
// climbs steadily. The strategy lives in strategy.ts; this file starts it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());

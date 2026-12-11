[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Ktktkte/pumpfun-6h-paper-sprint-5e97103c-20261211/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Ktktkte/pumpfun-6h-paper-sprint-5e97103c-20261211/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Conservative Selective Momentum Bot

Paper-trading bot for the make.fun bounty [Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).

The bot replays pump.fun bonding-curve events with 10 SOL of paper money and
only buys young coins showing a confirmed, still-rising breakout: at least 12
trades, buy volume ≥ 0.35 SOL, price +10% over the last 8 trades, volume surge
≥ 1.5× the coin's own earlier average, buys ≥ 75% of recent trades, and a
run-up of +20% to +70% from the first price (never buying a top). Each buy is
a fixed 0.025 SOL, at most 5 positions open. Exits sell the full position on
take-profit +16%, stop-loss −4%, a trailing exit (−12% from a peak of +10%
or more), or a hard time exit after ~12 minutes. Fully deterministic: every
decision derives only from the event stream, in stream order — no clock, no
randomness, no network.

Run it as the grader does: `node main.ts` (Node 22), speaking
agent-fun/replay/v2 on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`.

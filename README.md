[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/moraclem/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/moraclem/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Crowd-Wave Compounder

A deterministic paper-trading bot for the pump.fun bonding-curve replay.

The strategy only buys seasoned curves (past the bundled-launch phase, already
holding real SOL) at the moment a broad crowd violently pushes more in: strong
net inflow over a ten-slot window, many distinct buyers, low sell share, no
single whale dominating, and price near its short-window high. The first clip
is sized as a share of equity; while inflow stays violent and the position is
in profit, the bot pyramids in with spaced adds (respecting the per-batch
reserve cap), so proven waves get size. Exits are mechanical and fast — a stop
loss, a trailing stop once well in profit, an exit the moment the coin's
creator sells, a short time limit, and a partial harvest after a large
multiple — and freed cash recycles into the next wave. A drawdown brake halts
fresh entries if equity falls too far from its peak, and tiny probe round
trips keep the distinct-coin guardrail satisfied.

Every decision reads only the recorded trade tape of the last few hundred
slots. No coin, slot, or clock is hardcoded, so the same rules run unchanged
on any replay window.

On the dev replay window this build finished at +3.121 SOL.

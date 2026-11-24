# Proposal: agent/fix-home-chest-mid-goal

## Group

There is no triage group. The reviewer saw this while gating
`agent/fix-night-shelter-ground` on 2026-11-23. In attempt 3 of
`plan-recover-log-species`, the bot said "Done. 3 oak logs gathered, but no
chest at home to deposit into. Keeping the rest on me." The background
home-chest repair started 1 s later ("home chest missing; restoring home
storage"), and the server counted 2 logs. Earlier production evidence: the
repair walked the bot about 30 blocks away during active system goals.

## Cause

The repair is in `BackgroundManager.runOnce`
(`src/agent/background.ts:376-405`). It runs ahead of every idle check,
and the only thing gating it was owner work (`source === "user"`, active or
queued, or a pending interrupt). That had two consequences:

1. **During an active goal, system or background task.** The repair's world
   probe (`worldProbe` takes the scheduler's world lease, which the active
   task holds for its whole run) queued behind the task. It ran the moment
   the task released the lease: it walked the bot home and crafted a chest
   before the goal's next step or the bot's next decision. It also held the
   tick for the whole task.
2. **Right after owner work.** A user `collect_resource` with no chest to
   deposit into keeps the logs on the bot. The 1 s settle kick then ran the
   repair, and `restoreHomeChest`
   (`src/skills/bootstrap-survival.ts:1395`) made the table and chest planks
   from those logs: 1 log for the table and 2 for the chest.

## Fix

- **`homeChestRepairDeferred(scheduler)`** (`src/agent/background.ts`).
  These defer the repair:
  - any active task, whatever its source;
  - runnable owner work, or runnable foreground-priority work;
  - a pending interrupt.

  Idle comes back between tasks, so the repair is deferred, not starved.
  The cooldown still paces failed attempts.
- **Owner logs are kept.**
  - When a user `collect_resource` of logs completes, the manager records
    the quantity (`ownerLogsDelivered`).
  - It passes the quantity to `restoreHomeChest({ keepLogs })`.
  - Before crafting a fresh chest, `restoreHomeChest` gathers wood up to
    `keepLogs + 3` (`CHEST_REPAIR_LOGS`: a table and a chest), so the
    crafting never goes below the owner's logs.

This is fixed in the skill and its caller, not in a primitive: the
movement and crafting primitives behave correctly, and only the decision
of when and from what to repair was wrong.

## Before / after

New scenario `owner-logs-kept-no-chest`: there's no chest or table at home,
and two oak trees. In rails mode, a scripted owner decision turns "get me
three oak logs" into `collect_resource oak_log 3`. The scenario passes if the
bot holds at least 3 oak logs when judged.

| | main @ 717c226 | branch @ daa8d33 |
| --- | --- | --- |
| owner-logs-kept-no-chest | 0/5 (logs observed 1, 1, 0, 1, 1) | 5/5 (3, 3, 4, 4, 4) |

Unit tests (`src/agent/background.test.ts`, all new):
- the repair gate covers every task source and queue state;
- `ownerLogsDelivered`;
- the manager passes `keepLogs: 3` after an owner collect, and doesn't
  repair while the owner's task is active.

The last one fails on main, where `restoreHomeChest` is called with no
options.

Full suite against `eval/baselines/main.json`:

```
new scenarios:
  owner-logs-kept-no-chest: - -> 5/5
unchanged: 17
```

These are all 5/5, except `_sanity-fail`, which is 0/5 by design. Report:
`eval/reports/20261124T035550-p27599-daa8d334.json` (in the worktree; 3036 s).
One timing change: the median of `plan-recover-log-species` went from 25 s
to 35 s while it still passed 5/5. I haven't investigated it.

## Risk

- **The chest gets repaired later.** The repair used to slip in behind any
  background or goal task. Now it waits for a tick with nothing active.
  While a long goal keeps the scheduler busy, deposits keep failing with "no
  chest at home" until a gap comes. Goal steps leave gaps between them, but
  watch `home chest missing; restoring home storage` against deposit
  failures in the next triage.
- **An extra tree trip.** After an owner collect of logs with no chest, the
  repair first gathers 3 more logs. The bot spends a little longer on wood
  before the chest appears.
- **The owner-log count is never cleared.** `ownerLogs` keeps the last
  owner log collect until another owner task completes. A later chest
  repair, for example after a creeper, also gathers wood on top of that
  count. That costs a tree trip, not items.

## Not done

- Owner-requested planks aren't protected. The chest recipe would still
  use carried planks first.
- No production scenario for the goal-step case. The eval goal is a single
  task, so there is no "next step" to delay. The unit test covers that
  gate.

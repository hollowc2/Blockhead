# Production baseline, 2026-11-09 → 2026-11-22

The "before" numbers for the research sandbox (see
[`10-agent-research-sandbox.md`](../implementation-prompts/10-agent-research-sandbox.md)).
They come from `npm run scorecard` over the 14 UTC days
`2026-11-09T00:00Z`–`2026-11-23T00:00Z`. Sources:

- an online-backup snapshot of Maia's production DB, taken 2026-11-22 21:28
  PST (`quick_check ok`);
- the Minecraft server logs, for death causes.

All of this data predates trace spans and reason codes (P1, deployed
2026-11-22 21:59 PST). Failures are therefore grouped by normalized
`last_error` text (`legacy:` keys), and uptime is estimated from gaps in
task activity.

To regenerate it, on Maia:

```sh
npm run scorecard -- --db data/blockhead.db --snapshot-dir /tmp --out /tmp/sc \
  --since 2026-11-09T00:00:00Z --until 2026-11-23T00:00:00Z --server-logs ~/mc-server/logs
```

## Headline

| | 14 days | until 11-17 01:04 UTC | after |
| --- | --- | --- | --- |
| settled tasks | 60,011 | 1,746 | 58,265 |
| success, all tasks | 96.4% | 0.4% | 99.2% |
| success, excluding `upgrade_equipment` | **6.1%** (139 / 2,286) | 0.4% (7 / 1,744) | 24% (132 / 542) |
| deaths | 6 (0.43/day) | 0 | 6, all on 11-17 |
| idle (no active task) | 98.1% of 297 h observed | 99.6% | 96.4% |
| tasks the model chose | 0.4% (226 director) | 0 | 0.4% |

The all-tasks success rate means nothing on its own. 57,722 of the 60,011
settled tasks are `upgrade_equipment` no-ops: since 11-17 one runs about
every 9 seconds, takes 0.1 s, and completes without doing anything. Leave
them out and **about 1 task in 16 succeeded**.

The window spans two regimes, split by the deploy at 2026-11-17 01:04 UTC:

1. **Until 11-17: stuck away from home.** Practically every task failed on
   the way home. A hunger emergency was retried 969 times and never
   succeeded. The bread rearm failed 383 times before its first success.
   Home recovery succeeded once in 384 tries. The bot did nothing useful for
   about eight days.
2. **After 11-17: home reachable, building stalled.** Wood and food work
   recovered. The starter base fails about every 30 minutes, every day
   (253 times). It always reports the same thing: "0 wall, 1 roof, door ok
   still to go", one roof cell it can't finish. The director keeps proposing
   that same `build_base` (181 times, 0 successes).

## Top failure clusters by time lost

| # | cluster | failures | task time lost | task types |
| --- | --- | --- | --- | --- |
| 1 | could not return home: failed | 1,355 | 32 min | gather_food 969, ensure_item 383 |
| 2 | only `<n>/<n>` iron ores found nearby | 23 | 25 min | collect_resource 23 |
| 3 | Base partially built: `<n>` wall, `<n>` roof, door ok still to go. | 253 | 15 min | build_base 253 |
| 4 | could not reach home: failed | 385 | 12 min | go_home 383 |
| 5 | Need `<n>` iron helmet; missing `<n>` raw iron (…) | 2 | 9 min | upgrade_equipment 2 |

Clusters 5 onwards are split by item name, but they are all one problem:
`upgrade_equipment` running out of iron. Together that is 29 failures and
39 minutes, which would put it at #1 if merged. Reason codes fix this
(`resource.insufficient`).

"Time lost" is the time the failed tasks actually ran, and failing tasks
fail fast (median about 1 s). It undercounts a stuck agent. The 1,740
homing failures cost only 44 minutes of task time, yet they ate eight days.
To spot stuck work, look at the work-key table below, not time lost.

## Success by type × source

The 10 biggest, excluding `upgrade_equipment` (99.9%, 57,689 of 57,720).

| type | source | attempts | success | median duration |
| --- | --- | --- | --- | --- |
| gather_food | maintenance | 970 | 0.0% | 0.9 s |
| ensure_item | background | 394 | 2.0% | 0.3 s |
| go_home | background | 389 | 1.5% | 0.7 s |
| build_base | director | 181 | 0.0% | 3.4 s |
| develop_land | background | 109 | 13.8% | 1.7 s |
| build_base | background | 75 | 4.0% | 3.5 s |
| defend_self | maintenance | 62 | 82.3% | 8.3 s |
| collect_resource | director | 43 | 14.0% | 24 s |
| ensure_item | maintenance | 18 | 94.4% | 0.1 s |
| night_shelter | maintenance | 17 | 64.7% | 0.0 s |

## Attempts to success

Attempts are grouped by work key: the task's `work_key`, or else its type
plus parameters. Epoch-like digit runs are folded, so the timestamped
`home-recovery:<t>` keys count as one. The scorecard walks each key's
attempts in time order and counts how many attempts each success took since
the previous one.

- 52 work keys: 37 succeeded at least once, 15 never did.
- Attempts per success: median 1 and p90 1, because `upgrade_equipment`
  dominates. The maximum was 384 (`background:rearm:bread`).

| work key | failures | successes |
| --- | --- | --- |
| hunger-emergency | 969 | 0 |
| background:rearm:bread | 383 | 3 |
| home-recovery:`<t>` | 383 | 1 |
| director:build_base:starter | 181 | 0 |
| background:build_base:starter | 72 | 3 |
| background:upgrade_equipment | 31 | 57,689 |

## Deaths

There were six deaths, all on 2026-11-17 between 01:15 and 16:49 UTC. The
first came 11 minutes after the deploy that freed the bot to move again. Causes from the server log:

- blown up by Creeper ×2
- slain by Zombie ×2
- burned to death ×1
- shot by Skeleton ×1

Items were recovered twice. The other four: one path unreachable, one
superseded by a later death, one carrying nothing, one despawned.

## Idle

The bot had an active task for 5.5 of the 297 observed hours. Before P1
there is no record of when the process was up, so uptime is estimated from
task timestamps:

- every created, started and settled time is an activity point;
- consecutive points no more than 15 minutes apart count as "up";
- the 39 hours left over were gaps longer than that, the longest 51 minutes.

Idle is the share of up-time with no task between `started_at` and
`completed_at`. From 2026-11-23 the `runs` table records the process's
lifetime and replaces the estimate.

Even when it was working, the bot spent almost all its time between tasks.
Pre-P1 data can't say whether that time was spent waiting on cooldowns,
blocked by the watchdog, or with nothing to do. Spans can.

## What to watch next

- **The homing cluster's reason codes.** Is "could not return home" mostly
  `path.entrance_blocked`, `path.stalled` or `path.false_arrival`?
- **The `upgrade_equipment` loop.** In the first post-P1 hours, every run
  logged a failed `container` world action on the home chest
  (`target.unreachable`) and still settled as completed. It is a no-op that
  isn't harmless.
- **`build_base:starter`.** A permanent failure every 30 minutes that the
  watchdog never escalates.

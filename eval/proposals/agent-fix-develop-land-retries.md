# Proposal: agent/fix-develop-land-retries

## Group

There is no triage group yet. The reviewer found this in a scorecard window
on Maia, 2026-11-23 14:09–22:09 PST, the first hours after the bot was freed
from its home pocket. `develop_land` succeeded 3 times in 10. Six of the
seven failures were `scheduler.not_ready` (`errorCode: NOT_READY`), but they
were two different things:

| work key | message | times |
| --- | --- | --- |
| `level_field:0,24` | could not fully level the field at 0,24: protected cobblestone at 20,64,-16 | 15:19, 16:17 |
| `level_field:48,24` | … protected coal_ore at 72,71,-15 | 15:10, deferral attempt 9 |
| `level_field:24,-24` | … protected cobblestone at 48,55,-62 | 16:15 |
| `plant_trees:0,16` | tree farm at 0,16 deferred: no_saplings | 15:19, 15:40 |

In every level failure the journal shows `cut: 0, filled: 0`, about 60 ms
from "levelling a field" to "plot deferred". The run had nothing it was
allowed to do. The anti-loop watchdog had already counted 10–16 failures
on these keys.

## Cause

1. **Fields uneven only where levelling may not cut**
   (`src/skills/develop-land.ts`).
   - **Selection:** `nextDevelopment` (~L292) put a farmland plot into
     `uneven` whenever its surveyed ground heights differed.
   - **The plan:** `levelPlan` skips a column holding a block that isn't
     natural ground (cobblestone, ore, paths, fixtures) and names it in
     `blockers`. When every proud column is such a column, the plan has
     nothing to cut or fill.
   - **Completeness:** the check after levelling (~L885) still demanded
     `minGround === maxGround === padY`, which those columns never meet. So
     the run failed with `NOT_READY` (mapped to `scheduler.not_ready`) and
     deferred the plot.
   - **Why it came back:** the deferral is keyed to a block-name
     fingerprint of the area around the plot, so any nearby change released
     it early. 0,24 came back within the hour.
   - **Where the cobblestone likely comes from:** probably the bot's own,
     not verified on the live world. `levelSite` fills dips below the pad
     with cobblestone when dirt runs out, and the pathfinder scaffolds with
     it. A later run with a different modal pad height then finds that fill
     in a column it would have to cut.
2. **No saplings counted as a failure.**
   - When `plantTrees` hunts (chest, drops, leaves) and finds none, it
     already puts both the hunt (20 min) and the plot on cooldown. The plot
     is released as soon as saplings are carried.
   - But the task was still returned as `failed`/`NOT_READY`, so it counted
     as a failure in the scorecard and the watchdog.

## Fix

All in `src/skills/develop-land.ts`:

- **`fieldLevelPlan(home, offset, padY, lookup)` and
  `hasLevelWork(plan)`:** the 5x5 field's level plan, and whether it would
  cut or fill anything.
- **Selection** (~L292): an uneven farmland plot is `level_field` work only
  while `hasLevelWork` holds at its modal pad height.
- **Completeness** (~L887): a field is level when its ground is flat at the
  pad *or* nothing is left to cut or fill. A field levelled except for
  protected columns goes on to tilling and sowing instead of failing.
- **`saplingWait`:** for `plant_trees` and `tree_farm`, a hunt that finds no
  saplings now completes with "the tree farm waits until some turn up". The
  plot deferral and hunt cooldown are unchanged. Other planting blockers
  (`path_unreachable`, `invalid_ground`, `placement_refused`) are still
  failures.
- **`levelFailureReason`:** level failures that remain get a closed-list
  reason from their blocker, instead of `scheduler.not_ready`:

  | blocker | reason |
  | --- | --- |
  | protected block | `target.protected` |
  | missing fill material | `resource.insufficient` |
  | fill refused or not verified | `world.placement_failed` |

  No new reason codes.

The fix belongs in the skill, at selection and verification. Levelling
itself already refuses protected blocks correctly, and making it cut
cobblestone would put owner builds at risk.

## Before / after

**New scenario `field-level-protected-column`:** a farmland field at home
plot 8,0 is level except for one corner column, which has cobblestone under
grass and stands 2 blocks proud. The owner asks for `develop_land`.

- **main @ bff202c: 0/5.** The production signature exactly: "protected
  cobblestone", `cut 0, filled 0`, task failed with `scheduler.not_ready`.
- **Branch @ a28b050: 5/5.** The bot skips that field and develops home plot
  -8,0, tilling and planting 25 cells. The cobblestone column is untouched
  (invariant).

**Full suite** against `eval/baselines/main.json`, repeat 5, report
`eval/reports/20261124T062225-p27599-a28b0505.json`:

```
new scenarios:
  field-level-protected-column: - -> 5/5
unchanged: 18
```

No regressions; every scenario is 5/5 except `_sanity-fail` (0/5 by design).

**Unit tests:** three new; all three fail against main's `develop-land.ts`.

- **`develop-land.test.ts`:**
  - "a field uneven only in a column it may not cut is not levelling work":
    selection, plan blockers, and `hasLevelWork` with and without a
    cuttable column.
  - "a field that cannot be levelled names the blocker's reason".
- **`develop-prerequisites.test.ts`:** "a sapling hunt that finds none
  defers the tree farm without failing the task". It completes with the
  plot still deferred, and an unreachable plant still fails with
  `PATH_UNREACHABLE`.

No existing tests edited. `npm run check`: 1455/1455.

## Risk

- **A field with a protected proud column stays a little uneven.** Tilling
  and sowing skip that column as before, so it isn't farmed.
- **Selection runs `fieldLevelPlan` for every uneven farmland plot.** That's
  25 columns × up to 12 cells through the cached lookup, small next to the
  survey it already does.
- **`develop_land` now "completes" when no saplings are found.** The
  background manager could re-dispatch sooner after a completion than after
  a failure. The deferred plot and the hunt cooldown keep `next()` from
  picking the farm again, so the next run picks other work or reports
  "prerequisites are cooling down".
  - After deploy, watch the scorecard's `develop_land` row: attempts should
    not jump.
- **Watch next:** in triage, `scheduler.not_ready` on `develop_land` should
  drop to near zero, and any remaining level failures should show up as
  `target.protected` or `resource.insufficient`.

## Not done

- **`plant_trees:0,16` failed once with `path.entrance_blocked`** ("no
  supported route into home; entrance needs repair"). That's the trip home
  at the start of every `develop_land` run, a different cause, so I left
  it alone.
- **Why 48,24 reached deferral attempt 9 at all:** the exponential backoff
  caps at 24 h, so a plot like it was retried about once a day. With this
  fix it is no longer picked, so I didn't change the backoff.
- **The cobblestone origin** (own fill or scaffolding) is inferred from the
  code, not checked against the live world.

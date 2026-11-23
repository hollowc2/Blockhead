# agent/fix-roof-under-head

## Group

`build_base · legacy:Base partially built: <n> wall, <n> roof, door ok still to go.`
in `triage-2026-11-22.md` (rank 1): 48 failures, 3 min time lost, stuck span
23.6 h (11-22 00:13–23:48), steady (median 47 over 7 days), scenario gap.

The production logs show it started on 2026-11-17 at 13:17 (30 failures that
day). Since then it has failed 48 times a day, every 30 minutes on the
build-restore cooldown, always with the same message, "0 wall, 1 roof".

## Cause

The bot has been standing at (22.588, 64, -39.5) since 2026-11-17 13:17. The
same log line shows it at every task start. I read the live region file
(`r.0.-1.mca`, copied read-only) and found this around home (22,63,-40):

- The shell is complete except roof cell (22,65,-40), right above home.
- Two cobblestones are stacked in the home column at y=62 and y=63. They are
  the bot's own fill: the pathfinder logged `place_error` there at 13:17:08
  on a home trip that aimed for y=66, the roof top.
- The bot stands on them with its feet at y=64 and its head in the missing
  roof cell. Its only open neighbour is a 4-block drop, and the pathfinder's
  `maxDropDown` is 3 (`src/minecraft/movement.ts:253`), so every trip from
  there is NoPath with 1 node visited. `digOutThroughOwnFill` does not help
  either: it only runs under a roof (`movement.ts:402`), and the bot's head
  is in the gap.

In `build_base`, `moveWithinSimpleBuildReach` returns `already_there` because
the reference (23,65,-40) is 0.8 blocks away (`src/skills/base.ts:1521` on
main). `placeShellCell` (`base.ts:1508` on main) then places straight away.
The server refuses a block inside the player's hitbox: "Server refused to
place oak_planks at (22, 65, -40): the block is still air". The task fails,
background restore cools down, and it repeats.

`placeSimpleTarget` (build_structure) already had `stepOutOfCell` for this
case (`base.ts:1453` on main), but the base shell path never called it. Its
fixed offsets (two blocks aside at the bot's feet height) would also have
failed here: they lie in the shell's planks, behind the 4-block drop.

## Fix

At the skill level, because `BaseBuilderRunner` owns both placement paths:

- `placeShellCell` now calls `stepOutOfCell` before placing, outside creative
  mode, as `placeSimpleTarget` does.
- `stepOutOfCell` (both paths) first walks to the nearest footing in
  `placementStandSpots`: open feet and head room over a solid floor, a body
  clear of the cell, and the reference face within placement reach.
- If no such footing can be reached, `ownFillUnderfoot` checks one more case:
  the bot stands squarely on its own fill (cobblestone or cobbled deepslate)
  and stepping one block down would clear the cell and keep the face in reach.
  Then the bot goes down one block by pathfinder under `withOwnFillDigging`,
  the same escape `digOutThroughOwnFill` uses. A direct
  `digOwnBuildBlock` is refused by policy inside the protected region, and I
  did not loosen the policy. Hand-digging cobblestone takes 10 s, so this
  trip gets 20 s.
- If neither works, the old fixed offsets still run.
- `bodyOverlapsCell` (the hitbox test) and `isOwnFillBlock` are now exported
  pure helpers. Unit tests are in `src/skills/base.test.ts`.

In the scenario the bot drops onto the lower cobblestone, so its feet are at
home Y again. It then places the roof from there, and the base reports
"Base structure built".

## Before / after

New scenario `base-roof-over-head`. It copies the live 9x9x9 volume round
home block for block and spawns the bot on the cobblestone.

- main (747bcd4): **0/5**. Every attempt ends with the production message
  and the same server refusal: same cell, same reference, `already_there`.
- branch: **5/5**, median 15 s.

Full suite against `eval/baselines/main.json`:

```
exit 0 (no regression), report eval/reports/20261123T103639-73d3fcff.json, 1363 s

new scenarios:
  base-roof-over-head: - -> 5/5
unchanged: 9

(home-entrance-blocked 0/5 and night-shelter-bad-ground 0/5 are 0/5 in the baseline too.)

Gate: not run. The caller asked for the run to stop before `npm run gate`.
```

## Risk

- `build_base` and `build_structure` now walk (up to 4 short trips, 8 s
  each) when the bot stands in a target cell. Before, they placed blindly.
  Nothing changes when the bot is not in the cell.
- The own-fill drop breaks one cobblestone or cobbled deepslate under the
  bot, inside the protected region, via the pathfinder. Today the pathfinder
  only does that when trapped under a roof. The drop is limited to the block
  directly underfoot, and only when the bot stands squarely on one column.
- After a deploy, the live bot should drop to (22,63,-40), finish the roof
  and complete the base. It will then be inside a closed shell whose only
  exits are the door and the open pit at (22,-39). Check the next triage for
  this group going to 0. Also check that trips out of home are not a new
  `path.*` cluster: the interior is full of debris (crafting tables,
  dirt, stone), copied as-is in the scenario.

## Not done

- **Why the bot never left.** It has been stuck in a 1x1 pocket since
  11-17. That is also why collect_resource reports "only 3/64 oak logs found
  nearby" (triage group 3). Every way out is a 4-block drop, and the
  own-fill escape needs a roof overhead. The fix frees the bot only as a side
  effect of building.
- **How the cobblestone got there.** A pathfinder home trip pillared inside
  the base (goal y=66 on the roof top, 13:17:08).
- **The LLM director chooses `build_base` while it is on cooldown.** The
  debug log on 2026-11-23 has 881 build_base choices out of 1,063 in 2h11m
  (about 128 per 19 minutes), each rejected as unavailable. That is a
  director or prompt issue, not this group.
- The scenario inventory is approximate. The live inventory summary is
  truncated in the logs. The bot crafted an iron pickaxe on 11-17 and may
  still carry it. The scenario gives it none, which is the harder case.

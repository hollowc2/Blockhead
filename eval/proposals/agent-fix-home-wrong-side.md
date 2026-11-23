# agent/fix-home-wrong-side

## Group

Not a triage group: the seed scenario `home-entrance-blocked` fails 0/5 in
`eval/baselines/main.json` (go_home `completed`, no reason code, bot outside
the hut). Related production clusters (docs/research/baseline-2026-11.md):
`legacy:could not return home: failed` (1,355, 32 min) and
`legacy:could not reach home: failed` (385, 12 min). Those are failures, not
false completions, so this fix is not expected to shrink them; it makes the
honest outcome `path.entrance_blocked` instead of a false "home".

## Cause

`travelHomeAndWaitImpl` (src/minecraft/movement.ts on main) judged arrival by
horizontal distance (`ARRIVE_RANGE` 2 + `HOME_ARRIVAL_GRACE` 0.75, :47) and
height alone, at five separate exits (:1908, :2020, :2053, :2062, no-progress
exit). Verified in eval logs, two ways to "arrive" on the wrong side of a wall:

1. **Outside the wall** (new scenario `home-behind-wall`): the cell outside a
   sealed 5x5 hut is 2.55 from the anchor. After the leg timed out, the
   "supported arrival cells" fallback (`homeApproachCells`, :1679) included
   the bot's own cell outside, so goto "arrived" at once and go_home
   completed.
2. **Under the floor** (seed scenario; the P3 note is slightly off): the home
   column was unloaded at trip start, so `skyHomeY` stayed null for the whole
   one-leg trip (only re-resolved at leg starts, :1948). The stored Y and the
   loose 3-block tolerance then accepted a pocket the pathfinder dug 2 blocks
   under the floor, directly under home (not 3.2 away: the harness position
   was read after a follow-up storage-restore trip had moved the bot). Once
   loaded, `homeStandingY` (:1675) put a floor-block home Y on the roof.

## Fix

At the primitive, so every caller of `travelHomeAndWait` gets it:
- `walledOffFromHome`: solid blocks between the bot and the home column at
  both feet and head height (doors/gates and unloaded cells don't count).
- One `atHome()` test for every arrival exit: distance, height and not walled
  off. `homeApproachCells` drops walled-off cells.
- Re-resolve the home column after each leg. `homeStandingY` also tries
  Y+1 (home Y on the floor block).
- A partial route that "arrives" beside home on the wrong side of the wall
  goes to the entrance handling. Without that, it looped and failed
  `path.no_progress`. Within range but walled off, the final leg demands a
  home-side cell. A walkToward fallback "arrival" (4.75 range) that is not
  home takes another leg instead of returning arrived.
- Separate commit: the background tick's spawn gate was `bot.entity === null`,
  but mineflayer leaves `bot.entity` undefined until login. Under load the
  tick claimed the queued goal before login, so it failed `path.not_ready`.
  That was 3 of 10 home-behind-wall attempts and the home-from-pit-dirt
  5/5 -> 4/5 "regression" in the first suite run. It is now `== null`.

## Before / after

| scenario | main (747bcd4) | branch |
| --- | --- | --- |
| home-behind-wall (new) | 0/5 (completed outside, no reason) | 5/5 (`path.entrance_blocked`) |
| home-entrance-blocked | 0/5 | 5/5 (`path.entrance_blocked`) |

Full suite at 88e5f44, `--baseline eval/baselines/main.json`, exit 0:

```
improvements:
  home-entrance-blocked: 0/5 -> 5/5
new scenarios:
  home-behind-wall: - -> 5/5
unchanged: 8
```

## Risk

- A home whose column is cut off by 2-high furniture from every in-range
  cell would now fail `path.entrance_blocked`, where before it arrived. The
  ray ignores 1-high blocks and doors.
- go_home that used to "complete" outside a closed base now fails. Watch the
  scorecard for `path.entrance_blocked` growth on go_home/gather_food
  returns, and for repeated build_base repair of entrances.
- The pre-login gate affects every boot: no background work until login.

## Not done

- `npm run gate` not run (the caller asked to stop before it).
- `night-shelter-bad-ground` changed reason (`target.not_found` ->
  `world.no_safe_ground`), still 0/5. That comes from main, not this branch.
- Other callers that start work before spawn (e.g. `blockers.ts` claims) were
  not audited.

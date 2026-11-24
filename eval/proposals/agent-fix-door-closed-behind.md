# Proposal: agent/fix-door-closed-behind

## Group

No triage group: the open finding `door-closed-behind` (0/5 in
`eval/baselines/main.json`), a scenario added while backfilling fix
`4f54462` ("close doors behind"). Its origin says "a door the pathfinder
opens on its own route is never closed". That premise does not hold: the
pathfinder never opens doors (`canOpenDoors` is false), only
`openReachableDoor` does, and it always arms `closeDoorBehind`.

## What the scenario actually catches

Base rate on main: **1/10** (repeat 10, report
`20261123T235719-9c87acde.json`), every failure with the bot 18 blocks out
and `block_is(oak_door[open=false])` false.

The hut is `fill ~-3 ~0 ~-3 ~3 ~3 ~3 hollow`, so its floor is the `y=0`
layer: the bot spawns inside the floor slab and the door is sunk into it.
A diagnostic copy with extra predicates showed what is left at the end:

- no door at all (neither open nor closed);
- the grass under the door gone;
- the hut's cobblestone untouched (143).

The bot, wedged in the floor, tunnels out under the hut through the
natural ground, digs out the block the door stands on, and the door drops.
In the 1/10 pass the bot was pushed up onto the floor instead and took
another way out. So the scenario measures "a route undermines a door",
not "a door is left open". It still describes a real hazard (any door on a
grass or dirt foundation), so I left it as it is and fixed that too.

## The door-closing bug, reproduced properly

`eval/scenarios/door-closed-behind-level.yaml` (new) is the same hut with
its floor below the origin, so the door is level with the floor and the bot
stands in the room. On main: **0/5** (`path.false_arrival`, bot stuck at
the door, door closed). The log shows why:

```
opened door for navigation   {"x":1000,"y":-30,"z":3}
closed door behind           {"x":1000,"y":-30,"z":3}   (same tick, bot still at z=0.5)
task failed: could not reach the location
```

## Cause

- `src/minecraft/movement.ts` `closeDoorBehind`: the only "has the bot gone
  through" test was being 1.8 blocks from the door's centre. A door opened
  from across the room (reach is 4.5) already satisfies that, so it was
  shut in the bot's face on the next tick and the route failed at the
  closed door. Any trip out of a room larger than the doorway hit this
  whenever the bot opened the door from more than ~1.3 blocks back.
- Pathfinder `safeToBreak` has no notion of a block that supports a door,
  so a tunnelling route may dig it out.

## Fix

- `closeDoorBehind` records which side of the door's passage axis the bot
  opened it from (`doorCrossing`: the door's `facing` names the axis;
  without one, the axis the bot is farther off along). It closes only once
  the bot is on the other side and clear of the panel, as before. Opened
  from inside the doorway (no side known) keeps the old clearance rule.
- `configureMovements` wraps `movements.safeToBreak`: the block directly
  under a door is never broken. This is the shared movement primitive, so
  every route gets it.

Unit tests (`src/minecraft/movement.test.ts`), both red on main:
- "a door opened from across the room stays open until the bot has walked through it"
- "a route never digs out the block a door stands on"

## Before / after

| scenario | main | branch |
| --- | --- | --- |
| `door-closed-behind-level` (new) | 0/5 | 5/5 |
| `door-closed-behind` | 1/10 (baseline 0/5) | 5/5 |

On the branch, `door-closed-behind` passes because the bot no longer digs
under the door: it still leaves through the ground under the floor slab,
never touching the door. Only the new scenario exercises closing.

Full suite against `eval/baselines/main.json`:

```
improvements:
  door-closed-behind: 0/5 -> 5/5
new scenarios:
  door-closed-behind-level: - -> 5/5
unchanged: 16
```

Exit 0, no regressions (report `eval/reports/20261124T001429-3ba95bdd.json`,
1957 s). The only failures are the ones the baseline already has:
`night-shelter-bad-ground` 0/5 and `_sanity-fail` 0/5 by design.
Red on main for the new scenario: `--agent-root` at main `9c87acd`, 0/5
(`20261124T001326-28b3dcf3.json`).

## Risk

- A door is now left open a little longer: until the bot is past it rather
  than 1.8 blocks off. If the bot opens a door and then walks away without
  crossing it (the route changed), the door stays open: the watcher stops
  once the bot is 4.5 blocks off ("left door open: walked out of reach").
  Before, it would have closed at once.
- Routes can no longer tunnel through the cell under a door. A bot boxed in
  with a door as its only exit still has the door.
- Watch for "left door open" and "could not close door behind" in the
  journal after a deploy, and for `path.false_arrival` near home in triage.

## Not done

- The original scenario's geometry (bot inside the floor slab) is the
  owner's to fix; I did not edit it.
- In that scenario the bot still tunnels out under the hut through natural
  ground instead of using the door, leaving a hole under the floor. That is
  an artifact of spawning inside the floor, not something seen in
  production.

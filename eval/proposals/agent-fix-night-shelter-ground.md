# Proposal: agent/fix-night-shelter-ground

## Group

`night_shelter · legacy:no safe ground to dig a night shelter in nearby`
(since P1: `world.no_safe_ground`). About 234 production failures over the
14-day baseline window (2026-11); triage 2026-11-23. The existing scenario
`eval/scenarios/night-shelter-bad-ground.yaml` reproduces it and was 0/5
in `eval/baselines/main.json`.

## Cause

- `src/skills/night-shelter.ts` `digIn` only knew one shelter: a 4-deep
  shaft plus a side pocket, valid only where every dug cell is soil or
  stone, with no fluid next to it and stable roof blocks
  (`validShelterSpot`). On sand, gravel or near water no spot qualifies,
  so `findShelterSpot` returned null and the skill failed with
  `world.no_safe_ground`, non-retryable, even with 24 cobblestone in the
  bag. The bot then stood in the open all night.
- Secondary, found while measuring: a shelter queued before a restart can
  be claimed before login. `execute` failed it at once with `NOT_READY`
  ("bot is not spawned"), also non-retryable. 1 of the first 2 attempts on
  the branch hit this.

## Fix

At skill level, in `src/skills/night-shelter.ts`:

- `hutPlacements` / `findHutSite`: when no dig spot exists, wall in on the
  surface. Four walls at feet and head height and a roof: exactly the
  cells `isSealedPocket` (and the eval's `sheltered`) checks. Each block is
  placed against natural ground or an earlier placement (feet walls on the
  ground, head walls on the feet walls, the roof against a block beside
  it, with a cap on one head wall when none is there). Nothing is dug, so
  falling blocks are never disturbed. A site is rejected if fluid touches
  the feet, a wall or the roof cell, if a wall cell has no solid ground
  under it, or if the bot carries fewer fill blocks than the site needs
  (10 on open ground). Existing solid neighbours are reused.
- `buildHut`: walk to the site (no digging), sneak to the cell centre so
  the body never overlaps a wall cell, place in order, then verify with
  `isSealedPocket`; otherwise fail `INSUFFICIENT_MATERIALS` as before.
- `breakOut`: a hut (open air above the roof, `inSurfaceHut`) is left
  sideways through a wall (`leaveHut`) instead of the dug pocket's
  "tower up 4" exit.
- `spawned()`: a shelter claimed before login waits up to 30 s for the
  bot's entity instead of failing.

The dug pocket stays the first choice: it is safer (4 blocks of ground
over the bot) and costs no blocks.

## Before / after

`night-shelter-bad-ground`: **0/5 on main (`9c87acd`, all
`world.no_safe_ground`) → 5/5 on the branch (`6e06cf5`)**, median 184 s
(the bot stays sealed until the 180 s wall budget; the predicate is then
judged).

Full suite against `eval/baselines/main.json`:

Exit 0, report `eval/reports/20261123T230959-6e06cf5a.json` (2763 s):

```
improvements:
  door-closed-behind: 0/5 -> 2/5
  night-shelter-bad-ground: 0/5 -> 5/5
unchanged: 15
```

No regressions. `door-closed-behind` 0/5 -> 2/5 is not from this change
(the shelter code never runs there): read it as noise in a scenario whose
door state depends on timing, not as a fix.

## Risk

- Production nights on sand/gravel/near water now end in a cobblestone hut
  instead of standing in the open. A hut is weaker than a dug pocket: a
  creeper can breach it. Watch `night_shelter` failures and deaths at
  night in the next scorecard; `world.no_safe_ground` should drop sharply.
- Each hut spends up to 10 fill blocks (dirt first, then cobblestone, per
  `FILL_PREFERENCE`) and leaves the structure behind, minus the two wall
  blocks the pathfinder digs through in the morning.
- `centerOn` uses raw sneak + forward controls for up to 2 s.

## Not done

- No hut over water or on a single-block perch (the site search simply
  moves on within 6 blocks; if none, the old failure stands).
- Hut blocks are not picked back up in the morning.

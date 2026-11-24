# Proposal: agent/fix-building-pad-protected

## Group

Not yet a triage group: found in the live log on 2026-11-24, the first day
on 682f904, which already has the field fix from
`agent/fix-develop-land-retries`. These failures are the same kind, but on
building sites. Maia, 13:21 PST:

```
develop: clearing a building site plot={"dx":16,"dz":8} kind=building building=windmill ground=47 toClear=0
develop: site levelled building=windmill cut=0 filled=0
develop: plot deferred plot={"dx":16,"dz":8} reason=protected torch at 39,68,-35 attempts=10
action blocked by anti-loop watchdog action=develop_land:{"kind":"building","plot":"16,8"} failures=13
task failed lastError=building pad not verified level; site deferred
(plot -24,-8: protected cobblestone at -4,65,-48, failures=28)
```

Its reason code is `scheduler.not_ready`, and it runs at 13 and 28 anti-loop
failures per site.

## Cause

`src/skills/develop-land.ts`:

- **Selection never checks a site's blockers.** `nextDevelopment` (~L302)
  treats a plot as a building site if its 7x7 has 40 or more ground columns
  and a step of 5 or less. A protected block in the footprint (a torch, or
  the bot's own cobblestone fill) isn't ground, so the site still reads as
  flat. Being the flattest, it is chosen first.
- **The run refuses any blocker.** Before starting the building (~L855) it
  requires `levelPlan(...)` to have no cuts, no fills and no blockers left.
  `levelPlan` never removes a protected column (~L360), so every run cut 0,
  filled 0 and failed.
- **The deferral doesn't stick.** The site is deferred with backoff, but
  once that expires the same plot is chosen again: 13 and 28 failures.

**Does a torch 6 above the pad count?** `levelPlan` scans each column from
`padY + SITE_MAX_STEP + 1` (pad + 6) down. A torch at pad + 6 sits inside
the building's volume (the windmill is taller than that), so it's a real
conflict and isn't a scan that reaches too high. Building there would mean
breaking a fixture the bot may not touch.

## Fix

- **`siteLevelPlan(home, offset, padY, lookup)`** (~L420) runs `levelPlan`
  over the VILLAGE_SITE footprint, from the same origin the building gets.
- **Selection** (~L306): a plot whose footprint has any protected or
  unloaded column at its modal ground is no site. The next site is built on
  instead. This is decided at choice time, so it stays true for as long as
  the block is there, rather than for as long as a deferral lasts. Partly
  unloaded sites were already left out, since they fall below 40 ground
  columns.
- **A pad that still fails** (a block placed between choice and run) names
  its blocker in the message. It also carries `levelFailureReason(...)`
  (`target.protected` for a protected block) instead of
  `scheduler.not_ready` alone.

The fix is at skill level: this is a planning rule about which plots
qualify. No primitive is involved.

## Before / after

New scenario `building-site-protected-column`. The home fields are planted
and 16 oaks stand in the gaps between plots, so the next development is the
first building. Site 16,0 is flat except for one cobblestone block, which
makes it the flattest site. Every other ring-2 site has a one-block grass
bump. Success means some bump was cut, i.e. a building was started on a
site that could be levelled. The cobblestone must stay.

| commit | result |
| --- | --- |
| scenario only @ 70c1fb5 (= main + scenario) | **0/10** (and 0/5). The production signature exactly: `site levelled cut=0 filled=0`, `plot deferred reason=protected cobblestone`, `task failed: building pad not verified level` |
| branch @ e08f9c0 | **10/10** (and 5/5). `building started` on a bumped site |

**Making the scenario deterministic took two adjustments:**
- **The blocked site's position.** Slots alternate how they meet chunk
  borders (x = 1000, 3000, 5000 are 8 mod 16; 2000 and 4000 are 0 mod 16).
  Chunks two away from spawn often aren't loaded when the run decides. With
  the blocked site at -16,0, main skipped it in the second alignment and
  passed 2/5. At 16,0 the site is loaded in both alignments.
- **The trees.** Tree positions are also restricted to chunks loaded in both
  alignments. With fewer than 12 trees counted, the bot sets a tree farm
  aside instead of building.

**Full suite:** 0 regressions; the new scenario is 5/5 (see "Suite diff"
below).

**Unit test:** "a plot with a protected block in its footprint is no
building site" in `src/skills/develop-land.test.ts`.
- **Cases:** a cobblestone block, and then a torch, in the nearest site's
  footprint each moves the choice to the next site. The same block just
  outside the footprint doesn't.
- **On main:** it fails, because `siteLevelPlan` doesn't exist and the
  blocked site is chosen.

No existing tests are edited. `npm run check`: 1456/1456.

## Suite diff

Full suite on e08f9c0 against `eval/baselines/main.json`, repeat 5, exit 0
(report `eval/reports/20261124T230258-p27599-e08f9c0b.json`, 3152 s):

```
new scenarios:
  building-site-protected-column: - -> 5/5
unchanged: 19
```

No regressions and no improvements. Every scenario is 5/5 except
`_sanity-fail` (0/5, by design).

## Risk

- **Fewer eligible sites.** A site whose 7x7 footprint holds any protected
  block (torch, cobblestone, a path, a fixture) is skipped for good while
  that block stands.
  - Near a lived-in home, more plots may be ruled out, and buildings go a
    ring further out.
  - If every nearby site is ruled out, buildings stop and only fields
    continue. That beats failing every 10–30 minutes.
- **Unloaded columns also rule a site out.** That only matters right after
  spawn, before chunks load. The site comes back once they're loaded.
- **Selection cost.** Selection now runs `levelPlan` over 7x7 for each
  candidate site, roughly 50 columns of up to 12 cells each, on a cached
  lookup. That's comparable to the existing `surveyPlot` per site.
- **Watch next:** in the scorecard, `develop_land` failures with "building
  pad not verified level" should stop, and anti-loop blocks on
  `develop_land:{"kind":"building",...}` should not recur. The first village
  building should start on a clean plot.

## Not done

- **The torch at 39,68,-35 and the cobblestone at -4,65,-48** are left as
  they are. Whether they are the bot's own scaffolding or fill (which it
  could clean up) or something an owner placed isn't checked against the
  live world.
- **The levelling scan stops at pad + 6.** Obstructions higher in a
  building's volume are still left to the builder's obstruction handling.

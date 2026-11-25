# Idle 2026-11-25: explain exhausted and gated development

**Branch:** `agent/idle-plot-audit`

**Status:** diagnosis plus observation proposal; **hold for review of eval regression**.

The current production run has no eligible development at the evidence cutoff. Of 163 plots, 47 are fields, 85 lack sufficient field ground, 13 are too steep, 14 are reserved village sites, two are tree farms and two are deferred. Replaying without deferrals selects a field at `16,8`, whose plot-wide cooldown ends at 13:21:52 PST. No permanent-lockout bug is established. See [the complete investigation](../../docs/research/idle-2026-11-25.md) for all 163 rows, journal timestamps, exact situation text, protected-block evidence and four owner options.

## Change and risk

Capture exclusion evidence inside the deciding planner pass and retain it with the memoized answer (`src/skills/develop-land.ts:175`). Log decline gates and grouped plot ids at info level, only when the signature changes and at most once a minute (`src/agent/background.ts:637`). Distinguish `scheduler.idle_no_work` and `scheduler.idle_locked_out` in successful observation spans. No new work source, protection exception, watchdog fingerprint, retry interval or selection priority is introduced.

Tests cover planner output/read/callback invariance, memo reuse, protected and unloaded plots, gate reasons, and log/trace pacing. Primary risks are missing/coalesced short transitions and observational overhead; successful root spans avoid inflating task failures. These observations have not been deployed. Owner policy changes need their own scenarios and authorization.

## Validation

`npm run check`: **exit 0**, **1,463/1,463** tests. New focused tests: **7/7**, exit 0.

Five-scenario eval: **exit 1**. Both sanity cases behave correctly; field/remnant and protected-field scenarios are 5/5. Building-site scenario is **4/5** against **5/5** in the baseline. The failure precedes login/spawn and the planner (`path.not_ready`); its exact ordering and artifact path are in the research report. A main archive control passed **5/5**, **exit 0**, and did not reproduce the race. These are separate world/slot sequences. This identifies an observed startup failure, not a proven harmless flake. The candidate regression remains unresolved; the branch has not passed the reviewer gate.

Exact focused diff (“removed” means not selected, not deleted):

```text
REGRESSIONS:
  building-site-protected-column: 5/5 -> 4/5
removed scenarios:
  base-roof-over-head: 5/5 -> -
  container-open: 5/5 -> -
  door-closed-behind-level: 5/5 -> -
  home-across-river: 5/5 -> -
  home-behind-wall: 5/5 -> -
  home-entrance-blocked: 5/5 -> -
  home-from-canopy-perch: 5/5 -> -
  home-from-perch: 5/5 -> -
  home-from-pit: 5/5 -> -
  home-from-pit-dirt: 5/5 -> -
  home-from-sealed-cobble-pocket: 5/5 -> -
  night-shelter-bad-ground: 5/5 -> -
  owner-logs-kept-no-chest: 5/5 -> -
  plan-recover-log-species: 5/5 -> -
  plan-tool-then-home: 5/5 -> -
  plan-two-tools: 5/5 -> -
  reach-furnace: 5/5 -> -
unchanged: 2
```

No full-suite run, baseline rewrite, gate, push, restart or deployment. No production state was modified.

## Not done

No behavior fix or new idle regression scenario: the required permanent-lockout cause was not found. The reported startup race needs independent reproduction/review before merging; this proposal does not patch it opportunistically. Future cooldown release and historical loaded-chunk views were not verified live. The owner picks whether to expand the work space, reconcile partial sites, relocate proven bot fixtures, narrow cooldown identity, or introduce bounded upkeep.

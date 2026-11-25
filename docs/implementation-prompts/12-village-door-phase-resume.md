# Fix: village buildings are abandoned at the door phase

A fix-loop prompt (written 2026-11-25). Follow
[`agent-fix-loop.md`](agent-fix-loop.md) for everything procedural:
- the hard rules;
- the worktree;
- the scenario that must be red on main;
- the fix with unit tests;
- the full suite against `eval/baselines/main.json`;
- the proposal.

Branch: `agent/fix-door-phase-resume`. **Never run `npm run gate`.** Check
that your `EVAL_PORT` is free first. A reviewer gate may be running on 25599.

This isn't a daily triage group. It's history from
`docs/research/idle-2026-11-25.md` (branch `agent/idle-plot-audit`). In the
proposal, put the production numbers below in place of the group line.

## Production evidence (DB snapshot on Maia, 2026-11-25)

The bot has started 14 `village:*` builds since 2026-10-22. **1 completed,
13 cancelled.** The cancelled builds still reserve their sites, which is a
big part of why development is out of land.

11 of the 13 were cancelled in the **last phase, `doors_windows`**, at 95–99%
verified. Each was cancelled with
`still blocked after 6 retries: design completed prefix no longer matches the world (…)`.
In every case the mismatching operations are **the doorway cells**:

| project | type | verified | mismatch |
| --- | --- | --- | --- |
| c8c7bfa1 | storage_shed | 96/97 | op-00009, op-00029: expected cobblestone, observed oak_door |
| 02801ce1 | windmill | 124/125 | op-00009, op-00026: expected cobblestone, observed oak_door |
| 41e5376b, 85ca534e | cottage | 180/183 | op-00011: expected oak_planks, observed oak_door; op-00031/35: observed air |
| d295c76a, 51e65018 | storage_shed | 95/97 | op-00009: expected cobblestone, observed air |
| dc743dbd, ab7bf2d3 | barn | 179/183 | op-00009: expected birch_planks, observed air |
| d7ac61f3 | cottage | 179/183 | op-00011: expected oak_planks, observed air |
| 3d03ee1e | watchtower | 50/52 | op-00003: expected oak_planks, observed air |

The remaining two: `f8195148` was blocked on
`could not reach design anchor: failed` in its roof phase, and `2ea4e35c` /
`39ac6aed` give `unknown` as the cause. Note them, but they are out of
scope.

In shed `c8c7bfa1`'s frozen blueprint, `structural_shell` op-00009 and
op-00029 place cobblestone at (3,0,0) and (3,1,0). Then `doors_windows`
op-00095 and op-00096 place `oak_door` at **the same cells** with
`replaceExisting`. The runner cuts the bot's own wall block and places the
door (`src/skills/base.ts` ~1226).

## Suspected cause (verify it, don't trust it)

`runDesignSliceWork` (`src/skills/base.ts` ~1180) re-verifies the completed
prefix `[0, resumeCursor)` before any resume, and fails with
`PROJECT_WORLD_CHANGED`, `retryable: false`.

`verifyDesignOperations` (`src/skills/base.ts:1084`) skips an op only when a
*later op inside the same range* targets its cell. The door ops sit at or
after `resumeCursor`, so the shell ops they will replace are still checked
against the wall material.

Once a `doors_windows` slice has started, the doorway reads `air` (cut, not
yet placed) or `oak_door` (placed). Any retry of that phase then trips the
prefix guard. That covers a door that didn't verify, a two-block door whose
upper op fails because the lower placement already filled it, an
interruption, or a slice yield.

`BuildProjectManager.retryBlocked` (`src/agent/build-projects.ts:266`)
retries six times and then gives up. The one completed cottage presumably
ran its door phase in a single pass.

Things to establish:
1. **Why the door phase didn't finish the first time.** For example: door
   verification against two door halves and state, or placing the upper half
   when the lower placement already made both.
2. **Why the resume guard then refuses.** A pending `replaceExisting` op
   that targets a prefix cell should make that cell acceptable as the old
   material, `air`, or the new material. Only that cell, and only for ops
   this blueprint owns. Owner fixtures elsewhere in a finished wall must
   still block.

Fix both if both are real. The guard fix alone would just re-run a door
phase that fails again.

## Scenario

Add `eval/scenarios/village-door-phase-resume.yaml`. Its `origin` must say
`production`, e.g. `"production: 11 of 13 village builds cancelled at
doors_windows, prefix mismatch on doorway cells (2026-10-22..11-02)"`. Tags:
`[build, building]`.

Rebuild the failing situation: a village shed (the smallest design) whose
shell and roof are complete and whose doorway is in the half-done state. Do
it once with the doorway cut to air and once with the door already placed,
as two scenarios or one parameterized scenario. Use `setup.commands` from
the real blueprint, plus whatever the harness needs to resume the project at
its `doors_windows` phase.

If the harness can't seed a project at a given phase without editing
`eval/` internals, stop and report what it would need. Don't edit the
harness. The alternative is to run the whole shed build and interrupt it at
the door phase, if the harness supports interruption.

Judge it by server truth:
- the doorway holds `oak_door` (both halves);
- the shed's blocks are unchanged elsewhere (`blocks_unchanged`, or
  `blocks_count` over the shell);
- the task completes.

It must be red on main: 0–2 of 5, failing for the production reason
(`PROJECT_WORLD_CHANGED`, prefix mismatch on the doorway).

## Also propose, don't do

The 13 cancelled projects are still in the production DB. In the proposal,
describe how they could be reopened once the fix is deployed (which status,
which phase cursor, whether the bot then finishes each one), plus the risk.
Anything that changes production state is the owner's call. Don't write to
it.

## Addendum (2026-11-25): harness support first, as its own branch

The first run stopped correctly. The harness can't seed a build project at
a phase. The owner authorizes the harness change below. It's an exception to
the "don't edit `eval/`" rule, for this feature only.

### Step A: branch `agent/eval-seed-project`, off main

Do this as its own branch. The gate fails any branch that edits `eval/`
internals, so this one doesn't go through the gate. The reviewer checks it
with the full suite and merges it to main before step B.

- **Make it additive only.** Add an optional `setup.project` to the
  scenario spec (`eval/minecraft/spec.ts`, plus the docs in
  `eval/README.md`). Every existing scenario must parse and run exactly as
  before. Don't touch baselines, predicates, the regression rule, budgets
  or `scripts/gate.ts`.
- **What `setup.project` holds:**
  - `structure`, e.g. `village:storage_shed`, so the agent's own
    development design for it is used;
  - `origin`, slot-relative;
  - `resume_phase`, e.g. `doors_windows`;
  - `source`, defaulting to `goal`.
- **What the seeder does** (`eval/minecraft/seed-agent-db.ts`, using the
  agent's own code just as it does for state and tasks):
  - create the project via `BuildProjectManager` / the repository, so the
    blueprint is frozen exactly as production freezes it;
  - mark every phase before `resume_phase` completed, with
    `verified_operations = total_operations`;
  - set the project's verification state and resume cursor to the start of
    `resume_phase`;
  - make the goal task the `build_project_slice` for that phase, filling in
    `projectId` / `phaseId`;
  - return the frozen blueprint's absolute operations in its out-json.
- **The world:** the harness then places every completed-phase operation
  in the slot (`setblock` per op, after `setup.commands`). The world
  matches the seeded state, and the scenario's own `commands` can then
  perturb it, e.g. `setblock` the doorway cells to `air`, or put an
  `oak_door` there.
- **Tests:** add harness unit tests next to the changed files:
  - a spec with `setup.project` parses;
  - the seeder output has completed phases, the right cursor and the
    linked slice task;
  - a spec without `setup.project` produces exactly the same seed as
    before.
- **Measure:** `npm run check` green, and one full suite run against
  `eval/baselines/main.json` with exit 0 and no regressions.
- **Propose:** write `eval/proposals/agent-eval-seed-project.md`.

### Step B: the fix, on `agent/fix-door-phase-resume` rebased onto step A

Now follow the main prompt above. The scenario seeds a `storage_shed` at
`resume_phase: doors_windows`. It runs twice, once with the doorway
perturbed to air and once with an `oak_door` installed, using two scenario
files if one can't be parameterized. Also run one attempt **without**
perturbation, and say whether the first door attempt itself fails. That's
the open question about why the door phase failed in the first place.

If step A merges while you're still on step B, rebase. Don't merge either
branch yourself, and never run `npm run gate`.

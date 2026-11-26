# Proposal: seed a village project at a saved phase

Branch: `agent/eval-seed-project`, based on main `2cbbf128`.
Implementation commit: `bc7c34ce42e3c514007ef0214eb75f1a685ca5cc`.

## Purpose and authorized scope

Production evidence in `docs/implementation-prompts/12-village-door-phase-resume.md`
(2026-11-25): 14 village builds started since 2026-10-22, one completed,
13 cancelled; 11 cancellations at `doors_windows`, 95–99% verified, with
doorway prefix mismatches. The original fix run stopped because eval could
not seed a frozen project at a saved phase.

This branch implements **step A only**, under the addendum's explicit
exception for harness project seeding. It must be reviewed directly, using
`npm run check` and the full suite; the gate rejects harness changes by
design. No gate was run. Step A must be reviewed and merged to main before
the door fix proceeds on `agent/fix-door-phase-resume`. Neither branch has
been merged or pushed by this agent.

## Implementation

- `eval/minecraft/spec.ts:20`: optional, strict `setup.project` with one
  of the five production `village:*` structures, slot-relative `origin`,
  canonical `resume_phase` and `source` (`goal` by default; `user` also
  supported). A project requires a `build_project_slice` task goal.
- `eval/minecraft/seed-agent-db.ts:50`: use the agent under test's
  `villageDesign` and `BuildProjectManager.createOrResume` to freeze the
  blueprint. Earlier chunks become completed with full verification
  counters; the selected phase starts at its first chunk, active and
  unverified. Project verification and resume state record exactly that
  completed prefix. Missing phases fail explicitly.
- Rebind the manager's single queued slice to the selected phase rather
  than leaving a stale shell task or cancelling the parent. Persist its
  project/phase IDs, blueprint hash, range, work key and resume state.
  Return all frozen operations with their absolute positions in
  `seed-out.json`. The goal task is that linked slice.
- `eval/minecraft/domain.ts:111`: prepare project DBs before world setup,
  then place only completed operations, in blueprint order, before scenario
  commands, container filling, invariant snapshots and player staging.
  The owner explicitly approved **seed blocks, then `setup.commands`** in
  this session to resolve the addendum's conflicting ordering statements.
  Commands run once, and doorway perturbations persist.
- Scenarios without a project keep the original setup order and exact
  seed input/output shape. Project-only imports are lazy, and
  `rebaseSeedImports` also rebases those dynamic imports for `--agent-root`.
  No production agent code, existing scenarios/fixtures/tests, predicates,
  budgets, regression rules, baseline, or gate code changed.

Usage and setup ordering are documented in `eval/README.md`.

## Validation

`npm run check`: **exit 0; 1,469 tests passed, zero failed**, including
six new harness tests in `eval/minecraft/project-seed.test.ts`:

- Project parsing, default source and invalid configuration rejection.
- Actual child-process seeding: production blueprint equality, completed
  phases, cursor/verification counters and one correctly linked queued
  slice, preserved without duplication after scheduler/project rehydration.
- First-phase seeding, pending future phases, user source and missing-phase
  errors.
- Legacy task and chat seeds retain their prior serialized forms and DB
  state, with no project rows.
- World operation order, no pending placements, absolute positions in a
  different slot, perturbations and unchanged legacy command order.
- Rebasing lazy imports when seeding a foreign agent checkout.

The check emits three existing missing-scenario-trailer warnings for
ancestor commits `b040235`, `d453795` and `d3c55b5`; no new warning is from
this branch.

### Disposable Minecraft smoke probes

Ran two one-attempt probes from ignored `eval/.scratch/project-smoke/`
against the unchanged production agent on the candidate harness. These are
feature probes, not the step B five-repeat reproduction or a green fix.
The slot-relative project origin was `(10,0,8)`; each watched a shed's
`doors_windows` slice. Both preserved the sampled shell/roof region.

Report:
`eval/reports/20261125T234224-p27599-2cbbf128-dirty.json`.
Artifacts:
`/tmp/blockhead-eval/20261125T234224-p27599/`.

- Doorway cut to air: server predicates **0/1**; task `blocked`, reason
  `world.changed`. Error: prefix `93/95`, op-00009 and op-00029 expected
  cobblestone and observed air. This confirms the feature reaches the
  production resume guard rather than a missing-project error.
- Intact doorway: both door halves eventually existed, so the server
  predicates **1/1**, but the task was **blocked**, not completed. Its log
  first shows `design slice could not verify operation op-00096`, requeues
  the slice, then reports prefix `93/95` with op-00009 observed oak_door and
  op-00029 observed air. Final reason `world.changed`; the trace also has
  `world.placement_failed`. This is useful evidence for step B's unanswered
  first-attempt question, not evidence of a successful build.

### Full suite against the committed baseline

Command: `EVAL_PORT=27599 npx tsx eval/run.ts --baseline eval/baselines/main.json`.
Ports 27599/27598 were checked free before use.

Result: **exit 0**, valid suite, 22 scenarios and 110 attempts, 3,120
seconds. The intentional `_sanity-fail` self-check passed 0/5 as expected
(five clean `path.no_route` failures); `_sanity-pass` passed 5/5. Every
ordinary scenario passed 5/5: **zero regressions, zero improvements,
20 unchanged**, with no added or removed scenarios.

Report: `eval/reports/20261125T234348-p27599-bc7c34ce.json`.
It records `gitSha: bc7c34ce42e3c514007ef0214eb75f1a685ca5cc` and
`gitDirty: false`. Console output is retained at
`/tmp/blockhead-eval-seed-project-suite.log`.

Exact `formatDiff` output:

```text
unchanged: 20
```

## Risk and limits

This feature is opt-in and affects disposable eval databases/worlds only.
It seeds history; it does not run prior building actions or establish that
the agent could execute them from scratch. Review the generated blueprint
and scenario commands when using it as a reproduction. Project setup uses
the current compiler/design in the agent checkout; it does not import
historical production snapshots.

The manager-generated slice uses the project's source and production task
defaults; `goal.task` supplies the required task type, not overrides of
the linked child's identity, objective, parameters or priority. The
harness watches **one slice**: its completion is not a predicate for final
project verification. World snapshots include scenario perturbations.
These details are documented to prevent misleading future scenarios.

## Not done

The door/resume implementation fix, five-repeat air/installed-door scenarios,
and a proposal for reopening cancelled production projects belong to step B
after this harness change is reviewed and merged. No production DB/logs
were opened or changed; no live server commands, deploys or service
restarts were performed. Baselines remain unchanged.

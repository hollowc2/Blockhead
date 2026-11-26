# Proposal: resume village doors without abandoning the build

Branch: `agent/fix-door-phase-resume`, rebased onto merged main `0a406e7`.
Harness completion check: `8247304`.
Fix and reproduction scenarios: `77a64a50d3fd6efe84b04cb20141676ced49f6b8`.

## Production evidence

The 2026-11-25 prompt records 14 `village:*` builds started since
2026-10-22: one completed and 13 cancelled. Eleven were cancelled in
`doors_windows`, 95–99% verified, after six retries of a completed-prefix
mismatch on doorway cells. Cancelled projects continue reserving their
sites. This is the production evidence supplied in
`docs/implementation-prompts/12-village-door-phase-resume.md`; this run did
not open production DBs or logs.

The roof-anchor failure `f8195148` and unknown-cause entries `2ea4e35c` /
`39ac6aed` named in the prompt are outside this fix. The supplied counts and
abbreviated ID examples need reconciling against a fresh snapshot before
any operational recovery; they are not an executable list of full IDs.

## Cause, established on main

1. `src/skills/base.ts:1182`: the resume guard verified only the completed
   prefix. An upcoming replacement was outside that range, so a doorway
   the blueprint itself had cut to air or replaced with a door still had
   to match the earlier cobblestone shell operation. That produced
   `PROJECT_WORLD_CHANGED` (`world.changed` in traces), non-retryable at
   the skill layer. Final verification's within-range supersession rule
   was correct; using that same strict scan as a transition guard was not.
2. `src/skills/base.ts:1222`: lower-door placement can be acknowledged
   before Mineflayer observes the upper door block update. The upper
   operation immediately saw air, tried to place another door on the
   existing lower half, and found no valid reference face: doors are
   interactable support blocks. All five placement attempts failed
   immediately. A retry then hit cause 1.

An unperturbed, already-built shell/roof probe on main confirmed cause 2:
the log reports `no authoritative support block` for the upper cell on
attempts 0–4, then `design slice could not verify operation op-00096`,
followed by the doorway-prefix error. This was not merely inferred from
the interrupted-world scenarios. The probe's task was blocked even though
both door halves subsequently existed on the server.

## Fix and boundary

The fix stays in the shared frozen-design slice runner:

- Permit a prefix mismatch only when that exact cell has an earlier owned
  structural operation and a pending `replaceExisting` operation in the
  **current slice**. Its observed state must be air or the replacement
  material; the original material already passes normal verification.
  Unloaded cells, foreign fixtures, unrelated walls, non-owned operations,
  and replacements outside the active slice still block. All mismatches
  are inspected before filtering; diagnostics retain bounded samples.
- Before executing an upper door operation whose paired lower operation
  is already observed, poll for its authoritative block update for at most
  750 ms. Do not require another door item or attempt to stack another door
  on the lower half. A missing upper half remains unresolved, with its
  cursor unchanged and retryable `PLACEMENT_FAILED`; it is never counted
  as completed solely because the lower door exists.
- Keep `verifyDesignOperations` and final project verification strict.
  Allowed transition states do not increment the pending phase's verified
  work. Placement and verification checkpoints still provide the evidence
  that advances the project.

Six new tests in `src/skills/base-door-resume.test.ts` cover transition
states, preservation boundaries, one-door placement, a preinstalled door
with no inventory, delayed upper-half observation after a saved cursor,
and an upper half that never appears. Existing tests were not edited.

## Explicitly authorized harness exception

After step A was merged at the owner's request, this session identified a
second harness gap: server blocks alone cannot distinguish a preinstalled
door with a blocked task from completed work. The owner explicitly approved
the optional task-completion check in this session.

Commit `8247304` adds `task_completed: {}` to the Minecraft predicates and
passes the already-recorded persisted goal status to it. A scenario must
also have server-truth success checks; record-only success, even through
`any_of`, is rejected. Existing scenarios do not opt into the check, and
their pass/fail behavior remains unchanged. A new harness test checks
completed/blocked/failed/cancelled/active/queued/missing states and parsing.
The README documents the exception. No baseline, regression rule, budget,
gate script, or existing scenario/fixture/test changed.

This exception means an unmodified gate will reject the harness diff.
Reviewers should review the authorized harness commit directly (or land it
separately before checking the remaining fix). No gate was run.

## Reproduction and before / after

Both added scenarios use the agent's production `village:storage_shed`
blueprint, seeded at `doors_windows`. `setup.commands` perturbs the two
doorway cells; all other completed shell/roof cells, including the front
wall around and above the doorway, are protected by four
`blocks_unchanged` regions. Success requires lower and upper oak-door block
states **and** completion of the linked slice task. Repeat count is five,
wall budget 90 seconds, tags `[build, building]`, and origin records the
production counts/date range.

- `eval/scenarios/village-door-phase-resume.yaml` (air): **0/5 → 5/5**.
- `eval/scenarios/village-door-phase-resume-installed.yaml` (installed
  door): **0/5 → 5/5**.

Main agent commit: `0a406e7`, run with
`--agent-root ../eval-seed-project` from this harness checkout. All ten red
attempts were blocked with `world.changed`, prefix `93/95`, op-00009 and
op-00029 expected cobblestone and observed air or oak_door, respectively.
In the installed-door scenario the world predicates held but the required
task-completion check correctly failed. Both green scenarios completed
their tasks and preserved every protected region, with zero deaths.
Read-only inspection of all ten saved green attempt DBs also found the
parent projects `completed` with `finalVerificationPassed: true`. Final
verification observed 95 distinct final cells from 97 operations (the two
door operations supersede two shell operations).

Reports (relative to this worktree):

- Red: `eval/reports/20261126T031006-p27599-0a406e75.json`.
  Artifacts: `/tmp/blockhead-eval/20261126T031006-p27599/`.
- Green: `eval/reports/20261126T031358-p27599-0a406e75-dirty.json`.
  Artifacts: `/tmp/blockhead-eval/20261126T031358-p27599/`.

The no-perturbation probe used an ignored scratch copy with `commands: []`
and one repeat. It was **0/1 blocked on main → 1/1 completed on the fix**:

- Main: `eval/reports/20261126T031200-p27599-0a406e75.json`.
  Log: `/tmp/blockhead-eval/20261126T031200-p27599/village-door-phase-first-attempt-1/agent.out`.
- Fix: `eval/reports/20261126T031606-p27599-0a406e75-dirty.json`.

Targeted green reports were made before the implementation commit; they
have the same code subsequently committed as `77a64a5`. The full-suite
measurement runs from that clean commit.

`npm run check`: **exit 0; 1,476 tests passed, zero failed**. The three
existing missing-scenario-trailer warnings are from ancestor commits
`b040235`, `d453795`, `d3c55b5`, not these commits. Focused harness tests
passed 7/7. On the old runner, the six new runner tests produced five
failures and one passing preservation check; all six pass with the fix.

### Full suite against `eval/baselines/main.json`

Command: `EVAL_PORT=27599 npx tsx eval/run.ts --baseline eval/baselines/main.json`.
Both game/RCON ports were checked free before the runs. The suite includes
24 scenarios / 120 attempts (the 22 existing scenarios plus both new ones).

Result: **exit 0**, valid suite, **zero regressions, zero improvements,
20 unchanged baseline scenarios**, plus both new scenarios at 5/5. All
120 attempts behaved as expected: `_sanity-fail` produced its five clean
`path.no_route` failures, and every other attempt passed. Wall time:
3,254 seconds.

Report: `eval/reports/20261126T031639-p27599-77a64a50.json`, recording
`gitSha: 77a64a50d3fd6efe84b04cb20141676ced49f6b8`, `gitDirty: false`.
Console log: `/tmp/blockhead-door-suite.log`. The committed baseline was
not rewritten.

Exact `formatDiff` output:

```text
new scenarios:
  village-door-phase-resume: - -> 5/5
  village-door-phase-resume-installed: - -> 5/5
unchanged: 20
```

## Reopening cancelled projects: proposal only

Deployment and any production writes need a separate owner decision. A code
deployment alone will not reopen these projects: `loadUnfinished` excludes
`cancelled`, and `resumeLatest` / `createOrResume` are not a recovery API for
those cancelled identities. Creating another project at the same site
would lose the intended frozen history and risk overlapping reservations.

After deploying an independently reviewed fix, a controlled recovery tool
could work as follows, one project at a time:

1. Read a fresh snapshot, enumerate full project/task IDs, and dry-run a
   verification against each stored frozen blueprint and current world.
   Separate the confirmed door-prefix cases from roof/unknown failures.
   Check fixtures, accessibility, materials and any new owner changes.
   Never recompile an old project or transplant a cursor from a new design.
2. For a confirmed door-phase candidate, use its stored `currentPhaseId`
   and phase range. Set the project to `active` and that phase to `active`;
   keep earlier phases completed and later phases pending. Reset the
   target phase's verified counter to zero and its resume cursor to
   **that frozen phase's `operationStart`** (95 for the reproduced shed's
   range `[95,97)`). Starting the small phase again permits both door ops
   to be observed afresh, including a preinstalled door.
3. Reconcile project verification to the genuinely verified earlier prefix,
   set `lastVerifiedOperationId` to the preceding stored operation, clear
   stale errors/shortages/retry timestamps, and reset the six-retry give-up
   counter. Preserve the original IDs, design, blueprint hash, origin,
   source, reservation and audit history; append a distinct recovery event.
4. Leave cancelled child rows cancelled. Reconcile any leftover live child
   work to avoid a duplicate, then use `BuildProjectManager.scheduleNextWork`
   to create/resume exactly one correctly linked slice with the stored
   phase range and a cursor at its start. For a fresh task the normal
   runner starts at that range start without historical task resume data.
   Never resurrect a stale child checkpoint at an unverified operation.
5. Watch the slice and subsequent `build_project_verify`. Mark a project
   completed only after normal final verification succeeds. If it blocks
   for changed fixtures or another real mismatch, leave it for inspection;
   do not discard reservations or erase the new failure to force progress.

For an unchanged, reachable, supplied site with only the doorway transition
problem, the observed shed tests support expecting the bot to finish the
door phase and proceed to final verification. They do **not** establish
that all 13 live projects can finish: other village types, old compiler
snapshots, stale world state and the out-of-scope failure causes still need
inspection. The roof-anchor case needs its own navigation diagnosis;
unknown-cause cases should not be reopened blindly.

## Risk and what to watch

The guard now tolerates cleared/replaced cells only in an explicitly owned,
pending replacement footprint. An owner intentionally removing such a
doorway wall can therefore be interpreted as unfinished authorized work;
fixtures or different materials there still block. Window replacements use
the same rule, so watch village window completion as well as doors.
Unloaded cells remain blockers. Final verification remains strict.

The upper-half wait is bounded and observes real blocks; longer network
lag can still yield retryable placement failure. Watch `world.placement_failed`,
`world.changed`, door-phase retries and final-verification outcomes after
an eventual deployment. Monitor completion/cancellation rates and reserved
site counts; reopening a project must not release its site prematurely.

## Not done

No gate, push, deployment, production command, DB/log access, restart or
production-state recovery was performed. Automatic revival of cancelled
projects and unrelated roof/unknown causes are deliberately excluded.

## Owner-authorized integration

After this proposal, the owner instructed the agent to proceed. Manual
review of the branch diff, preservation tests and full-suite evidence found
no merge-blocking issues. The code, tests, scenarios and harness match the
measured commit `77a64a5`; only this proposal was added afterward.

The integration merge promotes the successful 120-attempt report above,
byte for byte, to `eval/baselines/main.json`. Its original measured commit
and clean-state metadata are retained. No new full-suite run is claimed;
the already-tested code is unchanged. Baseline scenario IDs and rates are
validated against the merged scenario set. The original proposal's
baseline was unchanged during implementation; this baseline update is
part of the subsequent owner-authorized merge.

Deployment and reopening cancelled production projects remain separate
owner decisions. No production recovery has been performed.

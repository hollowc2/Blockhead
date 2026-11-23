# CobbleBob as an agent research sandbox: traces, scorecards, evals, and a self-improvement loop

CobbleBob is meant to become a testbed for long-running autonomous agents.
That means measurable objectives, reproducible evaluation, execution traces,
and eventually an outer loop that finds failures, proposes fixes, tests them
and shows measurable progress. The Minecraft bot is the system under test.
The parts we want to reuse later are the loop and its interfaces
(trace → score → scenario → triage → patch → re-score), not the Minecraft
skills.

Each phase below is one agent prompt. Run them **in order**. Each phase
depends on the previous one. P1 is the base for all of them.

## Why this order (facts from the code and data, 2026-11-22)

- **Failures can't be analyzed.** `SkillResult.errorCode`
  (`src/skills/skill-library.ts`) already has a `SkillErrorCode` union. The
  `tasks` table (`src/memory/migrations.ts`) has no column for it, though,
  and keeps only the free-text `last_error`. The top production failures are
  `could not return home: failed` (≈1,559) and `could not reach home: failed`
  (≈474). Skills build that text from `returned.status` and drop
  `returned.error` (`src/skills/utility.ts:87,199`,
  `src/skills/ensure-item.ts:582`, `src/skills/delivery.ts:129,236`,
  `src/skills/gather-food.ts:745`, `src/skills/ensure-torches.ts:189`).
  Meanwhile `src/minecraft/movement.ts` produces specific causes: "pathfinder
  stalled without progress", "no supported route into home; entrance needs
  repair", "arrival precondition: …", "pathfinder reported arrival N blocks
  from the goal". The cause is known and then thrown away.
- **The model barely drives the bot.** Of ≈84.6k tasks, the LLM director
  created 351 and the owner 21. The rest came from deterministic rails
  (`background` 65.5k, `goal` 14.3k, `maintenance` 4.2k). Comparing models
  means nothing until the model has a real job (P6).
- **One task type dominates the volume.** `upgrade_equipment` has ≈60k
  completed runs, almost all of them no-ops. Trace volume has to account for
  hot loops like this one.
- **Nothing can be reproduced.** Verification today means watching the live
  world on Maia. A throwaway vanilla server on zeus already works for repros
  (see "Local repro server" below). Nothing turns it into a repeatable suite.
- **`data/blockhead.db` in this checkout is the live production DB.** Maia's
  `blockhead.service` runs the runtime copy's code with
  `WorkingDirectory=/mnt/Repos/Games/Blockhead` (NFS), so `data/` and `logs/`
  here are live. Reading the WAL DB from zeus over NFS gives false
  "malformed" errors because NFS can't share the WAL index. Never open it
  read-write from zeus, never migrate it by hand, and never point a test or
  eval agent at it. Take production numbers on Maia, from an online-backup
  snapshot.

## Shared rules for every phase (read first)

- Read `README.md`, `docs/known-issues.md`, `docs/world-action-call-graph.md`
  and your phase's section. The current code is the source of truth. Line
  numbers here may be stale.
- **Observation must not change behavior.** Tracing, reason codes and
  scorecards must leave unchanged what the bot does, when it retries, and how
  the watchdog fingerprints actions (`src/agent/watchdog.ts`). If a phase finds
  a behavior bug, write it down. Fix it only in a separate commit with its own
  test, and say so in the report.
- **Keep the domain seam.** New generic modules (`src/trace/`, the generic
  core of `eval/harness/`) must not import `mineflayer`, `src/minecraft/`,
  `src/skills/` or Minecraft types. Minecraft-specific fields go in a
  free-form `attrs` object or in a separate adapter (`eval/minecraft/`). Add a
  test that fails if these generic modules import anything from those
  domain paths. Don't build a plugin framework: one interface plus one
  Minecraft implementation is enough until a second domain exists.
- **Hot path budget.** Trace writes must not block a skill. Buffer spans in
  memory and flush them in one `better-sqlite3` transaction, about every
  second and at shutdown (`src/agent/shutdown.ts`). The memory buffer has a
  cap. On overflow, drop spans and count the drops. Never throw into the
  caller.
- **Live world.** Don't change the live world on Maia (no `/fill`, `/give`,
  `/tp`, no gamerule changes) except as covered by the existing memory rules on
  time control. Scenarios run only on the disposable zeus server.
- **Deploys.** P1 and P2 may be deployed to Maia with `scripts/deploy-maia`
  once `npm run check` passes locally (owner standing approval). The script
  refuses uncommitted tracked changes, and `npm ci` over NFS takes more than
  10 minutes. Remember the persisted watchdog cooldown (up to 10 minutes)
  after a restart. Phases P3–P6 do not deploy bot behavior changes. P5's gate
  always needs the owner's explicit approval before an agent-authored patch
  reaches Maia.
- **Outward-facing actions.** Don't create GitHub issues or PRs, push
  branches, or send notifications (Telegram etc.) without the owner
  confirming the first one. Local markdown and local branches are fine.
- Match the surrounding code style: dense doc comments that explain *why*,
  `logger` from `src/logger.ts`, Zod for config (`src/config/schema.ts`), and
  numbered migrations in `src/memory/migrations.ts`. Commit each phase
  separately with conventional prefixes (`feat(trace):`, `feat(eval):` …)
  after `npm run check` passes.
- Finish every phase with a report: files changed, tests actually run (with
  counts), what ran on the real server versus only in unit tests, numbers
  observed, and open questions. Keep local proof separate from deployed
  observation.

---

## P1: run IDs, trace spans and reason codes

Goal: every settled task can explain *why* in a code from a fixed list, and
every run can be replayed as a tree:
`run → task → skill → step → world action / movement → LLM call`.

### 1. Run metadata

New table `runs`, written once at process start in `src/index.ts`. Fields:
`run_id` (uuid), `started_at`, `ended_at` (set on clean shutdown), `git_sha`
(read at startup; `unknown` when there's no git), `config_hash` (sha256 of
the normalized config with secrets removed), `model` (configured model id,
not the endpoint URL), `world_key`, `host`, `mode` (`live` | `eval`).
Everything else written in this phase carries `run_id`.

### 2. Spans (`src/trace/`)

- `src/trace/span.ts`: `startSpan(kind, name, attrs?)` / `span.end(status,
  reason?)`, plus `withSpan(kind, name, fn)`. The current span is kept in an
  `AsyncLocalStorage`, the same pattern as `worldActionContext` in
  `src/agent/world-actions.ts`, so children nest without threading
  parameters. `kind` is one of `task | skill | step | world_action | movement
  | llm | interrupt`.
- Table `trace_spans`: `span_id`, `run_id`, `parent_span_id`, `task_id`,
  `kind`, `name`, `started_at`, `ended_at`, `status`
  (`ok|partial|failed|blocked|interrupted|cancelled`), `reason_code`,
  `reason_detail_json`, `attrs_json`. Add indexes for `(run_id, started_at)`,
  `(task_id)` and `(reason_code, started_at)`.
- Instrumentation points:
  - the task-dispatcher run/settle path (`src/agent/task-dispatcher.ts`,
    around `recordOutcome` / `settleResult`) opens and closes the `task` and
    `skill` spans;
  - `WorldActionExecutor` (`src/agent/world-actions.ts`) opens a
    `world_action` span;
  - `goHome`, travel and `stepOffPerch` (`src/minecraft/movement.ts`) open
    `movement` spans;
  - `LlamaClient.complete` (`src/llm/client.ts`) and the decision maker
    (`src/llm/decider.ts`) open `llm` spans. Attrs: call type, latency,
    validation result, tool chosen, prompt/response token counts if
    available. Don't store prompts in the span; the debug log already has
    them.
  - Add `step` spans only at the natural phase boundaries skills already log,
    such as bootstrap stages and the build/terrain phases. Don't wrap every
    helper.
- **Hot-loop compaction.** A task that completes without opening any
  `world_action` or `movement` span is a no-op (e.g. most `upgrade_equipment`
  runs). Store it as a row in a `trace_noops` counter table keyed by
  `(run_id, task_type, hour)` instead of as spans.
- **Retention.** Prune spans older than 14 days, at startup and hourly, and
  log how many were pruned. Measure rows/day and DB growth in the report.

### 3. Reason codes (`src/trace/reasons.ts`)

- Define a dotted, hierarchical, **closed** list. Every code gets a one-line
  description, a `retryable` default and a coarse `category`
  (`path|target|hazard|resource|inventory|policy|world|llm|internal`). Start
  from:
  - `path.no_route`, `path.stalled`, `path.no_progress`,
    `path.false_arrival`, `path.arrival_precondition`,
    `path.entrance_blocked`, `path.water_blocked`, `path.timeout`,
    `path.perch_stranded`
  - `target.not_found`, `target.unreachable`, `target.protected`
  - `hazard.too_dangerous`, `hazard.lava`, `hazard.water`,
    `hazard.falling_blocks`, `hazard.hostile`
  - `resource.insufficient`, `resource.tool_required`, `inventory.full`
  - `world.not_observed`, `world.unsafe_geometry`, `world.no_safe_ground`,
    `world.return_route_lost`
  - `storage.not_found`, `storage.unreachable`, `container.timeout` (the
    `windowOpen did not fire within 20000ms` cluster)
  - `policy.pvp_forbidden`, `policy.dimension_forbidden`, `policy.expedition`
  - `health.low`, `health.regen_timeout`
  - `llm.invalid_decision`, `llm.unavailable`, `llm.timeout`
  - `watchdog.blocked`, `scheduler.no_progress`, `interrupt.abandoned`
  - `internal.exception`, `unclassified`
- Map every existing `SkillErrorCode` to a dotted code in one table, with a
  test that the mapping is total. Keep `SkillErrorCode` for compatibility;
  don't rename it across 21 skills.
- `MovementResult`'s `failed` variant gets a `reason` field. Set it at every
  `status: "failed"` site in `movement.ts`, and carry the existing `error`
  string into `reason_detail`.
- Fix the drop points listed under "Why this order". Each skill that turns a
  movement result into a `SkillResult` must pass `reason` and `error` through:
  add an optional `reason?: ReasonCode` and `detail?: Record<string,unknown>`
  to `SkillResult` instead of rewriting messages. Keep the human `message` as
  it is. The dashboard and the LLM context read it.
- Migration: add `reason_code TEXT` and `reason_detail_json TEXT` to `tasks`,
  plus an index on `reason_code`. The scheduler's settle/block/requeue paths
  (`src/agent/scheduler.ts` `blockActive`, `requeueActive`, `resumeBlocked`,
  watchdog block at ≈`:326`) write them.
  `requeueActive`'s "no progress after N attempts" becomes
  `scheduler.no_progress` with the underlying code in detail.
- `unclassified` is allowed but counted. Add a test that walks the codebase
  for `status: "failed"`/`"blocked"` returns in skills and movement and fails
  if a new one omits `reason`. A grep-based test is fine. Report how many
  sites were classified and how many are still `unclassified`.

### 4. Acceptance

- Unit tests: nesting across `await`s; the flush buffer cap and drop counter;
  no-op compaction; retention; the totality of the `SkillErrorCode` mapping;
  the domain-seam import test; a failing `goHome` in a fake bot produces a
  task row with a specific `path.*` code.
- Real-server check on zeus: run the agent against the local repro server
  and force a home failure (fill the entrance, or flood a gap). Then query
  `trace_spans` and show the span tree and code in the report.
- Deploy to Maia. After ≥6 hours, report spans/day, DB growth, the
  distribution of reason codes for the `go_home` / `could not return home`
  cluster, and the `unclassified` share.

---

## P2: daily scorecard from production

Goal: a baseline you can read and diff, built from data the bot already
writes, with no scenarios yet.

- `scripts/scorecard.ts` (`npm run scorecard -- --db <path> --since <iso>
  --until <iso> --out <dir>`). It opens the DB **read-only**. When run against
  a live WAL DB it first takes a consistent snapshot with the SQLite online
  backup API into a temp file. It writes `scorecard-<date>.json` and a short
  `scorecard-<date>.md`.
- Metrics, per window (default: the previous UTC day):
  - per `task.type × source`: attempts, completed/partial/failed/blocked/
    cancelled, success rate, and median/p90 duration from
    `started_at`/`completed_at`;
  - **attempts to success**: per work key or watchdog fingerprint, how many
    failed attempts came before the first success, and how many fingerprints
    never succeeded in the window;
  - deaths per day and death causes (`death_events`; the server's
    `logs/latest.log` has the exact cause if `death_events` lacks it, but
    only read it if that's cheap);
  - **idle fraction**: wall time with no active task span while connected;
  - top 15 reason codes by count *and* by time lost (the sum of durations of
    failed attempts);
  - LLM: calls by type, validation failures, p50/p90 latency, and the share
    of tasks the model originated;
  - P1 trace health: span rows, drops, `unclassified` share.
- **Pre-P1 history.** Spans and reason codes don't exist yet for older data.
  Cluster `last_error` by normalizing numbers, coordinates and item counts
  (e.g. `could not clear or plant the field at 48,-24` → `could not clear or
  plant the field at <xyz>`), and label those rows `legacy:<cluster>`. This
  gives a usable baseline for the weeks before P1.
- Generic/domain split: the scorecard core reads only `runs`, `tasks`,
  `trace_spans` and `trace_noops`. Deaths and anything else Minecraft-specific
  come from a small `scorecard/minecraft.ts` section.
- Schedule: a user-level systemd timer on Maia (`deploy/blockhead-scorecard.
  {service,timer}`, modeled on `deploy/blockhead-logrotate.*`). It runs daily
  at 00:15 local and writes to `data/scorecards/` in the service working
  directory (snapshot into Maia's local `/tmp`). It must be read-only against the DB and low priority
  (`Nice=19`, `IOSchedulingClass=idle`).
- **Baseline document.** Run the scorecard on Maia's DB for the last 14 days
  and commit the result as `docs/research/baseline-2026-11.md`, giving the
  top 5 clusters by time lost and the deaths per day. It is the "before"
  number for everything after.
- Acceptance: unit tests on a fixture DB built in the test (no real DB in the
  repo); one run against a Maia snapshot; the timer deployed, with its first
  output shown in the report.

---

## P3: scenario harness (`npm run eval`)

Goal: a repeatable suite where a bot gets a goal in a controlled world and
is judged by **server truth**, with a JSON report that can be diffed.

### Layout

```
eval/
  README.md                 how to write and run a scenario
  scenarios/*.yaml          one scenario per file
  harness/                  generic core: spec schema, runner, budgets, report, diff
  minecraft/                server lifecycle, RCON, setup ops, predicates, bot launcher
  reports/                  gitignored; baselines are committed under eval/baselines/
```

### Scenario spec (Zod-validated)

```yaml
id: home-across-river
origin: "production cluster legacy:could not return home: failed (≈1,559 failures)"
tags: [homing, water]
world: { template: flat-stone, seed: 12345 }   # or `superflat`/`void`
setup:
  gamerules: { doDaylightCycle: false, doMobSpawning: false, randomTickSpeed: 0 }
  time: 6000
  difficulty: peaceful
  commands:                          # run over RCON, relative to the scenario origin
    - fill ~-20 ~-1 ~-3 ~20 ~-1 ~3 water
  home: { x: 0, y: 64, z: -30 }      # seeded into the fresh agent DB
  bot: { spawn: { x: 0, y: 64, z: 30 }, inventory: [{ item: bread, count: 8 }] }
goal:
  task: { type: go_home, params: {}, source: goal }   # or `chat: "come home"` for LLM scenarios
llm: off                             # off | live | scripted:<fixture>
budgets: { wall_seconds: 240, deaths: 0 }
success:                             # all must hold, judged over RCON
  - player_within: { x: 0, y: 64, z: -30, radius: 2 }
invariants:                          # must hold for the whole run
  - deaths_at_most: 0
  - blocks_unchanged: { from: [-5, 60, -35], to: [5, 70, -25] }
repeat: 5
```

### Runner

- **Server lifecycle** (`eval/minecraft/server.ts`). Use the vanilla 1.21.4
  jar that Maia runs (`scp maia:mc-server/server.jar`, cached in a gitignored
  `eval/.cache/`). Set `online-mode=false`, port 25599, RCON 25598,
  `spawn-protection=0`. Give each scenario attempt a fresh world dir copied
  from a pre-generated template, so attempts can't contaminate each other.
  The harness owns the process and always stops it, including on Ctrl-C.
- **Agent launch.** Run the real agent, not a hand-written driver, with an
  eval config: a temp DB, `mode: eval` in `runs`, home from the spec, the
  dashboard/stream/public listeners off, and the LLM per `llm:`. That needs
  a small refactor so `src/index.ts` exposes
  `startAgent(config, overrides) → { stop(), scheduler, db, runId }`.
  Keep `npm start` behavior identical and cover the refactor with a test. For
  `llm: off`, use the existing deterministic director fallback. For
  `scripted`, use a fake `LlamaClient` that replays fixture responses (it is
  also how the harness tests itself).
- **Goal injection.** Enqueue `task:` goals directly through the scheduler
  API. `source: user` bypasses the watchdog (see `watchdog.ts` header), so
  only use it when the scenario is about owner commands. Send `chat:` goals
  from a second offline mineflayer client named as the configured owner.
- **Predicates** (`eval/minecraft/predicates.ts`), all judged over RCON:
  - `player_within`: from `data get entity CobbleBob Pos`;
  - `inventory_has` / `inventory_lacks`: from `data get entity CobbleBob
    Inventory`;
  - `block_is`: `execute if block`;
  - `region_matches` / `blocks_count`: `execute if blocks` or counted
    `execute if block` probes;
  - `deaths_at_most`: a `deathCount` scoreboard objective created during
    setup;
  - `blocks_unchanged`: snapshot the region at setup, compare at the end.

  Bot-reported task status may go into the report as a *secondary* field. It
  never decides pass/fail.
- **Budgets.** On wall-clock or death budget exhaustion, stop the agent
  cleanly, record `budget_exhausted` and still evaluate predicates.
- **Report** (`eval/reports/<utc>-<sha>.json`). Per scenario: attempts,
  pass count, pass rate, durations, deaths, and the reason codes seen in that
  run's `trace_spans` (top 5 plus the final task code). Also the harness
  version, git sha, dirty flag, and model/LLM mode.
- **Diff** (`npm run eval -- --baseline eval/baselines/main.json`). It lists
  regressions, improvements, new and removed scenarios. A regression is a
  pass-rate drop larger than noise. With `repeat: 5`, treat a drop of ≥2/5,
  or any drop from 5/5, as a regression. Write the rule down in
  `eval/README.md` and keep it in one function. Exit non-zero on regression.
- **Self-checks.** `eval/scenarios/_sanity-pass.yaml` (bot already at home)
  must always pass. `_sanity-fail.yaml` (home sealed in bedrock) must fail
  with a `path.*` code. If either one misbehaves, the suite is invalid.

### Seed scenarios (from the biggest production clusters)

Write at least these. Each one names its production cluster in `origin`.

1. `home-across-river`: a water strip between the bot and home.
2. `home-from-pit`: the bot at the bottom of a 4-deep, 1-wide shaft with no
   blocks in inventory, then with dirt.
3. `home-from-perch`: the bot on a 4-high scaffold pillar near home
   (regression for `stepOffPerch`).
4. `home-entrance-blocked`: home's door cell filled. It must come back
   either arrived or with `path.entrance_blocked`, never as a timeout.
5. `night-shelter-bad-ground`: sand/gravel/water floor around the bot
   (cluster "no safe ground to dig a night shelter nearby").
6. `clear-field-remnants`: a plot with floating trunk halves and a water
   cell (clusters "could not clear or plant the field at <xyz>").
7. `reach-furnace`: a furnace inside a walled base reachable only through
   the door ("could not reach the furnace").
8. `container-open`: a chest behind a slab or at a corner (the
   `windowOpen did not fire` cluster).

Run the full suite with `repeat: 5` on current `main`. Commit the report as
`eval/baselines/main.json` and summarize it in the P3 report. **Failing seed
scenarios are expected and useful.** Don't fix the bot in this phase.

### Acceptance

- Unit tests for spec parsing, the diff/regression rule, budget handling and
  predicate parsing of RCON output (from recorded strings).
- Both sanity scenarios behave as specified on the real server.
- The full suite runs end to end with one command on zeus. Report the wall
  time. Under 30 minutes for the seed suite at `repeat: 5` is the target;
  if it is slower, say where the time goes.

---

## P4: every fix becomes a regression scenario

Goal: the suite grows out of the commit history.

- Convention, written into `eval/README.md` and a short new
  `CONTRIBUTING.md`: a `fix:` / `fix(...)` commit touching `src/skills/`,
  `src/minecraft/` or `src/agent/` carries a trailer, either
  `Scenario: eval/scenarios/<id>.yaml` or
  `Eval-Exempt: <one-line reason>`.
- `scripts/check-fix-scenarios.mjs` checks the trailers of a commit range
  (default `origin/main..HEAD`, or the last commit when there's no remote).
  Add it to `npm run check` as a non-fatal warning first. Make it fatal only
  after the owner agrees.
- **Prove that scenarios catch bugs.** Backfill scenarios for the most recent
  movement/homing fixes where feasible. Start with
  `fc014a4`, `2a09243`, `2554100`, `d31951d` and `b432fe3`, then go further
  back through `git log --grep '^fix'`. For each one, use `git worktree` to run
  the scenario on the fix's **parent** (expected: fail) and on the fix
  (expected: pass). Keep only scenarios that tell the two apart. Report the
  hit rate: written, discriminating, flaky, and infeasible with the reason.
- Update `eval/baselines/main.json`.

---

## P5: the improvement loop, in three stages

Run each stage only after the previous one has worked on real data.

### 5a. Triage (scheduled, read-only)

- `scripts/triage.ts` reads the latest scorecard, the previous seven, and
  `trace_spans`. It groups failures by `(task type, reason_code)` and ranks
  the groups by time lost, flagging **new** and **rising** groups (≥2× the
  7-day median). For each top group it pulls three example span trees and
  their log context (from `logs/blockhead.log*` on Maia, by time window and
  task id).
- Output: `data/triage/<date>.md`, one section per group: what happens, how
  often, time lost, example traces, and the matching scenario if one exists
  (`origin`/tags). If there is no scenario, list it as a **scenario gap**.
- Run it daily after the scorecard (same timer pattern). Creating GitHub
  issues is behind `--issues` and needs the owner to confirm the first one.

### 5b. Propose (coding agent, human-invoked)

- Write `docs/implementation-prompts/agent-fix-loop.md`, a reusable prompt
  for a headless coding agent (`claude -p`, or a worktree agent) that takes
  one triage group and:
  1. writes a scenario reproducing it, which must **fail on current main**
     (if it can't reproduce the failure, it stops and reports why);
  2. finds the root cause, patches it and adds unit tests;
  3. runs the new scenario plus the full suite (`repeat: 5`) and diffs
     against `eval/baselines/main.json`;
  4. commits on a branch `agent/fix-<group>` with the `Scenario:` trailer
     and writes `eval/proposals/<branch>.md` with before/after numbers.
- **Guardrails against gaming the benchmark.** In the same change, the agent
  may add scenarios but may not edit or delete existing scenarios,
  predicates, budgets, the regression rule, or `eval/baselines/`. A check in
  `scripts/gate.ts` enforces this by diffing those paths.

### 5c. Gate

- `scripts/gate.ts <branch>` passes only if all of these hold:
  - `npm run check` passes;
  - the sanity scenarios behave;
  - the suite shows no regression against the baseline;
  - the new scenario passes ≥4/5;
  - the guardrail diff is clean.

  It prints a one-screen summary.
- Passing the gate **does not deploy.** The owner approves. After a deploy,
  the next scorecard is compared with the previous 7-day median for the
  affected group and overall success, deaths and idle time. Any worse result
  is flagged in the next triage as a possible regression from `<sha>`.
- When the owner merges a gated fix, update the baseline
  (`npm run eval -- --write-baseline`) in the same merge.

---

## P6: make the model matter, then compare models

Goal: a mode where model quality changes the outcome, measured on the same
suite.

- Config `llm.mode: rails | planner` (default `rails`, with today's behavior
  unchanged). In `planner` mode:
  - **Recovery.** When a task settles `failed`/`blocked` with a reason code,
    the model gets the code, the detail, a compact span summary and the
    recovery options valid for that code. It picks one (retry with a
    variation, alternate route or target, fetch a prerequisite, give up and
    notify), validated like today's decisions (`src/llm/schemas.ts`). The
    deterministic rail stays as the fallback when the LLM is unavailable or
    returns an invalid decision.
  - **Decomposition.** Owner goals and director goals are broken into
    ordered tool steps by the model, not by `goal-criteria` rules. Each step
    is still a validated tool call. The model still never emits code,
    commands or coordinates.
- Add planner scenarios, mostly `chat:` goals and failure-recovery setups
  where the first plan fails.
- **Model matrix.** `npm run eval -- --models <list>` runs the suite once per
  model against an OpenAI-compatible endpoint, recording the model id in
  `runs`. Check `/mnt/Models` before downloading anything, and use the
  llama-server pattern from `npm run llm`. Always include `llm: off` (the
  rails) and `scripted` (an oracle) as references. Report, per model: pass
  rate per scenario, overall pass rate with repeat counts, invalid-decision
  rate, p50/p90 latency, and tokens per scenario.
- Claim rule: write "model-independent" only if the harness and agent ran
  **unchanged** across ≥3 models (beyond the off/oracle references), with
  repeat counts and noise stated. Put the comparison in
  `docs/research/model-matrix-<date>.md`.

---

## Reference

- **Local repro server.** Use the vanilla 1.21.4 jar from
  `maia:mc-server/server.jar`, with `online-mode=false`, port 25599, flat
  world, `spawn-protection=0` and RCON on 25598. Start it with
  `java -jar server.jar --nogui` and stop it over RCON. Drive bots with
  mineflayer (`auth: "offline"`, `version: "1.21.4"`) from `.mts` scripts run
  by the repo's tsx. Wrap primitive calls in `withWorldActionLease`.
- **Server truth** comes from RCON `data get entity <bot> Inventory|Pos`.
  `~/mc-server/<level>/stats/<uuid>.json` has counters after `save-all`.
- **Maia runtime:** code in `~/.local/share/blockhead-runtime`, but `WorkingDirectory` (so `data/`, `logs/`) is this NFS checkout (see
  `scripts/deploy-maia`). The service is `systemctl --user blockhead.service`,
  and the Minecraft console is `tmux -L mc send-keys -t java-server '…'
  Enter`. Maia's login shell is fish; wrap remote commands in `bash -c`.
- **Existing seams:** `SkillResult` and `SkillErrorCode`
  (`src/skills/skill-library.ts`), `ActionWatchdog` (`src/agent/watchdog.ts`),
  `BlockerExplanation` (`src/agent/blockers.ts`), the event bus
  (`src/events/`), `TaskOutcomeTracker` (`src/status/outcomes.ts`), the LLM
  debug log (`src/llm/debug-log.ts`), and the world-action lease
  (`src/agent/world-actions.ts`).

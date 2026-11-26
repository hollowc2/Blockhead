# Scenario harness (`npm run eval`)

A repeatable suite: the real agent gets one goal in a controlled world and
is judged by the **server's** state, not by what the bot reports. Each run
writes a JSON report that can be diffed against a committed baseline.

```bash
npm run eval                                  # every scenario, each `repeat` times
npm run eval -- --scenario home-from-pit      # one (repeatable / comma-separated)
npm run eval -- --tag homing --repeat 3       # a tag, fewer repeats
npm run eval -- --baseline eval/baselines/main.json   # exit 1 on regression
npm run eval -- --write-baseline              # also write eval/baselines/main.json
npm run eval -- --keep-artifacts              # keep every attempt's agent log + DB
npm run eval -- --agent-root ../parent        # judge another checkout's agent (see below)
```

Exit codes: `0` ok, `1` regression against `--baseline`, `2` suite invalid (a
self-check misbehaved), `3` harness error. Reports land in `eval/reports/`
(gitignored); failed attempts keep their run directory (agent log `agent.out`,
agent DB `agent.db` with its `trace_spans`) under `$TMPDIR/blockhead-eval/`,
and the report's `artifacts` field points at it.

Requirements: Java 21 and the vanilla 1.21.4 jar Maia runs, cached at
`eval/.cache/server-1.21.4.jar` (`scp maia:mc-server/server.jar
eval/.cache/server-1.21.4.jar`). Ports 25599 (game) and 25598 (RCON) must be
free; the harness checks and refuses otherwise. `EVAL_PORT=<n>` moves the
game port to `n` and RCON to `n-1`, so two suites can run at once. Nothing touches Maia, the
live world, or a checkout's `data/` and `logs/`.

## What one attempt does

1. Claims a fresh slot of a deep superflat world (1,000 blocks from every
   other attempt, 9x9 chunks force-loaded). The world's surface is
   `y = -30`; scenario coordinates are relative to the slot origin, the air
   cell on the grass at `(0, 0, 0)`.
2. Sets time, difficulty and gamerules, then runs the setup commands
   through `execute positioned <origin> run ...` (so `~` is the origin) and
   fills any `containers`. With `setup.project`, first seeds the DB and
   places that project's completed operations, then applies the commands
   (so doorway perturbations persist).
3. Clones every region a `blocks_unchanged` predicate protects to 150
   blocks above, for the final comparison.
4. **Stages the bot's player**: a throwaway client logs in as CobbleBob, is
   teleported to the spawn, given the inventory, healed and fed, and quits,
   so the server saves that player. Teleporting the real agent after it
   logs in would race the goal task, which starts on spawn.
5. **Seeds a fresh agent DB** with the agent's own code
   (`eval/minecraft/seed-agent-db.ts`): config validation,
   `AgentState.boot()` (world, home, protected region), bootstrap marked
   complete, and the goal as a QUEUED task the scheduler rehydrates.
6. **Starts the real agent**: `src/index.ts` (what `npm start` runs) in its
   own process, cwd = the attempt's run directory, with an eval config built
   from `config/minecraft.yaml`. Only these differ from production: server,
   home, DB path, every listener off (dashboard, viewer, status, TUI),
   stockpile targets zero (the goal is the only work), and the LLM.
7. Waits until the goal task settles (`completed`, `failed`, `cancelled` or
   `blocked`) or a budget runs out (wall clock, deaths), **freezes the
   agent process** (SIGSTOP) so idle work it would start next cannot move
   the bot or the world, judges every predicate over RCON while the bot is
   still online (a frozen client stays connected for the server's 30 s
   keep-alive), stops the agent
   (SIGTERM, its own graceful shutdown), and reads the reason codes from
   its trace.

An attempt **passes** when every `success` and `invariants` predicate holds
and deaths stayed within budget. The goal task's own status and reason are
recorded (`agentStatus`, `finalReason`). Status affects pass/fail only when
the scenario explicitly includes `task_completed: {}`; legacy scenarios
retain their original behavior.

## Writing a scenario

One YAML file per scenario in `eval/scenarios/`, named after its `id`.
Unknown keys are errors.

```yaml
id: home-across-river
origin: "production cluster legacy:could not return home: failed (~1,559)"  # required: where it came from
description: what is being tested and why
tags: [homing, water]
llm: off                  # off | live (EVAL_LLM_URL, default 127.0.0.1:8080) | scripted:<fixture>
llm_mode: rails           # rails (production) | planner (the model plans owner chat and recovers failed steps)
budgets: { wall_seconds: 300, deaths: 0 }
repeat: 5
setup:
  time: 6000              # default; difficulty defaults to peaceful
  gamerules: {}           # per scenario, on top of the suite's (no daylight/weather cycle, no mob spawns, randomTickSpeed 0)
  commands:
    - fill ~-48 ~-3 ~-3 ~48 ~-1 ~3 minecraft:water
  containers:             # optional: fill a container placed by `commands`
    - { at: { x: 1, y: 0, z: 1 }, items: [{ item: iron_ingot, count: 8 }] }
  home: { x: 0, y: 0, z: -30, protected_size: 100 }
  bot:
    spawn: { x: 0, y: 0, z: 30 }
    inventory: [{ item: bread, count: 16 }]
    equipment: { chest: iron_chestplate }
goal:
  task: { type: go_home, params: {}, source: system }   # or: chat: "come home" (sent by the owner)
success:
  - player_within: { x: 0, y: 0, z: -30, radius: 3, horizontal: true }
invariants:
  - deaths_at_most: 0
```

Goal `params` are passed to the task as written, except a top-level numeric
`x`, `y` or `z` (e.g. `travel_to`'s destination), which is relative to the
origin like every other coordinate and moved to the slot.

Goal `source`: `system` (default) is never pruned by the background planner
and is still held by the anti-loop watchdog; `user` is an owner command (it
bypasses the watchdog and lifts some protected-home defaults, e.g. for
`develop_land` without a planned plot).

### Resuming a village build at a phase

An optional `setup.project` freezes a production village design using the
agent under test's `villageDesign` and `BuildProjectManager`. It starts at
the first chunk of `resume_phase`, with every earlier chunk completed and
fully verified. The target and later operations remain unverified. For example:

```yaml
setup:
  project:
    structure: village:storage_shed
    origin: { x: 10, y: 0, z: 8 }   # relative to this attempt's slot
    resume_phase: doors_windows
    source: goal                  # goal (default) | user
  commands:
    - setblock ~13 ~ ~8 air        # remove the shell's lower doorway cell
    - setblock ~13 ~1 ~8 air       # remove its upper doorway cell
  home: { x: 0, y: 0, z: -20 }
  bot:
    spawn: { x: 8, y: 0, z: 6 }
    inventory: [{ item: oak_door, count: 3 }, { item: bread, count: 16 }]
goal:
  task: { type: build_project_slice }
```

Supported structures are `village:cottage`, `village:storage_shed`,
`village:barn`, `village:windmill` and `village:watchtower`. `resume_phase`
names a canonical compiler phase (`structural_shell`, `roof`,
`doors_windows`, etc.); it must exist in the selected design or seeding
fails. It always selects the first chunk of that phase.

Project setup requires a `build_project_slice` task goal. The manager's
generated child task is the goal being watched; its project/phase IDs,
blueprint hash, range and resume cursor are linked automatically. Its
source comes from `setup.project.source`, and its priority, objective and
parameters come from the production manager, replacing `goal.task` values.
The seeder returns all frozen operations with absolute positions in
`seed-out.json`; only the completed prefix is placed, in blueprint order.

For project scenarios the setup order is: seed the DB, place the completed
prefix with `setblock`, run `setup.commands` once, fill containers, take
`blocks_unchanged` snapshots, then stage and start the bot. Thus commands
can remove completed cells or install a door to reproduce interrupted work.
Snapshots include those edits. Without `setup.project`, setup order and
the seed input/output stay as before. Project-only imports are lazy so
legacy scenarios can still use `--agent-root` with pre-project agents.
The watched task is one slice; completion of that slice alone does not
assert that the project's final verification has finished.

Predicates (all coordinates relative to the origin):

| predicate | holds when |
| --- | --- |
| `player_within: {x,y,z, radius, horizontal?}` | the bot is within `radius` of the cell's centre |
| `inventory_has: {item, min}` / `inventory_lacks: {item}` | counted with `clear <bot> <item> 0` |
| `block_is: {x,y,z, block}` | `execute if block` |
| `blocks_count: {from, to, block, min?, max?}` | cell-by-cell count, at most 8,192 cells |
| `blocks_unchanged: {from, to}` | the region matches its setup snapshot |
| `deaths_at_most: n` | the `deathCount` scoreboard |
| `sheltered: {}` | no air or liquid beside the feet and head, or above the head |
| `task_completed: {}` | the persisted watched goal task has status `completed`; requires accompanying server-truth success predicates |
| `final_reason_in: [prefix, ...]` | the agent's final reason code starts with one; only allowed as an `any_of` alternative to a server-judged predicate |
| `any_of: [p, p, ...]` | any alternative holds |

`task_completed` is an optional additional check of the persisted goal task,
useful when the requested blocks may already exist even though the task is
blocked. It does not assert final verification of an entire project; the
watched goal may be one slice. It cannot be the only success condition,
including through `any_of`. Existing scenarios do not opt into this check.

`final_reason_in` also consults the agent's record: some scenarios'
acceptable outcome is "fails, and says why" (e.g. `home-entrance-blocked`).
A success list made only of it is rejected.

`origin` says where a scenario came from: a production cluster, a
regression or a fix commit, or, for a capability test that no failure
produced (the P6 planner scenarios), `benchmark`.

## Chat goals, planner mode and the model matrix

A `chat:` goal is said by an owner client once the agent is in. The attempt
ends when what the line started is over (`eval/minecraft/settle.ts`): a plan
the planner started has finished (`plan:<outcome>` span), or a goal the
rails started (`start_goal`) has settled, or else the latest owner task has
been terminal and unchanged for 3 s. With a model attached the agent runs as
in production, director included; the attempt's `llm` usage counts only the
decisions about the instruction (plan, recovery, owner, goal), never the
director's.

`llm_mode: planner` sets the agent's `llm.mode`: the model turns the line into
ordered steps and picks a recovery when one fails (`src/agent/planner.ts`).
Planner scenarios are tagged `planner` and default to a scripted oracle.

Fixtures (`eval/fixtures/<name>.json`) are either `{responses: [...]}`, served
in order to every call, or routed by the system prompt:
`{routes: [{when: "<text in the system prompt>", responses: [...]}], fallback: "..."}`.
Each route keeps its own position (the last reply repeats); unmatched calls,
e.g. the director's, get `fallback`.

`npm run matrix -- --models <a.gguf,b.gguf@20,...>` runs the planner-tagged
scenarios once per model, each model in its own llama-server on
`127.0.0.1:8090` (one at a time; `@n` sets GPU layers), plus two references:
no model at all, and the scenarios' own scripted oracles. The first model also
runs in rails mode. It writes `eval/reports/matrix-<stamp>.{json,md}` and
applies the claim rule: "model-independent" needs at least three real models
on one committed, valid run.

## Every fix becomes a scenario

A `fix:` commit to the bot's behavior names the scenario that reproduces
its bug in a `Scenario: eval/scenarios/<id>.yaml` trailer, or says why it
cannot in `Eval-Exempt: <reason>` (see [CONTRIBUTING.md](../CONTRIBUTING.md);
`npm run check` warns about missing trailers). A scenario earns its place
only if it **discriminates**: it fails on the fix's parent and passes with
the fix. `--agent-root <dir>` runs the agent from another checkout (a
worktree of the parent commit with `node_modules` linked) while this
checkout's harness builds the world and judges it:

```bash
npm run eval -- --scenario <id> --repeat 3 --agent-root ../parent
```

That works back to agents older than the trace work: the eval config is
also written where they read it (`config/minecraft.yaml` in the run
directory), the DB is seeded by a copy of the seeding script that imports
*that* checkout's `src/` (`.agent-db-seed.ts` at its root), and a missing
`reason_code` column reads as no reason. The report's `gitSha` is the agent
under test and `harnessGitSha` the harness; `--write-baseline` is refused.

Scenarios tagged `backfill` were written after the fact for older fixes and
kept because they discriminate; each `origin` names its fix.

## Self-checks

Scenarios whose id starts with `_` check the harness itself and run first.
`_sanity-pass` (the bot is already home) must pass every attempt.
`_sanity-fail` (the bot is sealed in bedrock) must fail every attempt, cleanly
and with a `path.*` reason. If either misbehaves the report is marked
`valid: false`, the run exits 2, and no diff will compare it.

## The regression rule

Single attempts are noisy (pathfinding, server timing), so pass **rates** are
compared, in `classifyChange` (`eval/harness/regression.ts`), the only place
the rule lives:

- any drop from a perfect record (5/5 to 4/5) is a **regression**;
- otherwise a drop of at least 40 points (2 of 5) is a **regression**;
- reaching a perfect record, or a rise of 40 points, is an **improvement**;
- anything smaller is noise.

Self-checks are not compared; an invalid suite on either side fails the diff.

## Layout

| path | role |
| --- | --- |
| `eval/harness/` | generic core: spec schema, domain interface, runner, report, regression rule (imports no domain) |
| `eval/minecraft/` | the Minecraft domain: server lifecycle, RCON, staging, DB seeding, agent launcher, predicates |
| `eval/scenarios/` | one YAML per scenario |
| `eval/fixtures/` | scripted model responses for `llm: scripted:<name>` (planner oracles) |
| `eval/matrix.ts` | the model matrix: one model server at a time, references, comparison and claim rule |
| `eval/baselines/main.json` | the committed baseline for `--baseline` |

## Known limits

- One server per suite run, slots 1,000 blocks apart, instead of a fresh
  world per attempt: a new world costs about 8 s, a slot costs nothing, and
  nothing carries over between slots except the bot's player file, which
  staging resets. Chunks outside a slot are never loaded by a scenario.
- Vanilla RCON handles one command per server tick or so; `blocks_count` over
  thousands of cells takes seconds.
- The agent's own idle work (it is a full agent) may start after the goal
  settles; the harness stops the agent as soon as the goal is terminal.

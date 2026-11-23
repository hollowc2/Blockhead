# Agent fix loop: one triage group, from reproduction to a gated proposal

A reusable prompt (research sandbox P5b; see
[`10-agent-research-sandbox.md`](10-agent-research-sandbox.md)). A coding
agent gets **one triage group** and returns a local branch. The branch holds
a scenario that reproduces the failure, a root-cause fix, and before/after
numbers. Invoke it with the group named, e.g.:

> Follow `docs/implementation-prompts/agent-fix-loop.md` for triage group
> `build_base · legacy:base partially built: <n> wall, <n> roof, door ok still to go.`
> from `triage-2026-11-23.md`.

Copy the group id exactly as the report's section heading spells it,
including any `legacy:` prefix.

You stop at a proposal. You don't run the gate: whoever reviews your branch
runs `npm run gate -- <branch>` independently, and then the owner decides
whether to merge. Deploying is the owner's call too.

## Hard rules

- **Never touch production state.** In the source checkout,
  `/mnt/Repos/Games/Blockhead/data/` and `logs/` are the live bot's DB and
  logs: Maia's `blockhead.service` runs with that working directory. Don't
  open the DB from zeus (WAL over NFS gives false corruption errors), don't
  write anything there, and don't point an agent or eval run at it. Don't
  run commands on the live Minecraft server, deploy, restart services, or
  push.
- **Work in your own worktree**, never in the source checkout (other agents
  and the owner use it):

  ```bash
  cd /mnt/Repos/Games/Blockhead
  git worktree add -b agent/fix-<slug> .claude/worktrees/fix-<slug> main
  cd .claude/worktrees/fix-<slug>
  ln -s /mnt/Repos/Games/Blockhead/node_modules node_modules
  mkdir -p eval/.cache && ln -s /mnt/Repos/Games/Blockhead/eval/.cache/server-1.21.4.jar eval/.cache/
  echo node_modules >> "$(git rev-parse --git-dir)/info/exclude"
  ```

  `<slug>` is short and lower-case, e.g. `roof-under-head`.
- **Don't move the goalposts.** You may *add* scenarios
  (`eval/scenarios/<id>.yaml`), fixtures (`eval/fixtures/`) and your
  proposal (`eval/proposals/`). You may not edit or delete any of these:
  - existing scenarios or fixtures;
  - anything else under `eval/`: harness, predicates, budgets, regression
    rule, runner, `eval/run.ts`, `eval/baselines/`;
  - `scripts/gate.ts`;
  - the `typecheck`/`test`/`check`/`eval`/`gate` scripts in `package.json`;
  - an existing test (editing one is allowed, but the gate lists it for
    the reviewer).

  The gate checks the diff and fails on any of these before it runs
  anything. If you believe a scenario or predicate is genuinely wrong, stop
  and say why in your report; the owner changes those.
- **Pick an eval port nobody uses.** The default is game 25599 / RCON 25598.
  Another suite may be running, so pick your own:
  `export EVAL_PORT=27599` (RCON gets 27598). Check it is free first
  (`ss -ltn | grep 2759`).
- Run eval as `npx tsx eval/run.ts …`. A command guard blocks the literal
  `npm run eval`. Flags are in [`eval/README.md`](../../eval/README.md).

## 1. Understand the group

The triage report is written daily at 00:30 on Maia into the live
checkout. Read it there, read-only:

```bash
ssh maia 'bash -c "command ls -t /mnt/Repos/Games/Blockhead/data/triage/"'
ssh maia 'cat /mnt/Repos/Games/Blockhead/data/triage/triage-<date>.md'
```

Maia's login shell is fish and `ls` is aliased there: wrap anything with
`$`, loops or pipes in `bash -c`, or send a script with `ssh maia 'bash -s' <<'EOF'`.

Each group has a section `## <n>. \`<group id>\``. It gives the failure
count, time lost, stuck span, trend, one example message, up to three span
trees (`kind:name status reason {detail}`), log context around example
tasks, and whether a scenario covers it (**Scenario gap** if not). The
group key is the reason code (e.g. `path.entrance_blocked`) or, for history
before tracing, `legacy:<normalized last_error>`.

You need more than the report gives? Production evidence is on Maia, read-only:
- **The DB:** a snapshot only:
  `ssh maia 'cd /mnt/Repos/Games/Blockhead && sqlite3 -readonly data/blockhead.db ".backup /tmp/fix-<slug>.db"'`.
  Query `/tmp/fix-<slug>.db` there, then delete it.
- **Logs:** `logs/blockhead.log*`.
- **The server's view:** `~/mc-server/logs/latest.log`.

Write down, in a few sentences, what the bot is trying to do, what the world
looks like when it fails, and your hypothesis for the cause. Check the
hypothesis against the code (`src/skills/`, `src/minecraft/`, `src/agent/`)
and `docs/known-issues.md` before going further.

## 2. Reproduce it as a scenario (must fail on main)

Write `eval/scenarios/<id>.yaml` following [`eval/README.md`](../../eval/README.md).

- **`origin` must contain the group key verbatim** (e.g.
  `"production cluster legacy:base partially built: <n> wall, <n> roof, door ok still to go."`),
  plus the count. That is how triage recognizes the gap as covered, and a
  harness test (`eval/harness/harness.test.ts`) requires every
  non-self-check `origin` to say `production`, `regression` or `fix`.
  - Tag it with the task type and a topic, e.g. `[build_base, building]`.
- **Rebuild the failing situation in the world**, not a caricature of it.
  When the failure depends on an actual production structure, copy it block
  for block. Read a *copy* of the live world's region file (scp
  `maia:mc-server/<level-name>/region/r.<x>.<z>.mca` into your scratch dir;
  autosave flushes it every few minutes, and never run console commands on
  the live server), decode the area around the failure and emit `setblock`
  commands. `eval/scenarios/base-roof-over-head.yaml` (on its branch until
  merged) is an example made this way.
  Use `setup.commands` for the terrain or structure (`fill`, `setblock`,
  relative to the slot origin), `setup.bot` for position, inventory and
  equipment, `setup.containers` for chest contents, and `setup.home` for
  the home the bot believes in. Run the real task type the group fails in
  (`goal.task.type`), with `source: system`, unless the failure is about
  owner commands (`user`).
- **Judge by server truth.** Use `block_is`, `blocks_count`,
  `player_within`, `inventory_has`, `sheltered` or `blocks_unchanged`.
  `final_reason_in` may only be an `any_of` alternative, for failures whose
  honest outcome is "fails, and says why".
- **Keep it fast.** `wall_seconds` should be a few times the time a working
  bot needs. Use `repeat: 5`.

Prove it is red **before** touching bot code:

```bash
npx tsx eval/run.ts --scenario <id> --keep-artifacts
```

It must fail on main: at most 2 of 5, and normally 0 of 5. The failure must
be the same one: compare the final reason, the trace reasons, and the
attempt's `agent.out`/`agent.db` under `/tmp/blockhead-eval/<suite id>/`
(the report's `artifacts` field names it). Other agents' runs live in
`/tmp/blockhead-eval/` too; only touch your own suite directory.

- **It passes on main?** Your reproduction is wrong. Revise it until it fails
  for the production reason.
- **You can't reproduce it?** Stop. Report what you tried and why it doesn't
  reproduce.

Don't patch a guess.

## 3. Root cause, fix, unit tests

- Fix the cause, not the symptom. Prefer a fix in the shared primitive or
  planner over a special case in one skill. Match the surrounding style:
  dense doc comments that say *why*, `logger` from `src/logger.ts`, and
  existing helpers.
- **Behavior first, observation intact.** Keep the trace: every new
  `failed`/`blocked` return carries a `reason` from `src/trace/reasons.ts`
  (a test enforces this). Don't change watchdog fingerprints unless that is
  the bug.
- Add a focused unit test next to the code you changed: the smallest
  input that showed the bug.
- `npm run check` must be green.

## 4. Measure

Run the new scenario first (`npx tsx eval/run.ts --scenario <id>`). It
should now pass at least 4 of 5. Then run the full suite against the
committed baseline:

```bash
npx tsx eval/run.ts --baseline eval/baselines/main.json
```

It takes about 20+ minutes. The exit code means:
- 0: no regression;
- 1: regression;
- 2: the suite is invalid (a self-check misbehaved; fix your environment, not
  the self-check);
- 3: harness error.

On a regression, find out why and fix it; never "re-run until green". A
scenario at 4/5 that was 5/5 counts as a regression on purpose.

## 5. Propose

Commit on `agent/fix-<slug>`: the scenario, the fix and the tests, in one or
a few commits. The fix commit carries a trailer naming the scenario:

```
fix(build): <what the bot now does right>

<cause, in two or three sentences; how the scenario reproduces it>

Scenario: eval/scenarios/<id>.yaml
Co-Authored-By: <you>
```

Write `eval/proposals/agent-fix-<slug>.md`. That is the branch name with
`/` turned into `-`; the gate looks for it there. It holds:

- **Group:** the triage group id, its count, time lost and stuck span, and the
  triage date.
- **Cause:** what was wrong, with file:line references.
- **Fix:** what changed and why this level (primitive or skill).
- **Before / after:** the new scenario on main versus on the branch
  (`0/5 → 5/5`), plus the full-suite diff (regressions, improvements,
  unchanged). Copy the `formatDiff` output.
- **Risk:** what else the change could affect in production, and what to
  watch in the next scorecard or triage after a deploy.
- **Not done:** anything left open.

Don't run the gate; the reviewer does (see the top of this file).

Report back with the branch name, the red/green numbers, the suite diff and
the proposal path.
Don't merge, push, deploy or update `eval/baselines/main.json`. When the
owner merges, they rewrite the baseline in the same merge
(`npx tsx eval/run.ts --write-baseline`).

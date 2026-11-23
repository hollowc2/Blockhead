# Proposal: agent/fix-director-noop-picks

- **Group:** not a triage group yet: it was seen live on Maia right after the
  `9c87acd` deploy (2026-11-23, journal 14:09–14:34). Before the roof fix the
  director picked `build_base` while the build was on its restore cooldown.
  After the fix it picked wood or fuel restores while those stockpiles were
  full ("directed maintenance for a full stockpile; skipping"). Either way it
  made one model call every 6–7 s, each ~5–6 s of GPU with ~1.47k prompt
  tokens, and none produced a task. Kept up all day, that is on the order of
  10k wasted calls a day.

## Cause

`src/agent/background.ts`, in this order:

1. The director's pick is vetoed in `applyDirectedDecision`: a full
   stockpile, or `build` on cooldown. It returns `false`.
2. `runOnce` runs `deterministicFallback`. With nothing short, it enqueues the
   `upgrade_equipment` check, which completes in ~50 ms.
3. The `task.completed` listener calls `scheduleKick()`. The kick runs
   `tick(true)`, a decision-eligible pass, which skips the
   `llm_decision_interval_seconds` gate (60 s in production).
4. The model is asked again on the same inputs and gives the same no-op
   answer. The loop repeats every ~1 s kick plus ~5 s model call.

The digest already listed the unavailable work. The 9B model chose it anyway.

## Fix

All in `src/agent/background.ts`. The deterministic fallback and crisis paths
are unchanged.

- **Settle kicks.** A settled task with `source: "background"` (the manager's
  own fallback, re-arm, night-return or crisis work) still schedules a
  re-check pass, but that pass no longer skips the decision interval
  (`settleIsNews`). Owner, goal and director tasks settling still re-decide at
  once, as before.
- **Unchanged inputs.** After a director pick that did nothing (a `wait`, or a
  vetoed choice), the model is not asked again while its inputs are
  unchanged, for up to 10 minutes (`UNCHANGED_REASK_MS`). The inputs are:
  - which restores can act;
  - whether the base needs work;
  - the time phase and the active goal;
  - the cooldown and failure keys;
  - the watchdog blocks.

  Counts and countdowns are left out on purpose (`directorFingerprint`).
  After a pick that did work, the 60 s cadence is unchanged.
- **Digest line.** The situation digest gains "Stockpile restores that can
  act now: …", so the model is told which kinds a restore would not skip.

Why this level: the waste comes from the loop's cadence, not from any skill.
It sits in the one place every director call goes through.

## Before / after

The cost is model calls, which no scenario can judge:

- Predicates are server truth.
- The harness's `llm` usage counts instruction decisions, never the
  director's.
- Eval attempts end when their goal settles, before the idle director loop
  would show.

So the fix commit carries `Eval-Exempt:`. The gate needs
`--allow-no-scenario`.

Unit tests (`src/agent/background.test.ts`, added; red on main, green here):

| test | main | branch |
| --- | --- | --- |
| a vetoed pick, then ten no-op fallback settles 6 s apart | 11 model calls | 1 |
| an idle pick, then five intervals with unchanged inputs | 6 calls | 1 (then 1 more when the base needs work) |
| a `wait` with nothing changed | asked every 60 s | re-asked after 10 min |
| the digest names the actionable restore kinds | – | yes |

`npm run check`: 1442/1442.

Full suite against `eval/baselines/main.json` (`EVAL_PORT=27599`, repeat 5,
1982 s; report `eval/reports/20261123T224912-9dd92f8b.json`): exit 0,
`unchanged: 17`. No regressions and no improvements. The only failures are
the expected ones, the same as in the baseline:

- `door-closed-behind` 0/5;
- `night-shelter-bad-ground` 0/5;
- `_sanity-fail` 0/5, which fails by design.

## Risk

- **Slower director after the bot's own work.** Crisis restores, re-arms
  and night returns are `background` tasks. When one finishes, the director
  is now asked at the next periodic pass after the 60 s interval, not 1 s
  later. Deterministic work (crises, the build, land development, sleep) is
  not gated by this and still runs at once.
- **Inputs the fingerprint misses.** Something the director would act on
  but the fingerprint leaves out, such as inventory or position, now waits up
  to 10 minutes after an idle pick before the model sees it.
- **What to watch** in the next scorecard after deploy:
  - The `llm` share and decision counts should drop sharply. The
    `decide:background_director` spans should run at about one per 10 min
    while idle, instead of one per 6 s.
  - Task success and idle share should not get worse.

## Not done

- The director's tool menu is still the fixed schema. Removing vetoed tools
  from the schema per call would need decider/prompt changes. The digest
  line plus the cadence fix make that unnecessary for the cost.
- No director-call metric in the eval harness. Adding one is the owner's
  call, since the harness is protected.

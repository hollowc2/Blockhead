# Investigation: CobbleBob sits idle with nothing to do

A one-off prompt for a coding agent (written 2026-11-25). It follows the
research-sandbox loop in
[`10-agent-research-sandbox.md`](10-agent-research-sandbox.md), but it starts
from an **absence of work**, not a triage group. Nothing is failing; the bot
just stopped doing anything.

You stop at a **diagnosis plus a proposal**. You may also ship observability
and, if the cause turns out to be a clear bug, a gated fix branch. Product
decisions (new kinds of work, wider rings) are the owner's: lay out options,
don't build them.

## Hard rules

Everything under **Hard rules** in
[`agent-fix-loop.md`](agent-fix-loop.md) applies. In short:

- `data/` and `logs/` in `/mnt/Repos/Games/Blockhead` are **live production
  state** (Maia's `blockhead.service` runs with that working directory).
  Read-only. Never open `data/blockhead.db` from zeus. Snapshot it on Maia
  (`sqlite3 -readonly data/blockhead.db ".backup /tmp/idle-inv.db"`), query
  the copy there, and delete it afterwards.
- No console commands on the live Minecraft server. No deploys or restarts,
  and don't push.
- Work in your own worktree (`agent/idle-<slug>`) set up as that file shows.
- Don't edit existing scenarios, fixtures, baselines, the harness or
  `scripts/gate.ts`. You may add new scenarios and proposals.
- **Never run `npm run gate`.** The reviewer runs it. Run eval as
  `npx tsx eval/run.ts …` on your own `EVAL_PORT` (check it's free first:
  `ss -ltn | grep <port>`).
- Maia's login shell is fish. Send scripts with `ssh maia 'bash -s' <<'EOF' … EOF`.
  Logs are JSON lines in the user journal:
  `journalctl --user -u blockhead.service -o cat`.

## What we already know

The daily scorecard on 2026-11-25 covered the UTC day 2026-11-24, which is
16:00 PST 11-23 to 16:00 PST 11-24. Its numbers:

- **Idle:** 99.1% of 24 h. The bot was busy for 0.2 h.
- **Tasks:** 1,275 settled. 1,260 of them were no-op `upgrade_equipment`
  checks. Excluding those, 15 real tasks ran.
- **Deaths:** 0.

Most of that window ran an older build. The current build, **a9bcb97**,
started at **2026-11-24 17:27:30 PST** (runId `eccb40fa-…`). From then until
11-25 ~11:00 PST, the journal shows the following:

| count | message |
| --- | --- |
| 99 | `director standing by` (about every 10 min, the model's `wait`) |
| 18 | `trace retention pass` |
| 11 | `trip: path update` |
| 1 | `stockpile check` → `stockpiles healthy; checking for tool upgrades` |
| 1 | `free time; developing the land` → `develop: levelling a field` → `farm: sowing` → `develop: field done` |
| 1 | `directed maintenance for a full stockpile; skipping` |

So after one field, nothing for ~17 hours. Stockpiles are at target and the
base structure reports complete. Each tick, `developWhenIdle`
(`src/agent/background.ts`, around line 646) runs before the director. It
evidently returns false every time, and it **logs nothing when it does**. That
missing log is the first gap.

Background from the old build, for context. Building plots `16,8`, `-24,-8`
and `-16,0` were deferred over and over (`protected torch at 39,68,-35`,
`protected cobblestone at -4,65,-48`, `protected cobblestone at 3,67,-43`).
Level-field plots `0,24` and `24,-24` failed twice each. a9bcb97 (commit
e08f9c0) made `nextDevelopment` drop building sites with a protected block in
the footprint, so those sites are no longer offered at all.

Home is `{x:22, y:63, z:-40}` (overworld).

### Where the decision is made

- `src/agent/background.ts`:
  - `runOnce`;
  - `developWhenIdle`, which gates on deficits, night, thunder, queue and
    `kindBlocked("build" | "develop" | "develop:<plot>")`, then calls
    `develop.hasWork()` and `develop.nextWork(accepts)`;
  - `directorFingerprint` / `UNCHANGED_REASK_MS`.
- `src/skills/develop-land.ts`:
  - `hasWork()`: memoized for `WORK_MEMO_MS`;
  - `nextWork()`, `deferredPlots()`: persisted in the shared failures table
    under the develop prefix, with `retryAt`, `attempts` and a fingerprint;
  - `levelSkip`, `maintenanceBudget`;
  - `nextDevelopment()` (line ~261). Its order is tidy → level_field →
    plant_trees → home field → tree farm → building (when due) → any open
    field;
  - `developmentPlots()`, `surveyPlot`, `MIN_GROUND_COLUMNS`,
    `FIELD_MAX_STEP`, `SITE_*`, `FIELDS_PER_BUILDING`,
    `TREE_FARM_WANTED_BELOW`.
- The anti-loop watchdog blocks: `src/agent/watchdog.ts`,
  `scheduler.blockedActions()`.

## Questions to answer

1. **Is develop_land out of work, or is it locked out?** For every plot in
   `developmentPlots()`, determine the plot's state *now* and why
   `nextDevelopment` skips it. Possible states:
   - developed field;
   - built building;
   - tree farm;
   - deferred (reason, attempts, `retryAt`);
   - in `levelSkip`;
   - fails `MIN_GROUND_COLUMNS` (water, holes);
   - too steep (`FIELD_MAX_STEP`, `SITE_MAX_STEP`);
   - touches a reserved cell;
   - site rejected by protected blocks;
   - rejected by the `accepts` predicate (cooldown or watchdog block).

   Produce this as a table. Get the world state from a **copy** of the live
   region files: scp `maia:mc-server/<level-name>/region/r.*.mca` covering
   home ± the outer ring into your scratch dir, and decode them offline.
   Better still, run the real `nextDevelopment` / `surveyPlot` over a lookup
   backed by the decoded blocks. Get deferral and failure records from the
   DB snapshot.
2. **Are any exclusions wrong?** Look for these in particular:
   - a deferral that never expires or never clears (fingerprint logic in
     `deferredPlots`);
   - a `levelSkip` entry that lives for the whole process lifetime;
   - a watchdog block on a plot that is no longer the same plot;
   - `buildBusy` stuck true;
   - an exclusion that is permanent where the condition is fixable (e.g. a
     torch the bot itself placed now blocks a site forever);
   - the memoized `hasWork()` disagreeing with `nextWork(accepts)`.
3. **Why did `upgrade_equipment` stop?** It used to run ~1,260×/day as a
   no-op and now ran once in 17 h. Is that the intended effect of the
   11-23/11-24 fixes (`settleIsNews`, director fingerprint), or did a gate
   stop it entirely? Is any other periodic deterministic check (stockpile
   re-check, night return, rearm, home-chest repair) also silent when it
   shouldn't be?
4. **Is the director starved of options?** Look at the situation text it
   gets (`buildSituation`) and its tool list. When stockpiles are full and
   the base is complete, can it choose anything except `wait`? Quote one
   real situation string from the journal or debug log.

## Deliverables

On branch `agent/idle-<slug>`:

1. **`docs/research/idle-2026-11-25.md`**, containing:
   - the per-plot table;
   - answers to questions 1–4, with `file:line` references and journal
     evidence (timestamps, runId);
   - a one-paragraph verdict: *exhausted*, *locked out (bug)*, or a mix,
     with the numbers.
2. **Observability, always.** When `developWhenIdle` declines, it should say
   why: which gate stopped it, or, when `nextDevelopment` returns null, a
   summary of plot exclusions by reason (counts plus the plot ids).
   - Log it at info level, rate-limited, and only when the reason changes.
     It must not add a line every 30 s tick.
   - If a trace span or reason code fits (`src/trace/reasons.ts`), use it,
     so the scorecard and triage can count "idle: no work" vs "idle: locked
     out".
   - Add unit tests next to the change. `npm run check` must be green.
3. **If question 2 finds a real bug:** follow
   [`agent-fix-loop.md`](agent-fix-loop.md) §2–§5. Write a scenario that is
   red on main (origin: `"production idle 2026-11-24/25: develop_land
   declined for 17 h after a9bcb97"`), make the root-cause fix, run the
   full suite against `eval/baselines/main.json`, and write
   `eval/proposals/agent-idle-<slug>.md`. Commit trailers as that file says.
4. **If the land is genuinely exhausted:** don't build new behaviour.
   Under "Options" in the research doc, list 2–4 candidate next sources of
   useful work. Draw them from what the code already half-supports, for
   example:
   - more development rings;
   - repairing or levelling the plots that are now excluded;
   - letting the bot move a torch it placed itself;
   - a director tool beyond `wait` when idle;
   - storage or farming upkeep.

   For each, give a rough size and the eval scenario that would measure it.
   The owner picks.

## Report back

End with a short summary for the owner covering:
- the verdict;
- the per-plot exclusion counts;
- the branch name and which deliverables it holds;
- `npm run check` and eval results, including any suite runs, with exit
  codes;
- anything you were unsure about or couldn't verify against server truth.

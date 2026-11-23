import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { computeScorecard, intersect, previousUtcDay, unionIntervals } from "./core.js";
import { legacyCluster } from "./legacy.js";
import { deathSection, deathSummary, parseDeathLines } from "./minecraft.js";
import { renderScorecard } from "./render.js";
import { snapshotDatabase } from "./snapshot.js";

const WINDOW = { since: "2026-11-20T00:00:00.000Z", until: "2026-11-21T00:00:00.000Z" };
const at = (hhmmss: string, day = "2026-11-20"): string => `${day}T${hhmmss}.000Z`;

interface Row {
  type: string; source?: string; status: string; start: string; end: string | null;
  error?: string | null; reason?: string | null; workKey?: string | null; params?: string;
}

let nextId = 0;
function insertTasks(sql: Database.Database, rows: readonly Row[], withReason: boolean): void {
  const columns = withReason ? ", reason_code" : "";
  const values = withReason ? ", ?" : "";
  const stmt = sql.prepare(`INSERT INTO tasks (id, type, priority, source, objective, parameters_json, status, last_error,
    created_at, started_at, completed_at, work_key${columns}) VALUES (?, ?, 40, ?, 'x', ?, ?, ?, ?, ?, ?, ?${values})`);
  for (const r of rows) {
    const args: unknown[] = [`t${nextId++}`, r.type, r.source ?? "background", r.params ?? "{}", r.status, r.error ?? null, r.start, r.start, r.end, r.workKey ?? null];
    if (withReason) args.push(r.reason ?? null);
    stmt.run(...args);
  }
}

/** A database from before migration v21: no trace tables, no reason column. */
function legacyDb(): Database.Database {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, type TEXT NOT NULL, priority INTEGER NOT NULL, source TEXT NOT NULL,
    objective TEXT NOT NULL, parameters_json TEXT NOT NULL, status TEXT NOT NULL, resume_state_json TEXT, parent_task_id TEXT,
    interrupted_task_id TEXT, last_error TEXT, created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, work_key TEXT)`);
  return sql;
}

function currentDb(): AppDatabase {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  return db;
}

test("legacy clustering strips coordinates, counts, ids and durations", () => {
  assert.equal(legacyCluster("could not clear or plant the field at 48,-24"), "could not clear or plant the field at <xz>");
  assert.equal(legacyCluster("could not fully level the field at 0,24: protected cobblestone at 20,64,-16"),
    "could not fully level the field at <xz>: protected cobblestone at <xyz>");
  assert.equal(legacyCluster("only 0/10 iron ores found nearby"), "only <n>/<n> iron ores found nearby");
  assert.equal(legacyCluster("Event windowOpen did not fire within timeout of 20000ms"), "Event windowOpen did not fire within timeout of <n>ms");
  assert.equal(legacyCluster("task abe373aa-b640-4691-9292-28f954d656e9 stalled at 3.20 in v21"), "task <id> stalled at <n> in v21");
  assert.equal(legacyCluster("could not return home: failed"), "could not return home: failed");
  assert.equal(legacyCluster(null), "(no message)");
  assert.ok(legacyCluster("x ".repeat(200)).length <= 120);
});

test("interval helpers merge and intersect half-open ranges", () => {
  assert.deepEqual(unionIntervals([[5, 8], [0, 2], [1, 3], [8, 9], [4, 4]]), [[0, 3], [5, 9]]);
  assert.deepEqual(intersect([[0, 3], [5, 9]], [[2, 6]]), [[2, 3], [5, 6]]);
});

test("the default window is the previous UTC day", () => {
  assert.deepEqual(previousUtcDay(Date.parse("2026-11-23T08:15:00Z")), { since: "2026-11-22T00:00:00.000Z", until: "2026-11-23T00:00:00.000Z" });
});

test("a pre-trace database scores from tasks alone with legacy clusters and task-gap uptime", () => {
  const sql = legacyDb();
  insertTasks(sql, [
    { type: "go_home", status: "failed", start: at("01:00:00"), end: at("01:00:02"), error: "could not reach home at 1,2,3: failed" },
    { type: "go_home", status: "failed", start: at("01:05:00"), end: at("01:05:04"), error: "could not reach home at 9,9,9: failed" },
    { type: "go_home", status: "completed", start: at("01:10:00"), end: at("01:10:10") },
    // Settled outside the window on either side.
    { type: "go_home", status: "failed", start: at("23:59:59", "2026-11-19"), end: at("23:59:59", "2026-11-19"), error: "early" },
    { type: "go_home", status: "failed", start: at("00:00:00", "2026-11-21"), end: at("00:00:01", "2026-11-21"), error: "late" },
  ], false);
  const card = computeScorecard(sql, WINDOW, () => Date.parse("2026-11-22T00:00:00Z"));
  assert.deepEqual(card.schema, { traceTables: false, reasonColumn: false });
  assert.equal(card.totals.settled, 3);
  assert.equal(card.byTypeSource[0]!.successRate, 1 / 3);
  assert.equal(card.failures.byCount[0]!.key, "legacy:could not reach home at <xyz>: failed");
  assert.equal(card.failures.byCount[0]!.count, 2);
  assert.equal(card.failures.byCount[0]!.timeLostMs, 6_000);
  assert.equal(card.idle.method, "task-gaps");
  // Activity 01:00:00 → 01:10:10 is continuous (gaps ≤ 15 min); busy 16 s of it.
  assert.equal(card.idle.observedHours * 3600, 610);
  assert.equal(card.idle.busyHours * 3600, 16);
  assert.equal(card.trace.spans, null);
  assert.equal(card.trace.unclassifiedShare, null);
  assert.equal(card.llm.decisions, null);
  assert.match(renderScorecard(card), /legacy:could not reach home at <xyz>: failed/);
});

test("a current database scores reason codes, attempts to success, runs uptime, no-ops and model decisions", () => {
  const db = currentDb();
  const sql = db.sql;
  insertTasks(sql, [
    // One work key: fail, fail, success, fail, success.
    { type: "ensure_item", status: "failed", start: at("02:00:00"), end: at("02:00:01"), workKey: "rearm:bread", reason: "path.no_route", error: "could not return home: failed" },
    { type: "ensure_item", status: "failed", start: at("02:01:00"), end: at("02:01:03"), workKey: "rearm:bread", reason: "path.no_route", error: "could not return home: failed" },
    { type: "ensure_item", status: "completed", start: at("02:02:00"), end: at("02:02:10"), workKey: "rearm:bread" },
    { type: "ensure_item", status: "failed", start: at("02:03:00"), end: at("02:03:01"), workKey: "rearm:bread", reason: "unclassified", error: "?" },
    { type: "ensure_item", status: "completed", start: at("02:04:00"), end: at("02:04:20"), workKey: "rearm:bread" },
    // A key that never succeeds; no work_key, so type + parameters identify it.
    { type: "build_base", source: "director", status: "blocked", start: at("03:00:00"), end: null, params: '{"style":"starter"}', reason: "resource.insufficient" },
    { type: "build_base", source: "director", status: "failed", start: at("03:30:00"), end: at("03:30:30"), params: '{"style":"starter"}', reason: "resource.insufficient" },
    { type: "follow", source: "user", status: "cancelled", start: at("04:00:00"), end: at("04:00:05") },
    // Timestamped keys fold into one: these two retries are the same work.
    { type: "go_home", status: "failed", start: at("04:10:00"), end: at("04:10:01"), workKey: "home-recovery:1794183677828", reason: "path.no_route" },
    { type: "go_home", status: "failed", start: at("04:20:00"), end: at("04:20:01"), workKey: "home-recovery:1794183699999", reason: "path.no_route" },
  ], true);
  sql.prepare("INSERT INTO runs (run_id, started_at, ended_at, git_sha, config_hash, model, world_key, host, mode) VALUES (?, ?, ?, 'sha', 'cfg', NULL, 'w', 'h', ?)")
    .run("r1", at("02:00:00"), at("03:00:00"), "live");
  sql.prepare("INSERT INTO runs (run_id, started_at, ended_at, git_sha, config_hash, model, world_key, host, mode) VALUES (?, ?, NULL, 'sha', 'cfg', NULL, 'w', 'h', ?)")
    .run("r2", at("03:00:00"), "live");
  sql.prepare("INSERT INTO runs (run_id, started_at, ended_at, git_sha, config_hash, model, world_key, host, mode) VALUES (?, ?, NULL, 'sha', 'cfg', NULL, 'w', 'h', ?)")
    .run("e1", at("05:00:00"), "eval");
  const span = sql.prepare("INSERT INTO trace_spans (span_id, run_id, parent_span_id, task_id, kind, name, started_at, ended_at, status, reason_code, reason_detail_json, attrs_json) VALUES (?, 'r1', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)");
  span.run("s1", "llm", "decide:background_director", at("02:00:00"), at("02:00:02"), "ok", null, JSON.stringify({ latencyMs: 1500 }));
  span.run("s2", "llm", "decide:background_director", at("02:10:00"), at("02:10:09"), "failed", "llm.invalid_decision", null);
  span.run("s3", "llm", "complete", at("02:10:00"), at("02:10:04"), "ok", null, null);
  span.run("s4", "task", "ensure_item", at("02:00:00"), at("02:00:01"), "failed", "path.no_route", null);
  sql.prepare("INSERT INTO trace_noops (run_id, task_type, hour, count) VALUES ('r1', 'upgrade_equipment', ?, ?)").run(at("02:00:00"), 400);
  sql.prepare("INSERT INTO trace_noops (run_id, task_type, hour, count) VALUES ('r1', 'upgrade_equipment', ?, ?)").run(at("23:00:00", "2026-11-19"), 9);

  const card = computeScorecard(sql, WINDOW, () => Date.parse("2026-11-20T06:00:00Z"));
  assert.deepEqual(card.schema, { traceTables: true, reasonColumn: true });
  assert.equal(card.totals.settled, 10);
  const ensure = card.byTypeSource.find((r) => r.type === "ensure_item")!;
  assert.equal(ensure.successRate, 2 / 5);
  assert.equal(ensure.medianMs, 3_000);
  assert.equal(ensure.p90Ms, 20_000);

  const rearm = card.attempts.worstKeys.find((k) => k.key === "rearm:bread")!;
  assert.deepEqual({ ...rearm }, { key: "rearm:bread", type: "ensure_item", attempts: 5, successes: 2, failures: 3, failuresBeforeFirstSuccess: 2, maxFailureStreak: 2 });
  const starter = card.attempts.worstKeys.find((k) => k.key === 'build_base:{"style":"starter"}')!;
  assert.equal(starter.failuresBeforeFirstSuccess, null);
  assert.equal(card.attempts.worstKeys.find((k) => k.key === "home-recovery:<t>")!.failures, 2);
  assert.equal(card.attempts.keys, 3, "cancelled work is the scheduler's, not an attempt");
  assert.equal(card.attempts.keysNeverSucceeded, 2);
  assert.deepEqual(card.attempts.attemptsPerSuccess, { median: 2, p90: 3, max: 3 });

    assert.deepEqual(card.failures.byCount.map((c) => [c.key, c.count]), [["path.no_route", 4], ["resource.insufficient", 2], ["unclassified", 1]]);
  assert.equal(card.failures.byCount[0]!.timeLostMs, 6_000);
  assert.equal(card.failures.byCount[1]!.timeLostMs, 30_000, "a blocked task with no settle time loses nothing measurable");
  assert.equal(card.failures.byTimeLost[0]!.key, "resource.insufficient");
  assert.equal(card.trace.tasksWithReason, 7);
  assert.equal(card.trace.unclassifiedShare, 1 / 7);

  // Runs cover 02:00 → 06:00 ("now" closes the open live run; eval runs don't count).
  assert.equal(card.idle.method, "runs");
  assert.equal(card.idle.observedHours, 4);
  assert.equal(card.idle.busyHours * 3600, 1 + 3 + 10 + 1 + 20 + 30 + 5 + 1 + 1);

  assert.deepEqual(card.noopsByType, { upgrade_equipment: 400 });
  assert.equal(card.trace.noops, 400);
  assert.deepEqual(card.trace.spans, { llm: 3, task: 1 });
  assert.deepEqual(card.llm.decisions, [{ callType: "background_director", calls: 2, failed: 1, reasons: { "llm.invalid_decision": 1 }, p50Ms: 1500, p90Ms: 9000 }]);
  assert.equal(card.llm.modelOriginatedShare, 3 / 10);
  assert.deepEqual(card.llm.tasksBySource, { background: 7, director: 2, user: 1 });

  const md = renderScorecard(card, { summary: ["**Deaths:** 0"] });
  assert.match(md, /\| ensure_item \| background \| 5 \| 2 \| 3 \| 0 \| 40\.0% \|/);
  assert.match(md, /- \*\*Deaths:\*\* 0/);
  assert.match(md, /## Model decisions/);
  db.close();
});

test("server log death lines are parsed in local time and normalized", () => {
  const log = [
    "[05:49:29] [Server thread/INFO]: CobbleBob was blown up by Creeper",
    "[05:50:00] [Server thread/WARN]: CobbleBob moved wrongly!",
    "[05:51:06] [Server thread/INFO]: CobbleBob burned to death",
    "[05:52:00] [Server thread/INFO]: CobbleBob joined the game",
    "[05:53:00] [Server thread/INFO]: <CobbleBob> was that a creeper?",
    "[05:54:00] [Server thread/INFO]: CobbleBob was slain by Zombie using [Iron Sword]",
    "[05:55:00] [Server thread/INFO]: Barnabyisbig was shot by Skeleton",
    "[05:56:00] [Server thread/INFO]: CobbleBob has made the advancement [Stone Age]",
  ].join("\n");
  const deaths = parseDeathLines(log, "2026-11-17", "CobbleBob");
  assert.deepEqual(deaths.map((d) => d.cause), ["was blown up by Creeper", "burned to death", "was slain by Zombie"]);
  assert.equal(deaths[0]!.at, new Date("2026-11-17T05:49:29").toISOString());
});

test("the death section counts death_events and reads causes from rolled and latest server logs", () => {
  const db = currentDb();
  db.sql.prepare("INSERT INTO worlds (id, server_key, world_key, created_at) VALUES (1, 's', 'w', ?)").run(at("00:00:00"));
  const death = db.sql.prepare("INSERT INTO death_events (world_id, dimension, x, y, z, recovered, recovery_failed_reason, recovery_skipped_reason, created_at) VALUES (1, 'overworld', 0, 64, 0, ?, ?, ?, ?)");
  death.run(1, null, null, at("10:00:00"));
  death.run(0, "items_despawned", null, at("11:00:00"));
  death.run(0, null, "nothing_carried", at("12:00:00"));
  death.run(0, null, null, at("12:00:00", "2026-11-21"));
  const dir = mkdtempSync(join(tmpdir(), "scorecard-logs-"));
  try {
    // Local times chosen to land inside the UTC window wherever the test runs.
    const local = (iso: string): string => { const d = new Date(iso); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":"); };
    const localDay = (iso: string): string => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
    const first = at("10:00:00"), second = at("11:00:00");
    writeFileSync(join(dir, `${localDay(first)}-1.log.gz`), gzipSync(`[${local(first)}] [Server thread/INFO]: CobbleBob was shot by Skeleton\n`));
    writeFileSync(join(dir, "latest.log"), `[${local(second)}] [Server thread/INFO]: CobbleBob drowned\n`);
    const mtime = new Date(second);
    utimesSync(join(dir, "latest.log"), mtime, mtime);
    writeFileSync(join(dir, "notes.txt"), "CobbleBob was ignored\n");
    const section = deathSection(db.sql, WINDOW, { dir, player: "CobbleBob" });
    assert.equal(section.total, 3);
    assert.equal(section.recovered, 1);
    assert.deepEqual(section.recoveryOutcomes, { recovered: 1, items_despawned: 1, nothing_carried: 1 });
    assert.deepEqual(section.causes, { "was shot by Skeleton": 1, drowned: 1 });
    assert.match(deathSummary(section), /\*\*Deaths:\*\* 3 \(1 items recovered\); (was shot by Skeleton ×1, drowned ×1|drowned ×1, was shot by Skeleton ×1)/);
    const unread = deathSection(db.sql, WINDOW, { dir: join(dir, "missing"), player: "CobbleBob" });
    assert.equal(unread.causes, null);
    assert.match(unread.causeSource, /unreadable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("snapshots copy a live WAL database consistently and clean up after themselves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scorecard-snap-"));
  try {
    const livePath = join(dir, "live.db");
    const live = new Database(livePath);
    live.pragma("journal_mode = WAL");
    live.exec("CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1), (2);");
    // Still open with un-checkpointed WAL content, as the agent's DB is.
    const snapshot = await snapshotDatabase(livePath, dir);
    const copy = new Database(snapshot.path, { readonly: true });
    assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n, 2);
    copy.close();
    snapshot.remove();
    live.close();
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("blockhead-scorecard-")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the generic scorecard core imports nothing from the Minecraft domain", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const forbidden = /from\s+["'](mineflayer[^"']*|prismarine[^"']*|vec3|minecraft-data|[^"']*\/(minecraft|skills|building|terrain|tools|agent)\/[^"']*|\.\/minecraft\.js)["']/;
  const generic = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "minecraft.ts");
  assert.deepEqual(generic.sort(), ["core.ts", "legacy.ts", "render.ts", "snapshot.ts"]);
  for (const file of generic) assert.doesNotMatch(readFileSync(join(here, file), "utf8"), forbidden, `${file} must stay domain-free`);
});

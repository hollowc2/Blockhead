import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type Database from "better-sqlite3";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { classifyTrend, computeTriage, median } from "./core.js";
import { condense, loadScenarios, logContext, matchScenarios, spanTree, taskSpanTree } from "./evidence.js";
import { MINECRAFT_NON_TASK_TOOLS } from "./minecraft.js";
import { renderTriage, type GroupEvidence } from "./render.js";

const WINDOW = { since: "2026-11-20T00:00:00.000Z", until: "2026-11-21T00:00:00.000Z" };
const at = (hhmmss: string, day = "2026-11-20"): string => `${day}T${hhmmss}.000Z`;

function db(): { app: AppDatabase; sql: Database.Database } {
  const app = new AppDatabase(":memory:");
  app.runMigrations(MIGRATIONS);
  return { app, sql: app.sql };
}

let nextId = 0;
function task(sql: Database.Database, r: { type: string; status: string; start: string; end: string; error?: string; reason?: string | null; id?: string; created?: string }): string {
  const id = r.id ?? `t${nextId++}`;
  sql.prepare(`INSERT INTO tasks (id, type, priority, source, objective, parameters_json, status, last_error, created_at, started_at, completed_at, reason_code)
    VALUES (?, ?, 40, 'background', 'x', '{}', ?, ?, ?, ?, ?, ?)`).run(id, r.type, r.status, r.error ?? null, r.created ?? r.start, r.start, r.end, r.reason ?? null);
  return id;
}

let nextSpan = 0;
function span(sql: Database.Database, r: { kind: string; name: string; start: string; end: string; status?: string; task?: string | null; parent?: string | null; reason?: string | null; attrs?: Record<string, unknown>; id?: string }): string {
  const id = r.id ?? `s${nextSpan++}`;
  sql.prepare(`INSERT INTO trace_spans (span_id, run_id, parent_span_id, task_id, kind, name, started_at, ended_at, status, reason_code, reason_detail_json, attrs_json)
    VALUES (?, 'run1', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(id, r.parent ?? null, r.task ?? null, r.kind, r.name, r.start, r.end, r.status ?? "ok", r.reason ?? null, r.attrs === undefined ? null : JSON.stringify(r.attrs));
  return id;
}

test("trend: new needs every prior day at zero, rising needs twice the median", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.deepEqual(classifyTrend(5, []), { status: "no_history", priorMedian: null, priorDays: 0 });
  assert.equal(classifyTrend(5, [0, 0, 0]).status, "new");
  assert.equal(classifyTrend(2, [0, 0]).status, "steady", "too few to call new");
  assert.equal(classifyTrend(10, [4, 5, 6]).status, "rising");
  assert.equal(classifyTrend(9, [4, 5, 6]).status, "steady");
  assert.equal(classifyTrend(2, [4, 5, 6]).status, "falling");
  assert.equal(classifyTrend(1, [0, 1, 1]).status, "steady");
  assert.equal(classifyTrend(2, [0, 0, 1]).status, "steady", "twice a zero median is not rising on two");
});

test("failure groups: stuck span runs until a success of the same type, and outranks slow failures", () => {
  const { app, sql } = db();
  // go_home: 20 two-second failures over 5 hours, no success → stuck ~5 h.
  for (let h = 1; h <= 5; h++) for (let k = 0; k < 4; k++) {
    const m = String(k * 10).padStart(2, "0");
    task(sql, { type: "go_home", status: "failed", start: at(`0${h}:${m}:00`), end: at(`0${h}:${m}:02`), error: "could not reach home: failed", reason: "path.entrance_blocked" });
  }
  // build_base: two slow 10-minute failures separated by a success → stuck 0.
  task(sql, { type: "build_base", status: "failed", start: at("10:00:00"), end: at("10:10:00"), error: "Base partially built: 0 wall, 1 roof", reason: null });
  task(sql, { type: "build_base", status: "completed", start: at("11:00:00"), end: at("11:01:00") });
  task(sql, { type: "build_base", status: "failed", start: at("12:00:00"), end: at("12:10:00"), error: "Base partially built: 2 wall, 1 roof", reason: null });
  // A different type's success does not end go_home's run.
  task(sql, { type: "gather_food", status: "completed", start: at("03:00:00"), end: at("03:00:05") });
  const report = computeTriage(sql, { window: WINDOW });
  const [first, second] = report.groups;
  assert.equal(first!.id, "go_home · path.entrance_blocked");
  assert.equal(first!.count, 20);
  assert.equal(first!.timeLostMs, 40_000);
  assert.equal(first!.stuckSpanMs, (5 * 60 + 30 - 60) * 60_000 + 0, "01:00:02 → 05:30:02");
  assert.equal(first!.stuckFrom, at("01:00:02"));
  assert.equal(first!.description, "no supported route into home; the entrance needs repair");
  assert.equal(first!.exampleIds.length, 3);
  assert.equal(second!.key, "legacy:Base partially built: <n> wall, <n> roof", "legacy clustering shared with the scorecard");
  assert.equal(second!.count, 2);
  assert.equal(second!.stuckSpanMs, 0);
  assert.equal(second!.timeLostMs, 20 * 60_000);
  assert.equal(report.failures, 22);
  app.close();
});

test("trend compares with prior days that have data, by group", () => {
  const { app, sql } = db();
  for (const day of ["2026-11-17", "2026-11-18", "2026-11-19"]) {
    task(sql, { type: "go_home", status: "failed", start: at("01:00:00", day), end: at("01:00:01", day), reason: "path.no_route" });
    task(sql, { type: "go_home", status: "failed", start: at("02:00:00", day), end: at("02:00:01", day), reason: "path.no_route" });
  }
  for (let i = 0; i < 5; i++) task(sql, { type: "go_home", status: "failed", start: at(`0${i}:30:00`), end: at(`0${i}:30:01`), reason: "path.no_route" });
  for (let i = 0; i < 4; i++) task(sql, { type: "night_shelter", status: "failed", start: at(`1${i}:00:00`), end: at(`1${i}:00:01`), reason: "world.no_safe_ground" });
  const report = computeTriage(sql, { window: WINDOW });
  const home = report.groups.find((g) => g.type === "go_home")!;
  const shelter = report.groups.find((g) => g.type === "night_shelter")!;
  assert.deepEqual(home.trend, { status: "rising", priorMedian: 2, priorDays: 3 });
  assert.deepEqual(shelter.trend, { status: "new", priorMedian: 0, priorDays: 3 });
  app.close();
});

test("decisions that never became tasks form their own group; adopted ones end the stuck run", () => {
  const { app, sql } = db();
  // build_base chosen every 10 s from 01:00 for 10 minutes; one adoption at 01:05.
  for (let s = 0; s < 600; s += 10) {
    const t = new Date(Date.parse(at("01:00:00")) + s * 1000);
    const end = new Date(t.getTime() + 5000).toISOString();
    span(sql, { kind: "llm", name: "decide:background_director", start: t.toISOString(), end, attrs: { tool: "build_base", latencyMs: 5000 } });
  }
  task(sql, { type: "build_base", status: "failed", start: at("01:05:03"), end: at("01:05:06"), created: at("01:05:03"), error: "Base partially built: 0 wall, 1 roof", reason: "unclassified" });
  // A non-task tool and a failed (status != ok) decision are ignored.
  span(sql, { kind: "llm", name: "decide:owner_instruction", start: at("02:00:00"), end: at("02:00:01"), attrs: { tool: "respond" } });
  span(sql, { kind: "llm", name: "decide:background_director", start: at("02:01:00"), end: at("02:01:01"), status: "failed", attrs: { tool: "explore" } });
  // An adopted decision of another tool forms no group.
  span(sql, { kind: "llm", name: "decide:background_director", start: at("03:00:00"), end: at("03:00:02"), attrs: { tool: "collect_resource" } });
  task(sql, { type: "collect_resource", status: "completed", start: at("03:00:30"), end: at("03:01:00"), created: at("03:00:30") });
  const report = computeTriage(sql, { window: WINDOW, nonTaskTools: MINECRAFT_NON_TASK_TOOLS });
  const dropped = report.groups.find((g) => g.kind === "decision_no_task")!;
  assert.equal(dropped.id, "build_base · decision.no_task");
  assert.equal(dropped.decisions!.total, 60);
  assert.equal(dropped.decisions!.adopted, 1, "the decision at 01:05:00 ended in a task 3 s later");
  assert.equal(dropped.count, 59);
  assert.equal(dropped.timeLostMs, 59 * 5000);
  assert.equal(dropped.stuckSpanMs, (4 * 60 + 50) * 1000, "01:00:00 → 01:04:50 beats 01:05:10 → 01:09:50");
  assert.equal(dropped.stuckFrom, at("01:00:00"));
  assert.match(dropped.example!, /^last build_base before it: failed .*Base partially built/);
  assert.equal(report.groups.filter((g) => g.kind === "decision_no_task").length, 1);
  app.close();
});

test("a database from before tracing triages from tasks alone", () => {
  const { app, sql } = db();
  sql.exec("DROP TABLE trace_spans");
  task(sql, { type: "go_home", status: "failed", start: at("01:00:00"), end: at("01:00:01"), error: "could not reach home: failed" });
  const report = computeTriage(sql, { window: WINDOW });
  assert.equal(report.schema.traceTables, false);
  assert.equal(report.groups[0]!.key, "legacy:could not reach home: failed");
  app.close();
});

test("span trees nest children under their task and decision spans include descendants", () => {
  const { app, sql } = db();
  const id = task(sql, { type: "go_home", status: "failed", start: at("01:00:00"), end: at("01:00:16"), reason: "path.entrance_blocked" });
  const root = span(sql, { kind: "task", name: "go_home", task: id, start: at("01:00:00"), end: at("01:00:16"), status: "failed", reason: "path.entrance_blocked" });
  const skill = span(sql, { kind: "skill", name: "go_home", task: id, parent: root, start: at("01:00:00"), end: at("01:00:16"), status: "failed", reason: "path.entrance_blocked" });
  span(sql, { kind: "movement", name: "travel_home", task: id, parent: skill, start: at("01:00:01"), end: at("01:00:15"), status: "failed", reason: "path.entrance_blocked" });
  const tree = taskSpanTree(sql, id)!;
  assert.deepEqual(tree.map((l) => l.replace(/ \d+(\.\d)?s$/, "")), [
    "task:go_home  failed  path.entrance_blocked",
    "  skill:go_home  failed  path.entrance_blocked",
    "    movement:travel_home  failed  path.entrance_blocked",
  ]);
  assert.equal(taskSpanTree(sql, "nope"), null);
  const llm = span(sql, { kind: "llm", name: "decide:background_director", start: at("02:00:00"), end: at("02:00:05"), attrs: { tool: "build_base" } });
  span(sql, { kind: "llm", name: "complete", parent: llm, start: at("02:00:00"), end: at("02:00:05") });
  const decision = spanTree(sql, llm)!;
  assert.equal(decision.length, 2);
  assert.match(decision[0]!, /^llm:decide:background_director {2}ok {2}tool=build_base/);
  app.close();
});

test("log context spans a task's first to last line, condensed to warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "triage-logs-"));
  try {
    const lines = [
      "00:59:00 INFO  unrelated",
      "01:00:00 INFO  task activated taskId=aaa type=go_home",
      "01:00:01 INFO  heartbeat x=1",
      ...Array.from({ length: 20 }, (_, i) => `01:00:${String(i + 2).padStart(2, "0")} INFO  step ${i}`),
      "01:00:30 WARN  home route leg failed; attempting walkToward fallback",
      "01:00:31 INFO  task failed taskId=aaa",
      "01:00:32 INFO  unrelated after",
    ];
    writeFileSync(join(dir, "blockhead.log-20261121-000000.gz"), gzipSync(lines.join("\n")));
    writeFileSync(join(dir, "blockhead.log"), "02:00:00 INFO  task activated taskId=bbb\n02:00:01 INFO  task completed taskId=bbb\n");
    writeFileSync(join(dir, "other.log"), "taskId=aaa\n");
    const ctx = logContext(dir, ["aaa", "bbb", "missing"], { maxLines: 6 });
    const aaa = ctx.get("aaa")!;
    assert.equal(aaa[0], "(blockhead.log-20261121-000000.gz)");
    assert.ok(aaa.some((l) => l.includes("WARN  home route leg failed")));
    assert.ok(!aaa.some((l) => l.includes("heartbeat")));
    assert.ok(aaa.some((l) => /^… \d+ more lines$/.test(l)));
    assert.match(aaa.at(-1)!, /task failed taskId=aaa/);
    assert.equal(ctx.get("bbb")!.length, 3);
    assert.equal(ctx.has("missing"), false);
    assert.deepEqual(condense(["a", "b"], 5), ["a", "b"]);
    assert.equal(logContext(join(dir, "absent"), ["aaa"]).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scenarios cover a group by key or legacy text; a missing directory gives none", () => {
  const dir = mkdtempSync(join(tmpdir(), "triage-scenarios-"));
  try {
    writeFileSync(join(dir, "home-across-river.yaml"), "id: home-across-river\norigin: \"production cluster legacy:could not return home: failed (≈1,559)\"\ntags: [homing, go_home]\n");
    writeFileSync(join(dir, "entrance.yaml"), "id: home-entrance-blocked\norigin: path.entrance_blocked\ntags: [go_home]\n");
    writeFileSync(join(dir, "broken.yaml"), ": : :\n  - [");
    const scenarios = loadScenarios(dir);
    assert.deepEqual(scenarios.map((s) => s.id), ["home-entrance-blocked", "home-across-river"]);
    const legacy = matchScenarios(scenarios, { type: "gather_food", key: "legacy:could not return home: failed" });
    assert.deepEqual(legacy.covers.map((s) => s.id), ["home-across-river"]);
    const coded = matchScenarios(scenarios, { type: "go_home", key: "path.no_route" });
    assert.deepEqual(coded.covers, []);
    assert.equal(coded.related.length, 2);
    assert.deepEqual(loadScenarios(join(dir, "absent")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render lists the ranking, flags, traces and scenario gaps", () => {
  const { app, sql } = db();
  for (let i = 0; i < 4; i++) task(sql, { type: "go_home", status: "failed", start: at(`0${i}:00:00`), end: at(`0${i}:00:02`), reason: "path.no_route", error: "could not reach home: failed" });
  const report = computeTriage(sql, { window: WINDOW });
  const g = report.groups[0]!;
  const evidence = new Map<string, GroupEvidence>([[g.id, { traces: [{ id: "t1", lines: ["task:go_home  failed  path.no_route"] }], logs: [], scenarios: { covers: [], related: [] } }]]);
  const md = renderTriage(report, evidence, { scenariosLoaded: false });
  assert.match(md, /^# Triage 2026-11-20/);
  assert.match(md, /\| 1 \| `go_home · path\.no_route` \| 4 \|/);
  assert.match(md, /\*\*Scenario gap\*\*/);
  assert.match(md, /No eval scenarios found/);
  assert.match(md, /task:go_home {2}failed {2}path\.no_route/);
  app.close();
});

test("the generic triage core imports nothing from the Minecraft domain", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const forbidden = /from\s+["'](mineflayer[^"']*|prismarine[^"']*|vec3|minecraft-data|[^"']*\/(minecraft|skills|building|terrain|tools|agent)\/[^"']*|\.\/minecraft\.js)["']/;
  const generic = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "minecraft.ts");
  assert.ok(generic.length >= 3);
  for (const file of generic) assert.doesNotMatch(readFileSync(join(here, file), "utf8"), forbidden, `${file} must stay domain-free`);
});

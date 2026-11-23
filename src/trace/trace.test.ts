import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { REASON_CODES } from "./reasons.js";
import { configHash, newRunMetadata } from "./run.js";
import {
  countWorldAction, currentSpan, installTracer, recordWorldActionFailure, Tracer, withSpan,
  type NoopRecord, type SpanRecord, type TraceSink,
} from "./span.js";
import { SqliteTraceStore } from "./store.js";

class MemorySink implements TraceSink {
  spans: SpanRecord[] = [];
  noops: NoopRecord[] = [];
  fail = false;
  writeSpans(records: readonly SpanRecord[]): void {
    if (this.fail) throw new Error("disk full");
    this.spans.push(...records);
  }
  addNoops(records: readonly NoopRecord[]): void { this.noops.push(...records); }
}

function harness(options: { maxBuffered?: number } = {}): { sink: MemorySink; tracer: Tracer; done: () => void } {
  const sink = new MemorySink();
  const tracer = new Tracer({ runId: "run-1", sink, flushIntervalMs: 0, maxBuffered: options.maxBuffered });
  installTracer(tracer);
  return { sink, tracer, done: () => installTracer(null) };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

test("spans nest across awaits and inherit the task id", async () => {
  const h = harness();
  try {
    await withSpan("task", "go_home", async () => {
      await tick();
      await withSpan("skill", "go_home", async () => {
        await tick();
        await withSpan("movement", "travel_home", async () => {
          await tick();
          await withSpan("llm", "complete", async () => { await tick(); return "ok"; });
        });
      });
    }, { taskId: "task-7" });
    h.tracer.flush();
    const byKind = new Map(h.sink.spans.map((s) => [s.kind, s]));
    assert.equal(h.sink.spans.length, 4);
    assert.equal(byKind.get("task")!.parentSpanId, null);
    assert.equal(byKind.get("skill")!.parentSpanId, byKind.get("task")!.spanId);
    assert.equal(byKind.get("movement")!.parentSpanId, byKind.get("skill")!.spanId);
    assert.equal(byKind.get("llm")!.parentSpanId, byKind.get("movement")!.spanId);
    for (const span of h.sink.spans) {
      assert.equal(span.taskId, "task-7");
      assert.equal(span.runId, "run-1");
      assert.equal(span.status, "ok");
    }
  } finally { h.done(); }
});

test("a task started inside another task's context is its own root", async () => {
  const h = harness();
  try {
    await withSpan("task", "first", async () => {
      // Settling a task can synchronously activate (and start) the next one.
      await withSpan("task", "second", async () => { countWorldAction("dig"); }, { taskId: "b" });
      countWorldAction("dig");
    }, { taskId: "a" });
    h.tracer.flush();
    const second = h.sink.spans.find((s) => s.name === "second")!;
    assert.equal(second.parentSpanId, null);
    assert.equal(second.taskId, "b");
  } finally { h.done(); }
});

test("a thrown error ends the span failed (or interrupted for an abort) and is rethrown", async () => {
  const h = harness();
  try {
    await assert.rejects(withSpan("step", "boom", async () => { throw new Error("kaput"); }), /kaput/);
    const abort = Object.assign(new Error("stop"), { name: "AbortError" });
    await assert.rejects(withSpan("step", "aborted", async () => { throw abort; }), /stop/);
    await assert.rejects(withSpan("llm", "call", async () => { throw new Error("socket hang up"); }, { failReason: () => ({ code: "llm.unavailable" }) }));
    h.tracer.flush();
    const [boom, aborted, call] = h.sink.spans;
    assert.equal(boom!.status, "failed");
    assert.equal(boom!.reasonCode, "internal.exception");
    assert.deepEqual(boom!.reasonDetail, { error: "kaput" });
    assert.equal(aborted!.status, "interrupted");
    assert.equal(call!.reasonCode, "llm.unavailable");
  } finally { h.done(); }
});

test("an unclassified failure takes the code of the child that failed under it", async () => {
  const h = harness();
  try {
    await withSpan("step", "bootstrap:home", async () => {
      await withSpan("movement", "travel", async () => undefined, { settle: () => ({ status: "failed", reason: { code: "path.false_arrival" } }) });
    }, { settle: () => ({ status: "failed", reason: { code: "unclassified", detail: { reason: "could not get home" } } }) });
    await withSpan("step", "explicit", async () => {
      await withSpan("movement", "travel", async () => undefined, { settle: () => ({ status: "failed", reason: { code: "path.stalled" } }) });
    }, { settle: () => ({ status: "failed", reason: { code: "world.no_safe_ground" } }) });
    h.tracer.flush();
    const inferred = h.sink.spans.find((s) => s.name === "bootstrap:home")!;
    assert.equal(inferred.reasonCode, "path.false_arrival");
    assert.deepEqual(inferred.reasonDetail, { reason: "could not get home", inferredFrom: "movement:travel" });
    assert.equal(h.sink.spans.find((s) => s.name === "explicit")!.reasonCode, "world.no_safe_ground", "an explicit code wins");
  } finally { h.done(); }
});

test("a root span started inside a task's context starts its own tree", async () => {
  const h = harness();
  try {
    await withSpan("task", "go_home", async () => {
      await withSpan("step", "bootstrap:home", async () => undefined, { root: true });
      countWorldAction("dig");
    }, { taskId: "t" });
    h.tracer.flush();
    const step = h.sink.spans.find((s) => s.kind === "step")!;
    assert.equal(step.parentSpanId, null);
    assert.equal(step.taskId, null);
  } finally { h.done(); }
});

test("settle maps a resolved value to a status, reason and attrs", async () => {
  const h = harness();
  try {
    const value = await withSpan("movement", "travel", async () => ({ status: "failed" }), {
      settle: (result) => ({ status: "failed", reason: { code: "path.no_route", detail: { error: "NoPath" } }, attrs: { result: result.status } }),
    });
    assert.deepEqual(value, { status: "failed" });
    h.tracer.flush();
    assert.equal(h.sink.spans[0]!.reasonCode, "path.no_route");
    assert.deepEqual(h.sink.spans[0]!.attrs, { result: "failed" });
  } finally { h.done(); }
});

test("a completed task with no world work is folded into the hourly no-op counter", async () => {
  const h = harness();
  try {
    for (let i = 0; i < 3; i++) {
      await withSpan("task", "upgrade_equipment", async () => {
        await withSpan("skill", "upgrade_equipment", async () => { countWorldAction("equipment", false); });
      }, { taskId: `t${i}` });
    }
    // Real work keeps the tree.
    await withSpan("task", "collect_resource", async () => {
      await withSpan("skill", "collect_resource", async () => { countWorldAction("dig"); countWorldAction("dig"); });
    }, { taskId: "work" });
    // A failure without work is still worth keeping.
    await withSpan("task", "night_shelter", async (span) => { span.end("failed", { code: "world.no_safe_ground" }); }, { taskId: "fail" });
    h.tracer.flush();
    assert.deepEqual(h.sink.noops.map((n) => [n.taskType, n.count]), [["upgrade_equipment", 3]]);
    assert.equal(h.tracer.stats.noops, 3);
    assert.deepEqual(h.sink.spans.map((s) => s.name).sort(), ["collect_resource", "collect_resource", "night_shelter"]);
    const skill = h.sink.spans.find((s) => s.kind === "skill")!;
    assert.deepEqual(skill.attrs, { worldActions: { dig: 2 } });
  } finally { h.done(); }
});

test("failed world mutations get their own span; movement marks the task as working", async () => {
  const h = harness();
  try {
    await withSpan("task", "go_home", async () => {
      recordWorldActionFailure("dig", new Error("dig timed out"), { code: "world.dig_failed" }, { blockName: "stone" });
    }, { taskId: "x" });
    await withSpan("task", "go_home", async () => {
      await withSpan("movement", "travel_home", async () => undefined);
    }, { taskId: "y" });
    h.tracer.flush();
    assert.equal(h.sink.noops.length, 0);
    const failure = h.sink.spans.find((s) => s.kind === "world_action")!;
    assert.equal(failure.status, "failed");
    assert.equal(failure.reasonCode, "world.dig_failed");
    assert.equal(failure.taskId, "x");
    assert.equal(h.sink.spans.filter((s) => s.kind === "task").length, 2);
  } finally { h.done(); }
});

test("the buffer cap drops spans and counts them instead of growing", async () => {
  const h = harness({ maxBuffered: 3 });
  try {
    for (let i = 0; i < 5; i++) await withSpan("step", `s${i}`, async () => undefined);
    assert.equal(h.tracer.stats.buffered, 3);
    assert.equal(h.tracer.stats.dropped, 2);
    h.tracer.flush();
    assert.equal(h.sink.spans.length, 3);
    assert.equal(h.tracer.stats.written, 3);
  } finally { h.done(); }
});

test("spans held under an open task count against the cap", async () => {
  const h = harness({ maxBuffered: 2 });
  try {
    await withSpan("task", "long", async () => {
      for (let i = 0; i < 4; i++) await withSpan("movement", `leg${i}`, async () => undefined);
    }, { taskId: "long" });
    h.tracer.flush();
    assert.ok(h.tracer.stats.dropped >= 2);
    assert.ok(h.sink.spans.length <= 2);
  } finally { h.done(); }
});

test("a failing sink never throws into the caller and counts the loss", async () => {
  const h = harness();
  try {
    h.sink.fail = true;
    const errors: unknown[] = [];
    const tracer = new Tracer({ runId: "r", sink: h.sink, flushIntervalMs: 0, onError: (e) => errors.push(e) });
    installTracer(tracer);
    await withSpan("step", "a", async () => undefined);
    assert.doesNotThrow(() => tracer.flush());
    assert.equal(tracer.stats.dropped, 1);
    assert.equal(errors.length, 1);
  } finally { h.done(); }
});

test("close writes children of a task that never settled", async () => {
  const h = harness();
  try {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const running = withSpan("task", "stuck", async () => {
      await withSpan("movement", "travel", async () => undefined);
      await hold;
    }, { taskId: "stuck" });
    await tick();
    h.tracer.close();
    assert.deepEqual(h.sink.spans.map((s) => s.kind), ["movement"]);
    release();
    await running;
  } finally { h.done(); }
});

test("without a tracer, spans are inert and the work still runs", async () => {
  installTracer(null);
  let ran = false;
  const value = await withSpan("task", "x", async (span) => { ran = true; span.setAttrs({ a: 1 }); countWorldAction("dig"); return 42; });
  assert.equal(value, 42);
  assert.ok(ran);
  assert.equal(currentSpan(), null);
});

test("SQLite store writes spans and no-ops, accumulates counters and prunes by age", () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const store = new SqliteTraceStore(db.sql);
  const run = newRunMetadata({ config: { a: 1 }, worldKey: "w", model: null, gitSha: "abc" });
  store.startRun(run);
  store.noteModel(run.runId, "qwen");
  const old = Date.parse("2026-01-01T00:00:00Z");
  const fresh = Date.parse("2026-11-20T00:00:00Z");
  const span = (id: string, at: number): SpanRecord => ({
    spanId: id, runId: run.runId, parentSpanId: null, taskId: "t", kind: "task", name: "go_home",
    startedAt: at, endedAt: at + 5, status: "failed", reasonCode: "path.no_route", reasonDetail: { error: "NoPath" }, attrs: null,
  });
  store.writeSpans([span("old", old), span("new", fresh)]);
  store.addNoops([{ runId: run.runId, taskType: "upgrade_equipment", hour: "2026-11-20T00:00:00.000Z", count: 2 }]);
  store.addNoops([{ runId: run.runId, taskType: "upgrade_equipment", hour: "2026-11-20T00:00:00.000Z", count: 3 }]);
  store.addNoops([{ runId: run.runId, taskType: "upgrade_equipment", hour: "2026-01-01T00:00:00.000Z", count: 1 }]);
  const noop = db.sql.prepare("SELECT count FROM trace_noops WHERE hour = ?").get("2026-11-20T00:00:00.000Z") as { count: number };
  assert.equal(noop.count, 5);
  const row = db.sql.prepare("SELECT reason_code, reason_detail_json, started_at FROM trace_spans WHERE span_id = 'new'").get() as Record<string, string>;
  assert.equal(row.reason_code, "path.no_route");
  assert.deepEqual(JSON.parse(row.reason_detail_json!), { error: "NoPath" });
  const pruned = store.prune("2026-06-01T00:00:00.000Z");
  assert.deepEqual(pruned, { spans: 1, noops: 1 });
  store.endRun(run.runId, "2026-11-20T01:00:00.000Z");
  const runRow = db.sql.prepare("SELECT * FROM runs").get() as Record<string, string>;
  assert.equal(runRow.model, "qwen");
  assert.equal(runRow.git_sha, "abc");
  assert.equal(runRow.ended_at, "2026-11-20T01:00:00.000Z");
  assert.equal(runRow.mode, "live");
});

test("config hash is order-independent and never hashes secret values", () => {
  assert.equal(configHash({ a: 1, b: { c: 2 } }), configHash({ b: { c: 2 }, a: 1 }));
  assert.equal(configHash({ llm: { api_key: "one" } }), configHash({ llm: { api_key: "two" } }));
  assert.notEqual(configHash({ a: 1 }), configHash({ a: 2 }));
});

test("every reason code is dotted, described and categorized", () => {
  for (const [code, info] of Object.entries(REASON_CODES)) {
    assert.match(code, /^(unclassified|[a-z_]+\.[a-z_]+)$/, code);
    assert.ok(info.description.length > 10, code);
    assert.equal(code === "unclassified" || code.startsWith(`${info.category}.`) || ["container", "watchdog", "interrupt", "task"].includes(code.split(".")[0]!), true, code);
  }
});

test("the generic trace layer imports nothing from the Minecraft domain", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const forbidden = /from\s+["'](mineflayer[^"']*|prismarine[^"']*|vec3|minecraft-data|[^"']*\/(minecraft|skills|building|terrain|tools)\/[^"']*)["']/;
  const files = readdirSync(here).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const source = readFileSync(join(here, file), "utf8");
    assert.doesNotMatch(source, forbidden, `${file} must stay domain-free`);
  }
});

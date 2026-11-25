import assert from "node:assert/strict";
import { test } from "node:test";
import type { Logger } from "pino";
import type { BackgroundManagerOptions } from "./background.js";
import { BackgroundManager } from "./background.js";
import type { StockpileSnapshot } from "./maintenance.js";
import { TaskStatus } from "./task.js";
import { Tracer, installTracer, type SpanRecord } from "../trace/span.js";
import type { DevelopmentDiagnostics } from "../skills/develop-land.js";

function harness() {
  let now = 1_000, hasWork = false;
  const logs: Record<string, unknown>[] = [], spans: SpanRecord[] = [];
  const diagnostics: DevelopmentDiagnostics = { plots: { "0,24": { reasons: ["developed_field"] } }, rejected: [] };
  const opts = { bot: {}, state: { timePhase: "day" }, config: {},
    scheduler: { active: null, queued: [], blockedActions: () => [], runWorldAction: async (_owner: unknown, _signal: unknown, fn: () => unknown) => fn() },
    buildBase: { needsAttention: async () => ({ needsWork: false }) },
    developLand: { hasWork: () => hasWork, nextWork: () => null, workDiagnostics: () => diagnostics },
    logger: { warn: () => {}, info: (obj: Record<string, unknown>) => logs.push(obj) } as unknown as Logger,
    now: () => now,
  } as unknown as BackgroundManagerOptions;
  const manager = new BackgroundManager(opts) as unknown as { developWhenIdle(snapshot: StockpileSnapshot): Promise<boolean> };
  const snapshot = { deficits: [], levels: {}, targets: {} } as unknown as StockpileSnapshot;
  return { opts, logs, spans, diagnostics, run: () => manager.developWhenIdle(snapshot),
    advance: (ms: number) => { now += ms; }, hasWork: () => { hasWork = true; } };
}

test("idle notices and trace codes emit once per reason change and at most once a minute", async () => {
  const h = harness();
  const tracer = new Tracer({ runId: "test", flushIntervalMs: 0, sink: { writeSpans: rows => h.spans.push(...rows), addNoops: () => {} } });
  installTracer(tracer);
  try {
    assert.equal(await h.run(), false);
    assert.equal(h.logs[0]!.reasonCode, "scheduler.idle_no_work");
    h.advance(30_000); await h.run(); h.advance(600_000); await h.run();
    assert.equal(h.logs.length, 1, "unchanged reason stays silent even past the rate limit");
    h.diagnostics.plots["16,8"] = { reasons: ["deferred"] };
    await h.run();
    assert.equal(h.logs[1]!.reasonCode, "scheduler.idle_locked_out");
    Object.assign(h.opts.state, { timePhase: "night" });
    await h.run();
    assert.equal(h.logs.length, 2, "rapid reason change waits for rate limit");
    h.advance(60_000); await h.run();
    assert.equal(h.logs[2]!.gate, "night");
    tracer.flush();
    assert.deepEqual(h.spans.map(s => s.reasonCode), ["scheduler.idle_no_work", "scheduler.idle_locked_out", "scheduler.idle_locked_out"]);
    assert.ok(h.spans.every(s => s.status === "ok" && s.taskId === null), "idle is observation, not a failed task");
  } finally { installTracer(null); }
});

test("each early development gate explains its decline", async () => {
  for (const gate of ["disabled", "stockpile_deficit", "night", "thunder", "queue_busy", "develop_cooldown", "has_work_false", "next_work_null", "survey_home_watchdog", "accepts_rejected"]) {
    const h = harness();
    if (gate === "disabled") h.opts.developLand = undefined;
    if (gate === "stockpile_deficit") {
      const internal = h.opts.developLand!;
      // Pass a shortage directly without invoking the rest of the coordinator.
      const manager = new BackgroundManager(h.opts) as unknown as { developWhenIdle(s: StockpileSnapshot): Promise<boolean> };
      await manager.developWhenIdle({ deficits: [{ kind: "wood" }] } as unknown as StockpileSnapshot);
      assert.equal(h.logs[0]!.gate, gate); assert.ok(internal); continue;
    }
    if (gate === "night") Object.assign(h.opts.state, { timePhase: "night" });
    if (gate === "thunder") Object.assign(h.opts.bot, { isRaining: true, thunderState: 1 });
    if (gate === "queue_busy") Object.assign(h.opts.scheduler, { queued: [{ status: TaskStatus.QUEUED }] });
    if (gate === "develop_cooldown") {
      const manager = new BackgroundManager(h.opts) as unknown as { retryAt: Map<string, number>; lastFailedAt: Map<string, number>; developWhenIdle(s: StockpileSnapshot): Promise<boolean> };
      manager.retryAt.set("develop", 99_000); manager.lastFailedAt.set("develop", 1_000);
      await manager.developWhenIdle({ deficits: [] } as unknown as StockpileSnapshot);
      assert.equal(h.logs[0]!.gate, gate); continue;
    }
    if (["next_work_null", "survey_home_watchdog", "accepts_rejected"].includes(gate)) h.hasWork();
    if (gate === "next_work_null") h.diagnostics.rejected.push({ kind: "field", plot: "0,24" });
    if (gate === "survey_home_watchdog") {
      h.opts.developLand!.nextWork = () => ({ kind: "survey_home", plot: "home" });
      h.opts.scheduler.blockedActions = () => [{ action: "go_home", reason: "blocked", retryInSeconds: 20 }];
    }
    if (gate === "accepts_rejected") {
      h.opts.developLand!.nextWork = () => ({ kind: "field", plot: "0,24" });
      h.opts.scheduler.blockedActions = () => [{ action: 'develop_land:{"kind":"field","plot":"0,24"}', reason: "blocked", retryInSeconds: 20 }];
    }
    assert.equal(await h.run(), false);
    assert.equal(h.logs[0]!.gate, gate);
    if (gate === "next_work_null") assert.equal(h.logs[0]!.reasonCode, "scheduler.idle_locked_out");
  }
});

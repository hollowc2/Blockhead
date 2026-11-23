import assert from "node:assert/strict";
import { test } from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { EventBus } from "../events/bus.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import { pathfinderFailure, travelHomeAndWait } from "../minecraft/movement.js";
import { withTravel } from "../skills/reasons.js";
import { installTracer, Tracer, type NoopRecord, type SpanRecord, type TraceSink } from "../trace/span.js";
import { Scheduler } from "./scheduler.js";
import { TaskDispatcher, type TaskDispatcherOptions } from "./task-dispatcher.js";
import { TaskPriority, TaskStatus } from "./task.js";
import { ActionWatchdog } from "./watchdog.js";
import { WorldActionExecutor } from "./world-actions.js";

class MemorySink implements TraceSink {
  spans: SpanRecord[] = [];
  noops: NoopRecord[] = [];
  writeSpans(records: readonly SpanRecord[]): void { this.spans.push(...records); }
  addNoops(records: readonly NoopRecord[]): void { this.noops.push(...records); }
}

/** A flat stone world where every pathfinder goto is rejected with NoPath. */
function walledInBot() {
  return {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" },
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true }, collectBlock: {},
    health: 20, food: 20,
    canSeeBlock: () => false,
    findBlocks: () => [],
    blockAt: (p: Vec3) => {
      const at = p.floored();
      return { name: at.y < 64 ? "stone" : "air", position: at, boundingBox: at.y < 64 ? "block" : "empty" };
    },
    inventory: { items: () => [] },
    setControlState: () => {}, clearControlStates: () => {}, lookAt: async () => {},
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goal: null, isMoving: () => false, goto: async () => { throw new Error("NoPath: No path to the goal!"); } },
  };
}

test("a rejected route home ends a movement span with a specific path code", async () => {
  const sink = new MemorySink();
  const tracer = new Tracer({ runId: "run", sink, flushIntervalMs: 0 });
  installTracer(tracer);
  try {
    const bot = walledInBot();
    const signal = new AbortController().signal;
    const result = await new WorldActionExecutor().run("home", signal, () =>
      travelHomeAndWait(bot as never, { x: 40, y: 64, z: 0, dimension: "overworld" }, { signal, timeoutMs: 500, allowDig: false }));
    assert.equal(result.status, "failed");
    assert.deepEqual(result, { status: "failed", error: "Error: NoPath: No path to the goal!", reason: "path.no_route" });
    tracer.flush();
    const trip = sink.spans.find((s) => s.kind === "movement" && s.name === "travel_home");
    assert.ok(trip, "the trip was traced");
    assert.equal(trip.status, "failed");
    assert.equal(trip.reasonCode, "path.no_route");
    assert.deepEqual(trip.reasonDetail, { error: "Error: NoPath: No path to the goal!" });
    assert.deepEqual((trip.attrs as { goal: unknown }).goal, { x: 40, y: 64, z: 0 });
  } finally { installTracer(null); }
});

test("a go_home that cannot route stores a path code on the task row and its span tree", async () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const tasks = new TasksRepository(db);
  const bus = new EventBus();
  const watchdog = new ActionWatchdog();
  const scheduler = new Scheduler({ bus, tasks, watchdog });
  const sink = new MemorySink();
  const tracer = new Tracer({ runId: "run", sink, flushIntervalMs: 0 });
  installTracer(tracer);
  const bot = { game: { dimension: "overworld" }, entity: { position: new Vec3(0, 64, 0) }, pathfinder: { stop: () => {}, setGoal: () => {} } };
  const dispatcher = new TaskDispatcher({
    bus, scheduler, bot, watchdog,
    state: { self: { dimension: "overworld" }, worldId: null, protectedRegion: null },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as unknown as TaskDispatcherOptions);
  try {
    // The skill itself is stubbed; the settle path (dispatcher → scheduler →
    // SQLite) and the span tree are real.
    (dispatcher as unknown as { runSkill: () => Promise<unknown> }).runSkill = async () =>
      withTravel({ ok: false, status: "failed", errorCode: "PATH_UNREACHABLE", message: "could not reach home: failed", retryable: true }, pathfinderFailure(new Error("NoPath: No path to the goal!")));
    const queued = scheduler.enqueue({ type: "go_home", priority: TaskPriority.FOREGROUND, source: "goal", objective: "go home", parameters: {} });
    const active = scheduler.activateNext();
    assert.equal(active?.id, queued.id);
    await dispatcher.waitForIdle();
    const row = db.sql.prepare("SELECT status, last_error, reason_code, reason_detail_json FROM tasks WHERE id = ?").get(queued.id) as Record<string, string>;
    assert.equal(row.status, TaskStatus.FAILED);
    assert.equal(row.last_error, "could not reach home: failed", "the human message is unchanged");
    assert.equal(row.reason_code, "path.no_route");
    assert.deepEqual(JSON.parse(row.reason_detail_json!), { travelStatus: "failed", error: "Error: NoPath: No path to the goal!", errorCode: "PATH_UNREACHABLE" });
    assert.equal(tasks.get(queued.id)!.reasonCode, "path.no_route", "the repository round-trips the reason");
    tracer.flush();
    const task = sink.spans.find((s) => s.kind === "task")!;
    const skill = sink.spans.find((s) => s.kind === "skill")!;
    assert.equal(task.taskId, queued.id);
    assert.equal(task.status, "failed");
    assert.equal(task.reasonCode, "path.no_route");
    assert.equal(skill.parentSpanId, task.spanId);
    assert.equal(skill.reasonCode, "path.no_route");
  } finally {
    installTracer(null);
    dispatcher.dispose();
  }
});

test("a completed task clears an earlier reason; a watchdog hold records its own", () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const tasks = new TasksRepository(db);
  const watchdog = new ActionWatchdog({ maxFailures: 1 });
  const scheduler = new Scheduler({ bus: new EventBus(), tasks, watchdog });
  const first = scheduler.enqueue({ type: "go_home", priority: TaskPriority.FOREGROUND, source: "goal", objective: "home", parameters: {} });
  scheduler.activateNext();
  scheduler.requeueActive("could not reach home: failed", { code: "path.no_route" });
  assert.equal(tasks.get(first.id)!.reasonCode, "path.no_route");
  scheduler.activateNext();
  scheduler.completeActive();
  assert.equal(tasks.get(first.id)!.reasonCode, undefined);
  watchdog.record("go_home", "failure", false, "could not reach home: failed");
  const held = scheduler.enqueue({ type: "go_home", priority: TaskPriority.FOREGROUND, source: "goal", objective: "home", parameters: {} });
  scheduler.activateNext();
  const row = tasks.get(held.id)!;
  assert.equal(row.status, TaskStatus.BLOCKED);
  assert.equal(row.reasonCode, "watchdog.blocked");
});

test("a requeued slice that keeps making no progress is blocked as scheduler.no_progress with the cause", () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const tasks = new TasksRepository(db);
  const scheduler = new Scheduler({ bus: new EventBus(), tasks });
  const slice = scheduler.enqueue({ type: "build_project_slice", priority: TaskPriority.FOREGROUND, source: "goal", objective: "slice", parameters: {}, executionPolicy: "resumable" });
  for (let i = 0; i < 10 && tasks.get(slice.id)!.status !== TaskStatus.BLOCKED; i++) {
    scheduler.activate(slice.id);
    scheduler.requeueActive("could not reach design anchor: failed", { code: "path.stalled" });
  }
  const row = tasks.get(slice.id)!;
  assert.equal(row.status, TaskStatus.BLOCKED);
  assert.equal(row.reasonCode, "scheduler.no_progress");
  assert.equal(row.reasonDetail?.underlying, "path.stalled");
});

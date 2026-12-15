import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { EventBus } from "../events/bus.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import type { SkillResult } from "../skills/skill-library.js";
import { Scheduler, type TaskSignals } from "./scheduler.js";
import { TaskDispatcher, type TaskDispatcherOptions, deepOwnFill } from "./task-dispatcher.js";
import { TaskPriority, TaskStatus, type Task } from "./task.js";
import { ActionWatchdog } from "./watchdog.js";

function dispatcherHarness(
  t: TestContext,
  collect: (resource: string, signals: TaskSignals) => SkillResult | Promise<SkillResult>,
  stop: () => void | Promise<void>,
) {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const tasks = new TasksRepository(db);
  const watchdog = new ActionWatchdog();
  const scheduler = new Scheduler({ bus, tasks, watchdog });
  const dispatcher = new TaskDispatcher({
    bus, scheduler, watchdog,
    bot: { entity: { position: new Vec3(0, 64, 0) }, game: { dimension: "overworld" }, inventory: { items: () => [] }, health: 20, pvp: { stop } },
    state: { worldId: 1, self: {}, home: null },
    config: {},
    collect: { run: (resource: string, _quantity: number, options: { signals: TaskSignals }) => collect(resource, options.signals) },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  } as unknown as TaskDispatcherOptions);
  t.after(() => { dispatcher.dispose(); db.close(); });
  const enqueue = (resource: string, executionPolicy?: Task["executionPolicy"]): Task => scheduler.enqueue({
    type: "collect_resource", priority: TaskPriority.BACKGROUND, source: "background", objective: `collect ${resource}`,
    parameters: { resource, quantity: 4 }, executionPolicy,
  });
  return { bus, dispatcher, scheduler, tasks, enqueue };
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("a reactivated task starts once its previous execution finishes cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cleanupStarted = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  let activations = 0;
  let runs = 0;
  let stops = 0;
  let firstSignals: TaskSignals | undefined;
  const { bus, dispatcher, scheduler, tasks, enqueue } = dispatcherHarness(t, (_resource, signals) => {
    if (++runs === 1) {
      firstSignals = signals;
      signals.checkpoint({ gathered: 1 });
      return { ok: true, status: "partial", message: "first slice finished" };
    }
    assert.equal(firstSignals?.checkpoint({ gathered: 0 }), false, "a late checkpoint belongs to the previous activation");
    return { ok: true, status: "completed" };
  }, () => {
    if (++stops !== 2) return;
    cleanupStarted.resolve();
    return finishCleanup.promise;
  });
  bus.on("task.activated", () => { activations++; });
  const task = enqueue("oak_log", "resumable");
  scheduler.claim();
  dispatcher.executeTracked(task); // The spawn path can also see this activation.
  await cleanupStarted.promise;
  try {
    t.mock.timers.tick(1);
    assert.equal(activations, 2, "scheduler reactivated the task during cleanup");
    assert.equal(runs, 1, "replacement must wait for cleanup");
  } finally {
    finishCleanup.resolve();
  }
  await dispatcher.waitForIdle();
  assert.equal(runs, 2);
  assert.equal(tasks.get(task.id)?.status, TaskStatus.COMPLETED);
  assert.equal(scheduler.active, null);
});

test("a completed task's timer cannot cancel the next task during cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const finishFirst = Promise.withResolvers<SkillResult>();
  const finishNext = Promise.withResolvers<SkillResult>();
  const cleanupStarted = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const nextStarted = Promise.withResolvers<TaskSignals>();
  let firstSignals: TaskSignals | undefined;
  let stops = 0;
  const { dispatcher, scheduler, tasks, enqueue } = dispatcherHarness(t, (resource, signals) => {
    if (resource === "oak_log") {
      firstSignals = signals;
      return finishFirst.promise;
    }
    nextStarted.resolve(signals);
    return finishNext.promise;
  }, () => {
    if (++stops !== 2) return;
    cleanupStarted.resolve();
    return finishCleanup.promise;
  });
  const first = enqueue("oak_log");
  scheduler.claim();
  await nextTurn();
  assert.ok(firstSignals);
  for (let minute = 0; minute < 9; minute++) {
    t.mock.timers.tick(60_000);
    firstSignals.checkpoint({ gathered: minute });
    await nextTurn();
  }
  t.mock.timers.tick(59_999);
  finishFirst.resolve({ ok: true, status: "completed" });
  await cleanupStarted.promise;
  assert.equal(tasks.get(first.id)?.status, TaskStatus.COMPLETED);
  const next = enqueue("birch_log");
  scheduler.claim();
  const nextSignals = await nextStarted.promise;
  try {
    t.mock.timers.tick(1);
    assert.equal(nextSignals.signal.aborted, false, "the first task's deadline elapsed during the next execution");
  } finally {
    finishCleanup.resolve();
    finishNext.resolve({ ok: true, status: "completed" });
    await dispatcher.waitForIdle();
  }
  assert.equal(tasks.get(next.id)?.status, TaskStatus.COMPLETED);
});

function dispatcher(): TaskDispatcher {
  return new TaskDispatcher({ bus: new EventBus(), scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }) }, buildProjects: { getProject: () => null } } as unknown as TaskDispatcherOptions);
}

const task = (overrides: Partial<Task>): Task => ({
  id: "t1", type: "collect_resource", source: "goal", status: TaskStatus.ACTIVE, priority: TaskPriority.FOREGROUND,
  objective: "x", parameters: {}, createdAt: new Date().toISOString(), attempts: 5, ...overrides,
}) as Task;

test("a build slice that resumed once per material is not abandoned as an interrupted loop", async () => {
  // 16:55 (2026-10-05): the windmill slice resumed after each material it
  // fetched and was abandoned at the fourth hop, then parked by the watchdog.
  const run = (t: Task) => (dispatcher() as unknown as { runSkill(t: Task): Promise<{ message?: string }> }).runSkill(t);
  const slice = await run(task({ type: "build_project_slice", projectId: "windmill", projectPhaseId: "p1" }));
  assert.doesNotMatch(slice.message ?? "", /abandoned/);
  const other = await run(task({ type: "collect_resource", parameters: { resource: "oak_log", quantity: 1 } }));
  assert.match(other.message ?? "", /abandoned after 5 interrupted attempts/, "ordinary autonomous work still backs off");
});

test("land development is never abandoned for being preempted", async () => {
  const d = new TaskDispatcher({ bus: new EventBus(), scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }) } } as unknown as TaskDispatcherOptions);
  const result = await (d as unknown as { runSkill(t: Task): Promise<{ message?: string }> }).runSkill(task({ type: "develop_land", source: "background", priority: TaskPriority.BACKGROUND }));
  assert.doesNotMatch(result.message ?? "", /abandoned/);
});

test("development dispatch preserves planned identity and cancels stale plans without changing watchdog history", async () => {
  let received: any;
  const charges: string[] = [];
  let cancellations = 0, settlements = 0;
  const d = new TaskDispatcher({
    bus: new EventBus(),
    scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }), requestCancel: () => { cancellations++; }, settleInterrupted: () => { settlements++; } },
    developLand: { run: async (options: unknown) => { received = options; return { ok: false, status: "failed", errorCode: "DEVELOPMENT_PLAN_STALE", message: "plot unavailable" }; } },
    watchdog: { record: (...args: unknown[]) => { charges.push(String(args)); } },
  } as unknown as TaskDispatcherOptions);
  const planned = { kind: "tidy", plot: "48,32" };
  const t = task({ type: "develop_land", source: "background", parameters: planned });
  const internals = d as any;
  const result = await internals.runSkill(t);
  assert.deepEqual(received.planned, planned);
  internals.recordOutcome(t, result);
  internals.settleResult(t, result);
  assert.equal(charges.length, 0, "an obsolete plan neither succeeds nor fails a different action");
  assert.equal(cancellations, 1);
  assert.equal(settlements, 1);
  received = undefined;
  const legacy = await internals.runSkill(task({ type: "develop_land", source: "background", parameters: {} }));
  assert.equal(legacy.errorCode, "DEVELOPMENT_PLAN_STALE");
  assert.equal(received, undefined, "unidentified legacy task cannot mutate freshly selected work");
  d.dispose();
});

test("a failure that explains its shortage carries the explanation and announces a blocker", () => {
  const bus = new EventBus();
  const failed: string[] = [];
  const blockers: unknown[] = [];
  bus.on("task.blocker", ({ blocker }) => blockers.push(blocker));
  const d = new TaskDispatcher({
    bus,
    scheduler: { failActive: (message: string) => { failed.push(message); } },
  } as unknown as TaskDispatcherOptions);
  const blocker = { need: { item: "glass", count: 18 }, missing: [{ item: "sand", count: 18, via: "gather" }], canFix: true };
  (d as any).settleResult(task({ type: "craft_item", source: "user" }), { ok: false, status: "failed", errorCode: "INSUFFICIENT_MATERIALS", message: "need 18 more sand and craft mode does not mine", retryable: false, data: { blocker } });
  assert.deepEqual(failed, ["Need 18 glass; missing 18 sand. I can gather it."]);
  assert.deepEqual(blockers, [blocker]);
  d.dispose();
});

test("cobblestone deep under home counts as the bot's own fill; near the surface it stays protected", () => {
  // 2026-12-09 10:14 and 10:25: iron runs stopped at cobblestone 29 blocks
  // under home, refused by the home protection.
  const home = { y: 66 };
  assert.equal(deepOwnFill("cobblestone", 37, home), true);
  assert.equal(deepOwnFill("minecraft:cobbled_deepslate", -10, home), true);
  assert.equal(deepOwnFill("cobblestone", 60, home), false, "the base and its foundations");
  assert.equal(deepOwnFill("stone_bricks", 20, home), false, "only rough fill");
  assert.equal(deepOwnFill("cobblestone", 20, null), false);
});

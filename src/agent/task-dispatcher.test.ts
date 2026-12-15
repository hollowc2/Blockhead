import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Bot } from "mineflayer";
import pino from "pino";
import { Vec3 } from "vec3";
import { EventBus } from "../events/bus.js";
import { BackgroundFailuresRepository } from "../memory/background-failures.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import type { SkillResult } from "../skills/skill-library.js";
import { NightShelterRunner } from "../skills/night-shelter.js";
import { BackgroundManager, type BackgroundManagerOptions } from "./background.js";
import { Scheduler, type TaskSignals } from "./scheduler.js";
import { TaskDispatcher, type TaskDispatcherOptions, deepOwnFill } from "./task-dispatcher.js";
import { TaskPriority, TaskStatus, type NewTask, type Task } from "./task.js";
import { ActionWatchdog, actionFingerprint } from "./watchdog.js";

function dispatcherHarness(
  t: TestContext,
  collect: (resource: string, signals: TaskSignals) => SkillResult | Promise<SkillResult>,
  stop: () => void | Promise<void> = () => {},
  watchdog = new ActionWatchdog(),
) {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const tasks = new TasksRepository(db);
  const scheduler = new Scheduler({ bus, tasks, watchdog });
  const logger = pino({ level: "silent" });
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, game: { dimension: "overworld" }, inventory: { items: () => [] },
    health: 20, food: 20, pvp: { stop }, players: { Owner: { entity: { position: new Vec3(1, 64, 0) } } },
    time: { timeOfDay: 14_000 }, entities: {},
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot;
  const dispatcher = new TaskDispatcher({
    bus, scheduler, watchdog,
    bot, nightShelter: new NightShelterRunner({ bot, logger }),
    state: { worldId: 1, self: {}, home: null },
    config: {},
    collect: { run: (resource: string, _quantity: number, options: { signals: TaskSignals }) => collect(resource, options.signals) },
    logger,
  } as unknown as TaskDispatcherOptions);
  t.after(() => { dispatcher.dispose(); db.close(); });
  const enqueue = (resource: string, executionPolicy?: Task["executionPolicy"], source: Task["source"] = "background"): Task => scheduler.enqueue({
    type: "collect_resource", priority: TaskPriority.BACKGROUND, source, objective: `collect ${resource}`,
    parameters: { resource, quantity: 4 }, executionPolicy,
  });
  return { bus, dispatcher, scheduler, tasks, enqueue, watchdog, backgroundFailures: new BackgroundFailuresRepository(db) };
}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function useClock(t: TestContext): (ms: number) => Promise<void> {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  return async (ms) => { t.mock.timers.tick(ms); await nextTurn(); };
}

/** Model an ordinary skill that responds to cancellation without completing. */
function waitForAbort(_resource: string, { signal }: TaskSignals): Promise<SkillResult> {
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ ok: false, status: "interrupted" }), { once: true });
  });
}

test("a stalled skill that ignores cancellation fails after lease recovery and backs off", async (t) => {
  const advance = useClock(t);
  const watchdog = new ActionWatchdog({ maxFailures: 1, now: () => Date.now() });
  const { bus, dispatcher, scheduler, tasks, enqueue, backgroundFailures } = dispatcherHarness(t, () => new Promise(() => {}), undefined, watchdog);
  const background = new BackgroundManager({
    bus, config: { background: { check_interval_seconds: 3_600 } }, backgroundFailures,
  } as BackgroundManagerOptions);
  background.start();
  t.after(() => background.stop());
  const task = enqueue("oak_log");
  scheduler.claim();
  await nextTurn();
  await advance(5 * 60_000);
  assert.equal(scheduler.worldActionOwner, task.id, "settlement must wait for lease recovery");
  await advance(10_000);
  await dispatcher.waitForIdle();

  const row = tasks.get(task.id);
  assert.equal(row?.status, TaskStatus.FAILED);
  assert.equal(row.reasonCode, "task.stalled");
  assert.match(row.lastError ?? "", /no checkpoint/);
  assert.equal(watchdog.failureCount(actionFingerprint(task.type, task.parameters)), 1);
  assert.match(backgroundFailures.loadAll().find((failure) => failure.action === "resource:oak_log")?.reason ?? "", /no checkpoint/);
  assert.equal(scheduler.worldActionOwner, null);
});

test("a skill that still checkpoints fails with task.timeout at its overall deadline", async (t) => {
  const advance = useClock(t);
  let signals: TaskSignals | undefined;
  const { dispatcher, scheduler, tasks, enqueue, watchdog } = dispatcherHarness(t, (resource, activeSignals) => {
    signals = activeSignals;
    return waitForAbort(resource, activeSignals);
  });
  const task = enqueue("oak_log");
  scheduler.claim();
  await nextTurn();
  assert.ok(signals);
  for (let minute = 0; minute < 9; minute++) {
    await advance(60_000);
    assert.equal(signals.checkpoint({ gathered: minute }), true);
  }
  await advance(60_000);
  await dispatcher.waitForIdle();
  const row = tasks.get(task.id);
  assert.equal(row?.status, TaskStatus.FAILED);
  assert.equal(row.reasonCode, "task.timeout");
  assert.equal(row.reasonDetail?.timeoutMs, 600_000);
  assert.equal(watchdog.failureCount(actionFingerprint(task.type, task.parameters)), 1);
});

test("resumable stalls preserve the checkpoint and eventually stay blocked", async (t) => {
  const advance = useClock(t);
  const watchdog = new ActionWatchdog({ maxFailures: 1, cooldownMs: 60_000, now: () => Date.now() });
  const { dispatcher, scheduler, tasks, enqueue } = dispatcherHarness(t, (resource, signals) => {
    signals.checkpoint({ gathered: 1 });
    return waitForAbort(resource, signals);
  }, undefined, watchdog);
  const task = enqueue("oak_log", "resumable", "user");
  for (let attempt = 1; attempt <= 4; attempt++) {
    scheduler.claim();
    await nextTurn();
    await advance(5 * 60_000);
    await dispatcher.waitForIdle();
    const row = tasks.get(task.id);
    assert.deepEqual(row?.resumeState, { gathered: 1 });
    assert.equal(row?.status, attempt < 4 ? TaskStatus.QUEUED : TaskStatus.BLOCKED);
    assert.equal(row.reasonCode, attempt < 4 ? "task.stalled" : "scheduler.no_progress");
    if (attempt === 4) assert.equal(row.reasonDetail?.underlying, "task.stalled");
  }
  await advance(60_001);
  assert.equal(scheduler.claim(), null, "watchdog expiry cannot revive a durable no-progress block");
  assert.equal(tasks.get(task.id)?.status, TaskStatus.BLOCKED);
});

test("an explicit owner cancel during recovery stays neutral", async (t) => {
  const advance = useClock(t);
  const { dispatcher, scheduler, tasks, enqueue, watchdog } = dispatcherHarness(t, () => new Promise(() => {}));
  const task = enqueue("oak_log", undefined, "user");
  scheduler.claim();
  await nextTurn();
  await advance(5 * 60_000);
  scheduler.cancel(task.id);
  await advance(10_000);
  await dispatcher.waitForIdle();
  const row = tasks.get(task.id);
  assert.equal(row?.status, TaskStatus.CANCELLED);
  assert.equal(row.reasonCode, undefined);
  assert.equal(watchdog.failureCount(actionFingerprint(task.type, task.parameters)), 0);
});

const followTask: NewTask = {
  type: "interrupt", priority: TaskPriority.INTERRUPT, source: "user", objective: "follow me",
  parameters: { tool: "follow_player", player: "Owner" },
};

test("follow reaches its own 30 minute limit and completes", async (t) => {
  const advance = useClock(t);
  const { dispatcher, scheduler, tasks } = dispatcherHarness(t, waitForAbort);
  const task = scheduler.enqueue(followTask);
  scheduler.claim();
  await nextTurn();
  for (let minute = 1; minute <= 30; minute++) {
    await advance(60_000);
    if (minute === 10) assert.equal(tasks.get(task.id)?.status, TaskStatus.ACTIVE);
  }
  await dispatcher.waitForIdle();
  assert.equal(tasks.get(task.id)?.status, TaskStatus.COMPLETED);
});

test("night shelter keeps its longer budget and remains exempt from watchdog blocks", async (t) => {
  const advance = useClock(t);
  const { dispatcher, scheduler, tasks, watchdog } = dispatcherHarness(t, waitForAbort);
  const task = scheduler.enqueue({ type: "night_shelter", priority: TaskPriority.EMERGENCY, source: "maintenance", objective: "wait in a sealed shelter", parameters: {} });
  scheduler.claim();
  await nextTurn();
  for (let minute = 1; minute <= 16; minute++) {
    await advance(60_000);
    if (minute === 11) assert.equal(tasks.get(task.id)?.status, TaskStatus.ACTIVE);
  }
  await advance(2_000); // The shelter's next poll observes the abort.
  await dispatcher.waitForIdle();
  assert.equal(tasks.get(task.id)?.reasonCode, "task.timeout");
  assert.equal(tasks.get(task.id)?.status, TaskStatus.FAILED);
  assert.equal(watchdog.tracks(actionFingerprint(task.type)), false);
});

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

import { workReadiness } from "./work-readiness.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import type { MinecraftConfig } from "../config/schema.js";
import { EventBus } from "../events/bus.js";
import type { BootstrapRunner } from "../skills/bootstrap-survival.js";
import type { CollectResourceRunner } from "../skills/collect-resource.js";
import type { OrganizeStorageRunner } from "../skills/organize-storage.js";
import type { BaseBuilderRunner } from "../skills/base.js";
import type { DecisionMaker } from "../llm/decider.js";
import type { DecisionInput } from "../llm/context.js";
import type { ToolContext } from "../tools/types.js";
import type { NextTaskDecision } from "../llm/schemas.js";
import type { StorageRepository } from "../memory/storage.js";
import { TasksRepository } from "../memory/tasks.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { BackgroundFailuresRepository } from "../memory/background-failures.js";
import type { AgentState } from "./state.js";
import { prioritizeDeficit, type StockpileDeficit, type StockpileManager, type StockpileSnapshot } from "./maintenance.js";
import { Scheduler } from "./scheduler.js";
import { WorkSafetyCoordinator } from "./work-safety.js";
import { TaskPriority, TaskStatus, type NewTask, type Task } from "./task.js";
import { BootstrapStage } from "./bootstrap.js";
import { BackgroundManager, homeChestRepairDeferred, homeLacksBed, ownerLogsDelivered, type BackgroundManagerOptions } from "./background.js";

/**
 * Phase 7.1 regression: a stockpile restore that cannot succeed used to
 * re-enqueue every settled tick (1s apart), announcing the same "Stuck:"
 * line into game chat until the server kicked CobbleBob for spam
 * (`disconnect.spam`). The background loop now stands down a kind within its
 * restore cooldown window with a single standing-by notice, then retries
 * when the window expires. Food is never blocked by bot state: `gather_food`
 * hunts nearby passive mobs even at low health, so the manager's re-runs are
 * how the bot notices the world changed (an animal wandered near, a player
 * fed it).
 */

/** The Phase 8 crisis fixture used by every harness: food floor breached. */
function foodCrisis(): StockpileDeficit {
  return { kind: "food", target: 64, current: 0, deficit: 64 };
}

/** A just-failed background food restore, as `task.failed` carries it. */
function failedFoodTask(): Task {
  return {
    id: "fail-food-1",
    type: "stockpile_maintenance",
    priority: TaskPriority.MAINTENANCE,
    source: "background",
    objective: "Restore food stockpile to 64",
    parameters: { kind: "food", target: 64, current: 0, deficit: 64 },
    status: TaskStatus.FAILED,
    createdAt: new Date().toISOString(),
    lastError: "only 0/4 food found nearby",
  };
}

/** A just-failed director build, as `task.failed` carries it. */
function failedDirectorBuildTask(): Task {
  return {
    id: "fail-dir-build-1",
    type: "build_base",
    priority: TaskPriority.BACKGROUND,
    source: "director",
    objective: "Build the base structure at home.",
    parameters: {},
    status: TaskStatus.FAILED,
    createdAt: new Date().toISOString(),
    lastError: "walls burned down",
  };
}

/** A successfully completed director build, as `task.completed` carries it. */
function completedDirectorBuildTask(): Task {
  return {
    id: "ok-dir-build-1",
    type: "build_base",
    priority: TaskPriority.BACKGROUND,
    source: "director",
    objective: "Build the base structure at home.",
    parameters: {},
    status: TaskStatus.COMPLETED,
    createdAt: new Date().toISOString(),
  };
}

interface Harness {
  manager: BackgroundManager;
  bus: EventBus;
  /** Maintenance stub: what the crisis/shortage gates return this tick. */
  crisis: StockpileDeficit | null;
  shortage: StockpileDeficit | null;
  /** Maintenance stubs for what the manager actually issued. */
  issued: Array<{ kind: string; preempt: boolean }>;
  /** `logger.warn` payloads (standing-by notices carry `kind`). */
  warns: Array<Record<string, unknown>>;
  /** Death-loop brake flag the manager's `inDeathLoop` getter reads. */
  loop: boolean;
  /** Background tasks the manager was asked to cancel this tick. */
  cancelled: string[];
  /** Queued tasks the scheduler reports (the manager prunes stale `background` ones). */
  queued: Task[];
  /** What the director stub returns this tick. */
  directorResult: NextTaskDecision;
  /** True makes the director stub throw (model down). */
  directorFails: boolean;
  /** Durable cooldown repository shared across manager recreations. */
  backgroundFailures: BackgroundFailuresRepository;
  /** Manager options, used by restart regression tests. */
  options: BackgroundManagerOptions;
  /** When set, the director stub awaits it before returning (single-flight tests). */
  decisionGate: Promise<void> | null;
  /** How many times the director stub was consulted. */
  decisionCount: number;
  /** The situation digest handed to the director on the last consultation. */
  lastSituation: string | null;
  /** Tasks the manager asked the scheduler to enqueue (director choices). */
  enqueued: Array<Task>;
  /** Whether the organize-storage probe reports work this tick. */
  organizeNeedsWork: boolean;
  /** Whether the base-structure probe reports work this tick. */
  buildNeedsWork: boolean;
  /** The live config object; tests mutate `background` keys to drive cadence. */
  config: MinecraftConfig;
  advance(ms: number): void;
}

function newHarness(health: number, food: number): Harness {
  let now = 1_000_000;
  const bot = {
    entity: {},
    health,
    food,
    // No chests anywhere: findHomeChest's scan comes up empty, so the idle
    // loop's storage-repair probe takes its stub restore path every tick.
    findBlocks: () => [],
  } as unknown as Bot;
  const bus = new EventBus();
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const backgroundFailures = new BackgroundFailuresRepository(db);
  const warns: Array<Record<string, unknown>> = [];
  const logger = {
    info: () => {},
    warn: (obj: Record<string, unknown>, _msg: string) => {
      warns.push(obj);
    },
    error: () => {},
  } as unknown as Logger;

  const config = {
    background: {
      restore_cooldown_seconds: 60,
      announce_throttle_seconds: 30,
      // The director is enabled; the interval starts at 0 so tests drive
      // cadence directly, then raise it where the throttle is the target.
      llm_decisions: true,
      llm_decision_interval_seconds: 0,
    },
  } as unknown as MinecraftConfig;

  const state: Harness = {
    manager: undefined!,
    backgroundFailures,
    options: undefined!,
    bus,
    crisis: foodCrisis(),
    shortage: null,
    issued: [],
    warns,
    loop: false,
    cancelled: [],
    queued: [],
    directorResult: { task: { type: "wait" } },
    directorFails: false,
    decisionGate: null,
    decisionCount: 0,
    enqueued: [],
    lastSituation: null,
    organizeNeedsWork: false,
    buildNeedsWork: false,
    config,
    advance: (ms: number) => {
      now += ms;
    },
  };

  const options: BackgroundManagerOptions = {
    bot,
    state: { worldId: null, home: null } as unknown as AgentState,
    config,
    bus,
    scheduler: {
      queued: state.queued,
      active: null,
      cancel: (id: string) => {
        state.cancelled.push(id);
      },
      enqueue: (input: NewTask): Task => {
        const task = {
          ...input,
          id: `task-${state.enqueued.length + 1}`,
          status: TaskStatus.QUEUED,
          createdAt: new Date().toISOString(),
        } as Task;
        state.enqueued.push(task);
        state.queued.push(task);
        return task;
      },
      // No dispatch in the harness: claimed tasks stay queued and get pruned
      // by the next tick's stale-task sweep, like unclaimed work in the real
      // loop. Assertions read `enqueued`/`issued`, never the claim result.
      claim: () => null,
      // Anti-loop watchdog: no watchdog wired in tests, so nothing is blocked.
      blockedActions: () => [],
    } as unknown as Scheduler,
    maintenance: {
      isBusy: () => false,
      check: async (): Promise<StockpileSnapshot> => ({
        levels: { wood: 0, food: 0, fuel: 0, torches: 0 },
        targets: { wood: 64, food: 64, fuel: 64, torches: 64 },
        deficits: [foodCrisis()],
      }),
      crisisDeficit: () => state.crisis,
      prioritize: () => state.shortage,
      runMaintenance: (deficit: StockpileDeficit, options: { preempt?: boolean } = {}) => {
        state.issued.push({ kind: deficit.kind, preempt: options.preempt === true });
      },
    } as unknown as StockpileManager,
    collect: {} as unknown as CollectResourceRunner,
    decider: {
      decideNextTask: async (
        _input: DecisionInput,
        _ctx: ToolContext,
        situation: string,
      ): Promise<NextTaskDecision> => {
        state.decisionCount++;
        state.lastSituation = situation;
        if (state.decisionGate !== null) await state.decisionGate;
        if (state.directorFails) throw new Error("llm unreachable");
        return state.directorResult;
      },
    } as unknown as DecisionMaker,
    bootstrap: {
      completedStage: BootstrapStage.NORMAL_OPERATION,
      restoreHomeChest: async (): Promise<{ ok: true; message: string }> => ({ ok: true, message: "test chest" }),
    } as unknown as BootstrapRunner,
    organizeStorage: {
      isRunning: false,
      needsAttention: async () => ({
        needsWork: state.organizeNeedsWork,
        reason: state.organizeNeedsWork ? "chests full" : "none",
      }),
    } as unknown as OrganizeStorageRunner,
    buildBase: {
      isRunning: false,
      needsAttention: async () => ({
        needsWork: state.buildNeedsWork,
        reason: state.buildNeedsWork ? "walls missing" : null,
      }),
    } as unknown as BaseBuilderRunner,
    storage: {} as unknown as StorageRepository,
    tasks: {} as unknown as TasksRepository,
    backgroundFailures,
    logger,
    now: () => now,
    inDeathLoop: () => state.loop,
  };

  state.options = options;
  state.manager = new BackgroundManager(options);
  state.manager.start();
  return state;
}

test("a tick before login (bot.entity still undefined) starts no work", async () => {
  // Eval runs under load: the background tick claimed the queued go_home
  // before login and it failed "could not reach home: not_ready".
  const h = newHarness(20, 19);
  (h.options.bot as unknown as { entity: unknown }).entity = undefined;
  await h.manager.tick();
  assert.deepEqual(h.issued, []);
  assert.deepEqual(h.enqueued, []);
});

test("a stuck food crisis re-enqueues at most once per cooldown window and retries after expiry", async () => {
  const h = newHarness(20, 19); // health fine: hunting is not blocked by state

  // Actionable crisis: preempts immediately.
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "food", preempt: true }]);

  // The restore fails; the `task.failed` bus event records it.
  h.bus.emit("task.failed", { task: failedFoodTask() });

  // Inside the window: no re-enqueue, exactly one standing-by notice.
  h.advance(1_000);
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "food", preempt: true }]);
  assert.equal(h.warns.filter((w) => w.kind === "food").length, 1);

  // Further ticks stay silent — no per-tick notice while the block holds.
  h.advance(1_000);
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "food", preempt: true }]);
  assert.equal(h.warns.filter((w) => w.kind === "food").length, 1, "no per-tick re-notice");

  // Window expired: the kind is retried without any restart (acceptance
  // "starts after the cooldown expiry without a restart").
  h.advance(59_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 2);
  assert.deepEqual(h.issued[1], { kind: "food", preempt: true });

  h.manager.stop();
});

test("repeated restore failures back off exponentially and a success resets the streak", async () => {
  const h = newHarness(20, 19);
  await h.manager.tick();
  assert.equal(h.issued.length, 1);

  // First failure: 60s. Second consecutive failure: 120s.
  h.bus.emit("task.failed", { task: failedFoodTask() });
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 2, "first retry after the base cooldown");
  h.bus.emit("task.failed", { task: failedFoodTask() });
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 2, "second failure doubles the cooldown");
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 3, "retried once the doubled cooldown expires");

  // A completed restore resets the streak back to the base cooldown.
  h.bus.emit("task.completed", { task: { ...failedFoodTask(), status: TaskStatus.COMPLETED } });
  h.bus.emit("task.failed", { task: failedFoodTask() });
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 4, "streak reset: base cooldown again");

  h.manager.stop();
});

test("a food crisis is attempted even at unregenerable low health, then stands down into the cooldown", async () => {
  // The evidenced world state: health 2.8/20, hunger 17/20 (< regen 18).
  const h = newHarness(2.8, 17);

  // The crisis launches immediately: the skill itself kills nearby passive
  // mobs at low health (they cannot fight back, and their meat is the only
  // recovery a starving bot can reach), so the manager no longer blocks.
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "food", preempt: true }]);

  // The restore fails; the `task.failed` bus event records it.
  h.bus.emit("task.failed", { task: failedFoodTask() });

  // Inside the cooldown window: no re-enqueue, exactly one standing-by notice.
  h.advance(1_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 1, "food stands down inside the cooldown window");
  assert.equal(h.warns.filter((w) => w.kind === "food").length, 1);

  // Window expired: the kind is retried even though health never changed —
  // a re-run is how the bot learns an animal wandered within reach.
  h.advance(59_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 2);
  assert.deepEqual(h.issued[1], { kind: "food", preempt: true });

  h.manager.stop();
});

test("directed stockpile restores honor the per-kind failure cooldown", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "stockpile_maintenance", kind: "food" } };

  // The LLM director picks the food restore; it runs at BACKGROUND priority.
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.deepEqual(h.issued, [{ kind: "food", preempt: false }]);

  // The restore fails; the `task.failed` bus event records it.
  h.bus.emit("task.failed", { task: failedFoodTask() });

  // Inside the window the director is consulted but its pick is vetoed —
  // no re-enqueue, exactly one standing-by notice.
  h.advance(1_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 2, "the director is still consulted");
  assert.equal(h.issued.length, 1, "directed restore stands down inside the cooldown window");
  assert.equal(h.warns.filter((w) => w.kind === "food").length, 1);

  // Window expired: the same directed decision runs again.
  h.advance(59_000);
  await h.manager.tick();
  assert.equal(h.issued.length, 2);
  assert.deepEqual(h.issued[1], { kind: "food", preempt: false });

  h.manager.stop();
});

test("a failed director task is recorded and suppresses the same directed pick during cooldown", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "build_base" } };

  // The directed build runs once, sourced from the director.
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.source, "director");

  // A director-sourced failure lands in the same per-kind cooldown as a
  // background-sourced one: the tracking must not skip `director` tasks.
  h.bus.emit("task.failed", { task: failedDirectorBuildTask() });

  // Inside the window the same directed pick is vetoed — one standing-by
  // notice, no re-enqueue — and the digest handed to the director lists the
  // failure.
  h.advance(1_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 2, "the director is still consulted");
  assert.equal(h.enqueued.filter(task => task.type === "build_base").length, 1, "directed build stands down inside the cooldown window");
  assert.equal(h.enqueued.at(-1)?.type, "upgrade_equipment", "other feasible work continues during the build cooldown");
  assert.equal(h.warns.filter((w) => w.kind === "build").length, 1);
  assert.match(h.lastSituation ?? "", /Recent failures: build restore failed \(walls burned down\)/);

  // Window expired: the same directed pick runs again.
  h.advance(59_000);
  await h.manager.tick();
  assert.equal(h.enqueued.filter(task => task.type === "build_base").length, 2);
  assert.equal(h.enqueued.at(-1)!.type, "build_base");

  h.manager.stop();
});

test("a successful director task is not marked failed and stays immediately re-pickable", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "build_base" } };

  // The directed build runs and completes successfully.
  await h.manager.tick();
  assert.equal(h.enqueued.length, 1);
  h.bus.emit("task.completed", { task: completedDirectorBuildTask() });

  // The same directed pick runs again immediately: a completion must never
  // put the task into the failure cooldown — no notice, no digest entry.
  await h.manager.tick();
  assert.equal(h.enqueued.length, 2);
  assert.equal(h.warns.filter((w) => w.kind === "build").length, 0, "no standing-by notice after success");
  assert.doesNotMatch(h.lastSituation ?? "", /Recent failures/, "no recent failure recorded after success");

  h.manager.stop();
});

test("the LLM director maps choices to background tasks and honors wait", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = {
    task: { type: "collect_resource", resource: "iron_ore", quantity: 12 },
    rationale: "Stockpiles are fine; iron is the next useful goal.",
  };
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.length, 1);
  const task = h.enqueued[0]!;
  assert.equal(task.type, "collect_resource");
  assert.equal(task.priority, TaskPriority.BACKGROUND);
  assert.equal(task.source, "director");
  assert.deepEqual(task.parameters, { resource: "iron_ore", quantity: 12 });

  // "wait": nothing enqueued and no deterministic ladder work either — the
  // decision is the plan.
  h.directorResult = { task: { type: "wait" } };
  h.enqueued.length = 0;
  h.issued.length = 0;
  await h.manager.tick();
  assert.equal(h.decisionCount, 2);
  assert.equal(h.enqueued.length, 0);
  assert.equal(h.issued.length, 0);

  h.manager.stop();
});

test("a blocked user build left in the queue does not silence the director", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.queued.push({
    id: "blocked-build",
    type: "build_project_slice",
    priority: TaskPriority.FOREGROUND,
    source: "user",
    status: TaskStatus.BLOCKED,
    lastError: "design blocked at 68,99,53 by birch_log",
  } as unknown as Task);
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  // Durable blocks are not pruned: the owner decides what to do with the build.
  assert.ok(!h.cancelled.includes("blocked-build"));
  h.manager.stop();
});

test("the director consults the LLM at most once per interval and then stands by", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  // A pick that does work: after a "wait" with nothing changed the model is
  // not re-asked at all (see the unchanged-inputs tests below).
  h.directorResult = { task: { type: "collect_resource", resource: "iron_ore", quantity: 12 } };

  await h.manager.tick();
  assert.equal(h.decisionCount, 1);

  h.advance(10_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 1, "inside the window the loop stands by without a new decision");

  h.advance(50_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 2, "after the window expires a fresh decision runs");

  h.manager.stop();
});

test("a director failure falls back to the deterministic ladder", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = foodCrisis();
  h.directorFails = true;
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.deepEqual(h.issued, [{ kind: "food", preempt: false }]);

  // No shortage but storage work: the ladder still organizes storage, so a
  // dead LLM never stalls the bot.
  h.shortage = null;
  h.organizeNeedsWork = true;
  h.issued.length = 0;
  await h.manager.tick();
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.type, "organize_storage");
  assert.equal(h.enqueued[0]!.source, "background");

  h.manager.stop();
});

test("a missing base structure runs the build before storage expansion", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorFails = true;
  h.buildNeedsWork = true;
  h.organizeNeedsWork = true; // storage also wants work; the shed wins

  await h.manager.tick();
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.type, "build_base");
  assert.equal(h.enqueued[0]!.priority, TaskPriority.BACKGROUND);
  assert.equal(h.enqueued[0]!.source, "background");

  h.manager.stop();
});

test("the director can direct a base build", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "build_base" } };

  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.type, "build_base");
  assert.equal(h.enqueued[0]!.source, "director");

  h.manager.stop();
});

test("the situation digest tells the director whether the base structure is incomplete", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "wait" } };
  // With the house-first step off, the director decides.
  standDownBuild(h);

  h.buildNeedsWork = true;
  await h.manager.tick();
  assert.match(h.lastSituation ?? "", /Base structure: incomplete \(walls missing\)\./);

  h.buildNeedsWork = false;
  await h.manager.tick();
  assert.match(h.lastSituation ?? "", /Base structure: complete\./);

  h.manager.stop();
});

test("the death-loop brake stands the loop down and prunes stale background work", async () => {
  const h = newHarness(20, 19);
  h.loop = true;
  h.queued.push({
    id: "stale-food",
    type: "stockpile_maintenance",
    priority: TaskPriority.MAINTENANCE,
    source: "background",
    objective: "Restore food stockpile to 64",
    parameters: { kind: "food" },
    status: TaskStatus.QUEUED,
    createdAt: new Date().toISOString(),
  });
  h.queued.push({
    id: "paused-food",
    type: "stockpile_maintenance",
    priority: TaskPriority.MAINTENANCE,
    source: "background",
    objective: "Resume food restore from checkpoint",
    parameters: { kind: "food" },
    status: TaskStatus.PAUSED,
    createdAt: new Date().toISOString(),
  });

  // A looming food crisis is NOT restored while the bot is dying at a kill
  // zone: the wandering hunt would feed the loop. Stale background work is
  // still pruned so it cannot run behind the brake.
  await h.manager.tick();
  assert.deepEqual(h.issued, [], "no restore while the death-loop brake holds");
  assert.deepEqual(h.cancelled, ["stale-food"]);
  assert.equal(h.queued.some((task) => task.id === "paused-food"), true, "paused work is retained");

  // The brake lifting restores normal operation: next tick acts again.
  h.loop = false;
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "food", preempt: true }]);

  h.manager.stop();
});

/**
 * The settle-event director kick is a real 1s `setTimeout` in the manager.
 * These tests replace the clock with node:test mock timers so the wiring
 * (event -> one pending kick -> decision-eligible pass) is exercised end to
 * end instead of poking internals. The harness's own `now`/`advance` clock
 * is separate and untouched, so the decision-interval gate stays real.
 */
const flushMacrotasks = async (): Promise<void> => {
  // The kicked pass awaits a few already-resolved stubs; each flush drains
  // the microtask chain plus one macrotask, which is enough to settle it.
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

test("background failure cooldown survives manager recreation", async () => {
  const h = newHarness(20, 19);
  await h.manager.tick();
  h.bus.emit("task.failed", { task: failedFoodTask() });
  h.manager.stop();

  const restored = new BackgroundManager(h.options);
  restored.start();
  h.manager = restored;
  h.advance(1_000);
  await restored.tick();
  assert.equal(h.issued.length, 1, "rehydrated cooldown suppresses the immediate retry");
  assert.equal(h.warns.filter((w) => w.kind === "food").length, 1);

  h.advance(59_000);
  await restored.tick();
  assert.equal(h.issued.length, 2, "retry becomes eligible after persisted expiry");
  assert.deepEqual(h.backgroundFailures.loadAll(), [], "expired cooldown is removed");
  restored.stop();
});

test("a task completion schedules a fresh LLM decision inside the decision interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  h.directorResult = { task: { type: "build_base" } };

  // First decision arms the interval gate.
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.length, 1);

  // Without an event, the loop stands by inside the window...
  h.advance(10_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 1, "plain ticks stay gated inside the interval");

  // ...until a task completes: the settle event kicks a fresh decision
  // within the window instead of waiting for the interval to expire.
  h.bus.emit("task.completed", { task: completedDirectorBuildTask() });
  t.mock.timers.tick(1_000);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 2, "completion triggers a decision despite the interval");
  assert.equal(h.enqueued.length, 2, "the fresh decision enqueued new work");

  h.manager.stop();
  t.mock.timers.reset();
});

test("a task failure schedules a fresh LLM decision inside the decision interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  h.directorResult = { task: { type: "build_base" } };

  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.length, 1);

  // The directed build fails; the settle event records it and kicks a fresh
  // decision. The failure is visible in the digest the fresh decision sees.
  h.bus.emit("task.failed", { task: failedDirectorBuildTask() });
  t.mock.timers.tick(1_000);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 2, "failure triggers a decision despite the interval");
  assert.match(h.lastSituation ?? "", /Recent failures: build restore failed \(walls burned down\)/);

  h.manager.stop();
  t.mock.timers.reset();
});

test("only one LLM decision runs at a time; a settle event during a decision re-checks once after", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  let release!: () => void;
  h.decisionGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  // A settle event starts a decision that blocks on the gate.
  h.bus.emit("task.completed", { task: completedDirectorBuildTask() });
  t.mock.timers.tick(1_000);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 1, "the first decision started");

  // A second settle arrives while the decision is in flight: no concurrent
  // decision call is made — the kick is retained, never stacked.
  h.bus.emit("task.completed", { task: completedDirectorBuildTask() });
  t.mock.timers.tick(2_000);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 1, "no second decision while one is in flight");

  // The in-flight decision finishes; the retained kick re-checks exactly
  // once, sequentially.
  release();
  await flushMacrotasks();
  assert.equal(h.decisionCount, 2, "the retained kick re-decides after the in-flight decision");

  h.manager.stop();
  t.mock.timers.reset();
});

test("repeated settle events coalesce into one decision and never duplicate concurrent calls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;

  // Decide once; the interval gate now stands plain ticks down.
  await h.manager.tick();
  assert.equal(h.decisionCount, 1);

  // A burst of five completions collapses into ONE pending kick — and the
  // kick does not fire before its delay elapses.
  for (let i = 0; i < 5; i++) {
    h.bus.emit("task.completed", { task: completedDirectorBuildTask() });
  }
  t.mock.timers.tick(999);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 1, "kick not fired before its delay elapses");

  t.mock.timers.tick(1);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 2, "one kick -> exactly one fresh decision for the burst");

  // A later burst gets its own single decision.
  for (let i = 0; i < 5; i++) {
    h.bus.emit("task.completed", { task: completedDirectorBuildTask() });
  }
  t.mock.timers.tick(1_000);
  await flushMacrotasks();
  assert.equal(h.decisionCount, 3, "each burst yields exactly one decision");

  h.manager.stop();
  t.mock.timers.reset();
});

test("a shortage on cooldown hands the ladder to the next kind", async () => {
  // 22:21-23:12: fuel restores failed on a wedged furnace and, on cooldown,
  // stopped the ladder; wood (50/64) and torches (4/64) were never restored.
  const h = newHarness(20, 20);
  h.crisis = null;
  h.directorFails = true;
  const fuel: StockpileDeficit = { kind: "fuel", target: 64, current: 55, deficit: 9 };
  const wood: StockpileDeficit = { kind: "wood", target: 64, current: 50, deficit: 14 };
  const maintenance = h.options.maintenance as unknown as { check: () => Promise<StockpileSnapshot>; prioritize: (snap: StockpileSnapshot) => StockpileDeficit | null };
  maintenance.check = async () => ({ levels: { wood: 50, food: 64, fuel: 55, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [fuel, wood] });
  maintenance.prioritize = (snap) => prioritizeDeficit(snap.deficits);
  h.bus.emit("task.failed", { task: { ...failedFoodTask(), id: "fail-fuel-1", parameters: { ...fuel }, objective: "Restore fuel stockpile to 64", priority: TaskPriority.BACKGROUND } });
  await h.manager.tick();
  assert.deepEqual(h.issued, [{ kind: "wood", preempt: false }]);
  h.manager.stop();
});

test("free time with every stockpile at target develops the land; a shortage does not", async () => {
  // Owner request 2026-10-05: keep developing the land when there is
  // nothing else to do. The director only ever chose "wait".
  const h = newHarness(20, 20);
  h.crisis = null;
  let developWork = true;
  (h.options as { developLand?: { hasWork(): boolean } }).developLand = { hasWork: () => developWork };
  (h.options.state as { timePhase?: string }).timePhase = "day";
  const maintenance = h.options.maintenance as unknown as { check: () => Promise<StockpileSnapshot> };
  const full: StockpileSnapshot = { levels: { wood: 64, food: 64, fuel: 64, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] };
  maintenance.check = async () => full;
  await h.manager.tick();
  assert.deepEqual(h.enqueued.map((t) => t.type), ["develop_land"]);

  h.enqueued.length = 0;
  h.queued.length = 0;
  h.buildNeedsWork = true;
  await h.manager.tick();
  assert.deepEqual(h.enqueued.map((t) => t.type), ["build_base"], "the base comes before new fields");

  h.enqueued.length = 0;
  h.queued.length = 0;
  h.buildNeedsWork = false;
  maintenance.check = async () => ({ ...full, levels: { ...full.levels, wood: 10 }, deficits: [{ kind: "wood", target: 64, current: 10, deficit: 54 }] });
  developWork = true;
  await h.manager.tick();
  assert.ok(!h.enqueued.some((t) => t.type === "develop_land"), "restocking comes first");

  // 2026-10-06 00:32: the wood restore failed (no oak left near home) and,
  // on cooldown, kept development off; the bot stood idle in daylight.
  h.bus.emit("task.failed", { task: { ...failedFoodTask(), id: "fail-wood-1", parameters: { kind: "wood", target: 64, current: 10, deficit: 54 }, objective: "Restore wood stockpile to 64", priority: TaskPriority.BACKGROUND } });
  h.enqueued.length = 0;
  h.queued.length = 0;
  await h.manager.tick();
  assert.ok(h.enqueued.some((t) => t.type === "develop_land"), "a shortage on cooldown does not stop development");
  h.manager.stop();
});

test("a queued build-project slice is never pruned as stale goal work", async () => {
  const h = newHarness(20, 20);
  h.crisis = null;
  const slice = { id: "slice-1", type: "build_project_slice", source: "goal", status: TaskStatus.QUEUED, projectId: "village-1", priority: TaskPriority.FOREGROUND, objective: "Build", parameters: {}, createdAt: new Date().toISOString() } as Task;
  const stale = { id: "stale-1", type: "ensure_item", source: "goal", status: TaskStatus.QUEUED, priority: TaskPriority.BACKGROUND, objective: "x", parameters: {}, createdAt: new Date().toISOString() } as Task;
  h.queued.push(slice, stale);
  await h.manager.tick();
  assert.ok(h.cancelled.includes("stale-1"));
  assert.ok(!h.cancelled.includes("slice-1"), "the build's slice survives");
  h.manager.stop();
});

test("the goal layer backs off after deaths: no new expedition, and a deadly goal is given up", async () => {
  // 18:54-19:27 (2026-10-05): four deaths on iron trips for the mining-
  // expedition goal; every respawn was sent straight back underground.
  const h = newHarness(20, 20);
  h.crisis = null;
  const full: StockpileSnapshot = { levels: { wood: 64, food: 64, fuel: 64, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] };
  (h.options.maintenance as unknown as { check: () => Promise<StockpileSnapshot> }).check = async () => full;
  (h.options.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "bread", count: 6 }, { name: "cobblestone", count: 32 }, ...["stone_sword", "stone_axe", "wooden_pickaxe"].map(name => ({ name, count: 1 }))] };
  let active: { id: string; createdAt: string; successCriteria: unknown[] } | null = null;
  const started: string[] = [];
  const cancelled: string[] = [];
  (h.options as { goals?: unknown }).goals = {
    active: () => active,
    start: (input: { description: string }) => { started.push(input.description); return null; },
    cancel: (reason: string) => { cancelled.push(reason); active = null; return null; },
    complete: () => null,
  };
  const now = 1_000_000;
  let deaths: number[] = [now - 10 * 60_000];
  (h.options as { recentDeathTimes?: () => number[] }).recentDeathTimes = () => deaths;
  await h.manager.tick();
  assert.deepEqual(started, [], "no expedition 10 minutes after a death");

  active = { id: "g1", createdAt: new Date(Date.now() - 30 * 60_000).toISOString(), successCriteria: [{ kind: "inventory", item: "iron_pickaxe", min: 1 }] };
  deaths = [Date.now() - 60_000, Date.now() - 5 * 60_000];
  await h.manager.tick();
  assert.equal(cancelled.length, 1);
  assert.match(cancelled[0]!, /2 deaths/);

  // One death while a goal is active: the goal waits out the pause instead
  // of sending the respawned bot straight back (2026-10-06 02:50 shot on the
  // way to underwater iron; 02:53 sent again; 02:54 drowned).
  let goalSteps = 0;
  (h.options.decider as unknown as { decideGoalAction: () => Promise<unknown> }).decideGoalAction = async () => { goalSteps++; return { action: { type: "wait" }, rationale: "test" }; };
  active = { id: "g2", createdAt: new Date(Date.now() - 30 * 60_000).toISOString(), successCriteria: [{ kind: "inventory", item: "iron_pickaxe", min: 1 }] };
  cancelled.length = 0;
  h.advance(5 * 60_000);
  deaths = [h.options.now!() - 3 * 60_000];
  const directorBefore = h.decisionCount;
  await h.manager.tick();
  assert.equal(goalSteps, 0, "no goal step three minutes after a death");
  assert.deepEqual(cancelled, [], "one death does not give the goal up");
  assert.equal(h.decisionCount, directorBefore + 1, "the paused goal leaves the tick to the rest of the ladder");
  active = null;

  // Past the 1-hour pause, two deaths in the last few hours still keep the
  // expedition off (the pause ran out at 20:27 and it died again at 20:30).
  started.length = 0;
  deaths = [now - 70 * 60_000, now - 120 * 60_000];
  h.advance(10 * 60 * 60_000);
  deaths = [h.options.now!() - 70 * 60_000, h.options.now!() - 120 * 60_000];
  await h.manager.tick();
  assert.deepEqual(started, [], "two deaths in six hours");
  h.manager.stop();
});


test("a goal's stockpile step restores toward the goal threshold, and a met one is not dispatched", async () => {
  // 2026-10-24: "torches stockpile >= 128" with 66 torches. The bare {kind}
  // step replanned to a zero deficit, settled instantly, and the goal chose
  // it again every 4 seconds for 17 hours.
  const h = newHarness(20, 20);
  h.crisis = null;
  let levels = { wood: 64, food: 64, fuel: 64, torches: 66 };
  (h.options.maintenance as unknown as { check: () => Promise<StockpileSnapshot> }).check = async () =>
    ({ levels, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] });
  const standing: Array<string | undefined> = [];
  const active = { id: "g1", description: "Light up the mines", source: "owner", createdAt: new Date(0).toISOString(), currentStep: null, recentResults: [], successCriteria: [{ kind: "stockpile", stockpile: "torches", min: 128 }] };
  (h.options as { goals?: unknown }).goals = {
    active: () => active,
    complete: () => null,
    setCurrentStep: () => undefined,
    recordStandingBy: (_action: string, message?: string) => { standing.push(message); },
  };
  (h.options.decider as unknown as { decideGoalAction: () => Promise<unknown> }).decideGoalAction =
    async () => ({ action: { type: "stockpile_maintenance", kind: "torches" }, rationale: "test" });

  await h.manager.tick(true);
  const step = h.enqueued.find((task) => task.type === "stockpile_maintenance");
  assert.ok(step, "goal step enqueued");
  assert.deepEqual(
    { target: step.parameters.target, current: step.parameters.current, deficit: step.parameters.deficit },
    { target: 128, current: 66, deficit: 62 },
  );

  h.enqueued.length = 0;
  h.queued.length = 0;
  active.successCriteria = [{ kind: "stockpile", stockpile: "torches", min: 60 }, { kind: "stockpile", stockpile: "food", min: 100 }];
  levels = { ...levels, torches: 70 };
  await h.manager.tick(true);
  assert.equal(h.enqueued.filter((task) => task.type === "stockpile_maintenance").length, 0, "no no-op step dispatched");
  assert.match(standing.at(-1) ?? "", /torches already at 70 \(target 64\)/);
  h.manager.stop();
});

/** A goal-layer harness: a full stockpile, a stub goal manager over `active`, and a scripted goal decider. */
function goalHarness(active: Record<string, unknown>, action: Record<string, unknown>) {
  const h = newHarness(20, 20);
  h.crisis = null;
  const full: StockpileSnapshot = { levels: { wood: 64, food: 64, fuel: 64, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] };
  (h.options.maintenance as unknown as { check: () => Promise<StockpileSnapshot> }).check = async () => full;
  const log = { completed: [] as string[], blocked: [] as string[], notes: [] as Array<{ action: string; outcome: string; message?: string }>, criteria: [] as unknown[] };
  const goal = { id: "g1", description: "Test goal", source: "owner", createdAt: new Date(0).toISOString(), currentStep: null, recentResults: [], successCriteria: [], ...active };
  (h.options as { goals?: unknown }).goals = {
    active: () => goal,
    complete: (note: string) => { log.completed.push(note); return null; },
    block: (reason: string) => { log.blocked.push(reason); return null; },
    cancel: () => null,
    setCurrentStep: () => undefined,
    recordStandingBy: () => undefined,
    recordNote: (a: string, outcome: string, message?: string) => { log.notes.push({ action: a, outcome, message }); },
    updateCriteria: (_id: string, criteria: unknown[]) => { log.criteria.push(criteria); (goal as { successCriteria: unknown[] }).successCriteria = criteria; },
  };
  (h.options.decider as unknown as { decideGoalAction: () => Promise<unknown> }).decideGoalAction = async () => ({ action, rationale: "test" });
  return { h, goal, log };
}

test("a building_verified goal binds its build, completes on verification, and blocks on a failed build", async () => {
  const { h, log } = goalHarness({ successCriteria: [{ kind: "building_verified", target: "project", match: "cottage" }] }, { type: "wait" });
  let status = "active";
  (h.options as { buildProjects?: unknown }).buildProjects = {
    findForGoal: (match: string) => (match === "cottage" ? { id: "p1", userGoal: "build a cottage", status } : null),
    getProject: () => ({ id: "p1", status }),
    currentProjectForBackground: () => null,
  };
  await h.manager.tick(true);
  assert.deepEqual(log.criteria.at(-1), [{ kind: "building_verified", target: "project", match: "cottage", projectId: "p1", projectName: "build a cottage" }]);
  assert.deepEqual(log.completed, [], "an unverified build is not done");

  status = "completed";
  await h.manager.tick(true);
  assert.deepEqual(log.completed, ["success criteria met"]);

  status = "failed";
  log.completed.length = 0;
  await h.manager.tick(true);
  assert.match(log.blocked[0] ?? "", /build a cottage is failed/);
  h.manager.stop();
});

test("an owner goal whose counts are already met at start asks for that much more instead of completing", async () => {
  const { h, log } = goalHarness({ successCriteria: [{ kind: "stockpile", stockpile: "food", min: 1 }, { kind: "building_verified", target: "base" }] }, { type: "wait" });
  (h.options.buildBase as { verifiedComplete?: () => boolean }).verifiedComplete = () => true;
  await h.manager.tick(true);
  assert.deepEqual(log.completed, [], "a goal the world already meets is not done before its first step");
  assert.deepEqual(log.criteria.at(-1), [{ kind: "stockpile", stockpile: "food", min: 65 }, { kind: "building_verified", target: "base" }]);
  h.manager.stop();
});

test("a goal already met after it has taken steps completes", async () => {
  const { h, log } = goalHarness({ successCriteria: [{ kind: "stockpile", stockpile: "food", min: 1 }], recentResults: [{ action: "gather_food", outcome: "completed", at: new Date(0).toISOString() }] }, { type: "wait" });
  await h.manager.tick(true);
  assert.deepEqual(log.completed, ["success criteria met"]);
  h.manager.stop();
});

test("the model cannot declare a measured goal complete while the world disagrees", async () => {
  const chest = { x: 10, y: 64, z: -3, dimension: "overworld" };
  const { h, log } = goalHarness({ successCriteria: [{ kind: "chest_contains", item: "iron_ingot", min: 32, chest }] }, { type: "complete" });
  await h.manager.tick(true);
  assert.deepEqual(log.completed, []);
  assert.equal(log.notes.at(-1)?.outcome, "failed");
  assert.match(log.notes.at(-1)?.message ?? "", /not done yet: chest contents not read yet/);
  h.manager.stop();
});

test("deliver_items goes to the goal's frozen chest", async () => {
  const chest = { x: 10, y: 64, z: -3, dimension: "overworld" };
  const { h } = goalHarness({ successCriteria: [{ kind: "chest_contains", item: "iron_ingot", min: 32, chest }] }, { type: "deliver_items", item: "minecraft:iron_ingot", quantity: 16 });
  await h.manager.tick(true);
  const step = h.enqueued.find((task) => task.type === "deliver_items");
  assert.ok(step);
  assert.deepEqual({ item: step.parameters.item, quantity: step.parameters.quantity, chest: step.parameters.chest, goalId: step.parameters.goalId }, { item: "iron_ingot", quantity: 16, chest, goalId: "g1" });
  h.manager.stop();
});

test("clear_area starts the terrain project for the goal's frozen box, then waits on its work", async () => {
  const bounds = { minX: 0, maxX: 3, minY: 64, maxY: 66, minZ: 0, maxZ: 3 };
  const area = { kind: "area_cleared", dimension: "overworld", bounds, anchor: { x: 2, y: 64, z: 2 }, anchorKind: "home", width: 4, length: 4, height: 3 };
  const { h, log } = goalHarness({ successCriteria: [area] }, { type: "clear_area" });
  (h.options.bot as unknown as { blockAt: () => unknown }).blockAt = () => ({ name: "oak_leaves", boundingBox: "block" });
  (h.options.config as unknown as { server: unknown }).server = { world_key: "test" };
  const plans: Array<{ bounds: unknown; source: string }> = [];
  (h.options as { buildProjects?: unknown }).buildProjects = {
    createTerrainProject: (input: { plan: { bounds: unknown }; source: string }) => { plans.push({ bounds: input.plan.bounds, source: input.source }); return { project: { id: "t1" }, task: { id: "x" }, resumed: false }; },
    currentProjectForBackground: () => null,
  };
  await h.manager.tick(true);
  assert.deepEqual(plans, [{ bounds, source: "goal" }]);
  assert.equal((log.criteria.at(-1) as Array<{ projectId?: string }>)[0]?.projectId, "t1");
  h.manager.stop();
});

test("model backoff uses deterministic maintenance without another model call", async () => {
  const h = newHarness(20, 20);
  h.crisis = null;
  h.shortage = { kind: "wood", target: 64, current: 0, deficit: 64 };
  Object.defineProperty(h.options.decider, "backgroundRetryAt", { value: h.options.now!() + 60_000, configurable: true });
  await h.manager.tick();
  assert.equal(h.decisionCount, 0);
  assert.equal(h.issued.at(-1)?.kind, "wood");
  h.manager.stop();
});

test("low health defers proposals while food crisis handling remains available", async () => {
  const h = newHarness(9, 20);
  h.crisis = null;
  h.directorResult = { task: { type: "build_base" } };
  await h.manager.tick();
  assert.equal(h.decisionCount, 0);
  assert.equal(h.enqueued.length, 0);
  h.crisis = foodCrisis();
  await h.manager.tick();
  assert.equal(h.issued.at(-1)?.kind, "food");
  h.manager.stop();
});

test("manager recreation expires only its own cooldowns and preserves durable development retry history", async () => {
  const h = newHarness(20, 19);
  h.manager.stop();
  const history = [
    { action: "development:1:-8,0", failedAt: 1, retryAt: 2, reason: JSON.stringify({ version: 1, attempts: 4, fingerprint: "same-terrain", reason: "missing fill material" }) },
    { action: "development:1:maintenance-budget", failedAt: 1, retryAt: 2, reason: JSON.stringify({ startedAt: 1, failures: 3, retryAt: 2 }) },
    { action: "another-owner:history", failedAt: 1, retryAt: 2, reason: "keep foreign records too" },
  ];
  for (const row of history) h.backgroundFailures.upsert(row);
  for (const action of ["food", "develop:-8,0", "resource:oak_log", "rearm:iron_sword"]) {
    h.backgroundFailures.upsert({ action, failedAt: 1, retryAt: 2, reason: "expired restore" });
  }
  for (let restart = 0; restart < 2; restart++) {
    const restored = new BackgroundManager(h.options);
    assert.deepEqual(h.backgroundFailures.loadAll(), history, "second restart must retain the same development attempts and budget");
    restored.stop();
  }
});

test("watchdog-blocked development head does not mask eligible fallback work or repeatedly enqueue a blocked task", async () => {
  const { actionFingerprint } = await import("./watchdog.js");
  const h = newHarness(20, 20);
  try {
    h.crisis = null;
    (h.options.state as any).timePhase = "day";
    (h.options.maintenance as any).check = async () => ({ levels: { wood: 64, food: 64, fuel: 64, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] });
    const head = { kind: "tidy", plot: "48,32" };
    const fallback = { kind: "field", plot: "-48,-48" };
    const blocked = [head];
    (h.options.scheduler as any).blockedActions = () => blocked.map(work => ({ action: actionFingerprint("develop_land", work), reason: "blocked", retryInSeconds: 600 }));
    h.options.developLand = { hasWork: () => true, nextWork: accepts => [head, fallback].find(work => accepts?.(work) ?? true) ?? null };
    await h.manager.tick();
    assert.equal(h.enqueued.length, 1);
    assert.deepEqual(h.enqueued[0]!.parameters, fallback);
    assert.equal(h.enqueued[0]!.workKey, "develop-land:field:-48,-48");
    h.queued.length = 0; h.enqueued.length = 0; blocked.push(fallback);
    await h.manager.tick();
    assert.equal(h.enqueued.length, 0, "wait without creating or deduplicating watchdog-blocked work");
  } finally { h.manager.stop(); }
});

test("distant development survey returns home under a navigation identity", async () => {
  const { actionFingerprint } = await import("./watchdog.js");
  const h = newHarness(20, 20);
  try {
    h.crisis = null;
    (h.options.state as any).timePhase = "day";
    (h.options.maintenance as any).check = async () => ({ levels: { wood: 64, food: 64, fuel: 64, torches: 64 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] });
    h.options.developLand = { hasWork: () => true, nextWork: () => ({ plot: "home", kind: "survey_home" }) };
    await h.manager.tick();
    assert.equal(h.enqueued.length, 1);
    assert.equal(h.enqueued[0]!.type, "go_home");
    assert.equal(h.enqueued[0]!.workKey, "develop-land:survey-home");
    h.queued.length = 0; h.enqueued.length = 0;
    (h.options.scheduler as any).blockedActions = () => [{ action: actionFingerprint("go_home", {}), reason: "no safe entrance", retryInSeconds: 600 }];
    const didEnqueue = await (h.manager as any).developWhenIdle({ levels: {}, targets: {}, deficits: [] });
    assert.equal(didEnqueue, false);
    assert.equal(h.enqueued.length, 0, "blocked home navigation does not consume useful fallback or create another held task");
  } finally { h.manager.stop(); }
});


test("automatic home sleep handles daytime thunderstorms and respects auto_sleep", () => {
  const h = newHarness(20, 20);
  const state = h.options.state as unknown as { home: { x: number; y: number; z: number }; timePhase: string };
  state.home = { x: 0, y: 64, z: 0 }; state.timePhase = "day";
  h.options.bot.entity.position = { x: 0, y: 64, z: 0 } as never;
  const shouldSleep = () => (h.manager as unknown as { shouldSleepAtHome(): boolean }).shouldSleepAtHome();
  h.options.bot.thunderState = 0;
  assert.equal(shouldSleep(), false);
  h.options.bot.thunderState = 1;
  assert.equal(shouldSleep(), false, "thunder level without rain is no storm");
  h.options.bot.isRaining = true;
  const bot = h.options.bot as unknown as { findBlocks: () => unknown[] };
  bot.findBlocks = () => [];
  assert.equal(shouldSleep(), false, "no bed at home: the night shelter covers the storm");
  bot.findBlocks = () => [{ x: 1, y: 64, z: 1 }];
  assert.equal(shouldSleep(), true);
  h.config.behavior = { auto_sleep: false } as never;
  assert.equal(shouldSleep(), false);
});

test("in the evening, before the night phase, the bot sleeps at home instead of starting errands", () => {
  // 2026-12-09: errands started at dusk caught the bot 50-110 blocks out
  // when night fell; it sheltered where it stood and the mobs killed it.
  const h = newHarness(20, 20);
  const state = h.options.state as unknown as { home: { x: number; y: number; z: number }; timePhase: string };
  state.home = { x: 0, y: 64, z: 0 }; state.timePhase = "day";
  h.options.bot.entity.position = { x: 0, y: 64, z: 0 } as never;
  (h.options.bot as unknown as { findBlocks: () => unknown[] }).findBlocks = () => [{ x: 1, y: 64, z: 1 }];
  const manager = h.manager as unknown as { shouldSleepAtHome(): boolean; nightFalling(): boolean };
  (h.options.bot as unknown as { time: { timeOfDay: number } }).time = { timeOfDay: 6_000 };
  assert.equal(manager.nightFalling(), false);
  assert.equal(manager.shouldSleepAtHome(), false);
  (h.options.bot as unknown as { time: { timeOfDay: number } }).time = { timeOfDay: 11_500 };
  assert.equal(manager.nightFalling(), true, "no new errand this close to dark");
  assert.equal(manager.shouldSleepAtHome(), true);
  state.timePhase = "night";
  (h.options.bot as unknown as { time: { timeOfDay: number } }).time = { timeOfDay: 23_600 };
  assert.equal(manager.nightFalling(), false, "past dawn is day even before timePhase flips");
  assert.equal(manager.shouldSleepAtHome(), false, "no dawn sleep busy-loop");
});

for (const status of [TaskStatus.QUEUED, TaskStatus.PAUSED]) {
  test(`food prerequisite runs ahead of safety-deferred ${status} re-arm work without losing it`, async () => {
    const h = newHarness(20, 8);
    const db = new AppDatabase(":memory:"); db.runMigrations(MIGRATIONS);
    const tasks = new TasksRepository(db);
    const scheduler = new Scheduler({ bus: h.bus, tasks });
    h.options.scheduler = scheduler;
    h.crisis = null;
    (h.options.state as any).timePhase = "day";
    h.options.bot.entities = {};
    const stock: Array<{ name: string; count: number }> = [{ name: "rotten_flesh", count: 2 }, { name: "wheat", count: 3 }];
    h.options.bot.inventory = { items: () => stock } as never;
    const safety = new WorkSafetyCoordinator({ bot: h.options.bot, scheduler, bus: h.bus, logger: h.options.logger });
    const work = ["stone_sword", "stone_pickaxe", "stone_axe"].map(item => scheduler.enqueue({
      type: "ensure_item", source: "maintenance", priority: TaskPriority.MAINTENANCE,
      objective: `Re-arm after respawn: ${item}.`, parameters: { item, quantity: 1 },
    }));
    if (status === TaskStatus.PAUSED) {
      scheduler.claim(); scheduler.checkpoint({ phase: "withdraw", gathered: 2 });
      scheduler.requestPause(); scheduler.settleInterrupted();
      scheduler.requestPause(); scheduler.settleInterrupted();
      scheduler.requestPause(); scheduler.settleInterrupted();
    }
    safety.attach();
    const before = tasks.loadUnfinished().filter(task => work.some(w => w.id === task.id));
    h.options.maintenance.check = async () => ({ levels: { wood: 111, food: 357, fuel: 81, torches: 127 }, targets: { wood: 64, food: 64, fuel: 64, torches: 64 }, deficits: [] });
    try {
      assert.equal(scheduler.claim(), null);
      await h.manager.tick();
      assert.equal(scheduler.active?.type, "ensure_item");
      assert.deepEqual(scheduler.active?.parameters, { item: "bread", quantity: 6, carried: true });
      assert.deepEqual(tasks.loadUnfinished().filter(task => work.some(w => w.id === task.id)), before);
      assert.equal(h.cancelled.length, 0);
      assert.equal(h.decisionCount, 0);
      await h.manager.tick();
      assert.equal(tasks.loadUnfinished().filter(task => task.parameters.item === "bread").length, 1);
      stock.push({ name: "bread", count: 6 });
      scheduler.completeActive();
      assert.ok(work.some(task => task.id === scheduler.active?.id), "original re-arm work resumes through the unchanged safety gate");
    } finally { safety.detach(); h.manager.stop(); db.close(); }
  });
}

test("pending owner work retains priority over background food prerequisites", async () => {
  const h = newHarness(20, 11);
  h.crisis = null;
  h.options.bot.inventory = { items: () => [] } as never;
  h.queued.push({ id: "owner", type: "travel_to", source: "user", priority: TaskPriority.FOREGROUND,
    objective: "owner destination", parameters: {}, status: TaskStatus.PAUSED, createdAt: new Date().toISOString(), resumeState: { phase: "travel" } });
  try {
    await h.manager.tick();
    assert.equal(h.enqueued.length, 0);
    assert.equal(h.cancelled.length, 0);
    assert.deepEqual(h.queued[0]?.resumeState, { phase: "travel" });
  } finally { h.manager.stop(); }
});

test("deferred re-arm work does not bypass the bread recovery cooldown", async () => {
  const h = newHarness(20, 8);
  h.crisis = null;
  h.options.bot.inventory = { items: () => [] } as never;
  const rearm: Task = { id: "rearm", type: "ensure_item", source: "maintenance", priority: TaskPriority.MAINTENANCE,
    objective: "restore pickaxe", parameters: { item: "stone_pickaxe" }, status: TaskStatus.QUEUED, createdAt: new Date().toISOString() };
  h.queued.push(rearm);
  h.bus.emit("task.failed", { task: { ...rearm, id: "bread", source: "background", status: TaskStatus.FAILED,
    parameters: { item: "bread", quantity: 6 }, lastError: "storage unavailable" } });
  try {
    await h.manager.tick();
    assert.equal(h.enqueued.length, 0);
    assert.equal(h.cancelled.length, 0);
    h.advance(60_001);
    await h.manager.tick();
    assert.deepEqual(h.enqueued.at(-1)?.parameters, { item: "bread", quantity: 6, carried: true });
    assert.ok(h.queued.includes(rearm));
  } finally { h.manager.stop(); }
});

test("an unreachable bread return selects local survival recovery once without clearing the cooldown", async () => {
  const h = newHarness(20, 8);
  h.crisis = null;
  h.options.bot.inventory = { items: () => [] } as never;
  h.bus.emit("task.failed", { task: { id: "bread-home-failure", type: "ensure_item", priority: TaskPriority.MAINTENANCE,
    source: "background", objective: "food", status: TaskStatus.FAILED, createdAt: new Date().toISOString(),
    parameters: { item: "bread", quantity: 6 }, lastError: "could not return home: failed" } });
  try {
    await h.manager.tick();
    assert.equal(h.enqueued.length, 1);
    assert.equal(h.enqueued[0]?.type, "go_home");
    assert.deepEqual(h.enqueued[0]?.parameters, { recoverSupplies: true });
    await h.manager.tick();
    assert.equal(h.enqueued.length, 1, "one distinct recovery per failed bread trip");
  } finally { h.manager.stop(); }
});

for (const reason of ["could not return home: failed", "storage unavailable"]) {
  test(`a confirmed recovery home releases only a bread route blocker: ${reason}`, async () => {
    const h = newHarness(20, 8); h.crisis = null;
    h.options.bot.inventory = { items: () => [] } as never;
    const failure: Task = { id: "failed-bread", type: "ensure_item", priority: TaskPriority.MAINTENANCE,
      source: "background", objective: "food", status: TaskStatus.FAILED, createdAt: new Date().toISOString(),
      parameters: { item: "bread", quantity: 6 }, lastError: reason };
    h.bus.emit("task.failed", { task: failure });
    h.bus.emit("task.completed", { task: { ...failure, type: "go_home", parameters: { recoverSupplies: true }, status: TaskStatus.COMPLETED } });
    try {
      await h.manager.tick();
      if (reason.startsWith("could not return home")) assert.deepEqual(h.enqueued.at(-1)?.parameters, { item: "bread", quantity: 6, carried: true });
      else assert.equal(h.enqueued.length, 0, "a home arrival cannot repair missing storage");
    } finally { h.manager.stop(); }
  });
}

/** The no-op upgrade check the fallback ladder enqueues, as `task.completed` carries it. */
function completedFallbackUpgradeTask(id: string): Task {
  return {
    id,
    type: "upgrade_equipment",
    priority: TaskPriority.BACKGROUND,
    source: "background",
    objective: "Upgrade tools when resources allow.",
    parameters: {},
    status: TaskStatus.COMPLETED,
    createdAt: new Date().toISOString(),
  };
}

test("a vetoed director pick does not re-ask the model every time the fallback's no-op task settles", async (t) => {
  // Maia 2026-11-23 14:24-14:34: the director picked a restore for a full
  // stockpile, the veto ran the fallback ladder, its upgrade check completed
  // in 50 ms, and that completion kicked a decision-eligible pass that
  // skipped the 60 s interval: one ~5 s model call every 6-7 s, all day.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  h.directorResult = { task: { type: "stockpile_maintenance", kind: "wood" } };

  await h.manager.tick();
  assert.equal(h.decisionCount, 1);
  assert.equal(h.enqueued.at(-1)?.type, "upgrade_equipment", "the veto ran the fallback ladder");

  for (let i = 0; i < 10; i++) {
    h.advance(6_000);
    h.bus.emit("task.completed", { task: completedFallbackUpgradeTask(`upgrade-${i}`) });
    t.mock.timers.tick(1_000);
    await flushMacrotasks();
  }
  assert.equal(h.decisionCount, 1, "the manager's own fallback work settling is not news to the director");

  h.manager.stop();
  t.mock.timers.reset();
});

test("after an idle director pick the model is not re-asked while its inputs are unchanged", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.buildNeedsWork = false;
  h.config.background!.llm_decision_interval_seconds = 60;
  h.directorResult = { task: { type: "stockpile_maintenance", kind: "wood" } };

  await h.manager.tick();
  assert.equal(h.decisionCount, 1);

  // Interval after interval with the same inputs: the same no-op answer
  // would come back, so the model is not asked.
  for (let i = 0; i < 5; i++) {
    h.advance(60_000);
    await h.manager.tick();
  }
  assert.equal(h.decisionCount, 1, "unchanged inputs after an idle pick do not re-ask the model");

  // The world changes (the base now needs work; the house-first step off so
  // the director still decides): the next interval asks.
  standDownBuild(h);
  h.buildNeedsWork = true;
  h.directorResult = { task: { type: "build_base" } };
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 2, "a changed situation is asked about at the next interval");

  // A real pick keeps the usual cadence: the next interval asks again.
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 3, "after a pick that did work the interval cadence holds");

  h.manager.stop();
});

test("unchanged inputs are still re-checked after the staleness cap", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.config.background!.llm_decision_interval_seconds = 60;
  h.directorResult = { task: { type: "wait" } };

  await h.manager.tick();
  h.advance(9 * 60_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 1, "a wait with nothing changed holds for the staleness cap");
  h.advance(60_000);
  await h.manager.tick();
  assert.equal(h.decisionCount, 2, "after ten minutes the model is asked again");

  h.manager.stop();
});

test("the situation digest names the stockpile kinds a restore could act on", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.directorResult = { task: { type: "wait" } };
  await h.manager.tick();
  // The harness snapshot is short on food only.
  assert.match(h.lastSituation ?? "", /Stockpile restores that can act now: food\./);
  h.manager.stop();
});

/** A task of `source` in `status`, for the home-chest repair gate. */
function repairGateTask(source: Task["source"], status: TaskStatus, priority = TaskPriority.FOREGROUND): Task {
  return {
    id: `gate-${source}-${status}`,
    type: "collect_resource",
    priority,
    source,
    objective: "gather",
    parameters: { resource: "oak_log", quantity: 3 },
    status,
    createdAt: new Date().toISOString(),
  };
}

test("the home-chest repair waits for idle: any active task, runnable foreground work or an interrupt defers it", () => {
  const idle = { active: null, queued: [] as Task[], interruptPending: false };
  assert.equal(homeChestRepairDeferred(idle), false);
  // A system goal step holds the world lease: the repair used to queue
  // behind it and walk the bot home the moment it released.
  for (const source of ["user", "system", "goal", "director", "background"] as const) {
    assert.equal(homeChestRepairDeferred({ ...idle, active: repairGateTask(source, TaskStatus.ACTIVE) }), true, source);
  }
  assert.equal(homeChestRepairDeferred({ ...idle, queued: [repairGateTask("system", TaskStatus.QUEUED)] }), true, "queued foreground work");
  assert.equal(homeChestRepairDeferred({ ...idle, queued: [repairGateTask("user", TaskStatus.QUEUED, TaskPriority.BACKGROUND)] }), true, "queued owner work");
  assert.equal(homeChestRepairDeferred({ ...idle, queued: [repairGateTask("background", TaskStatus.QUEUED, TaskPriority.BACKGROUND)] }), false, "queued background restore");
  assert.equal(homeChestRepairDeferred({ ...idle, queued: [repairGateTask("user", TaskStatus.COMPLETED)] }), false, "settled owner work");
  assert.equal(homeChestRepairDeferred({ ...idle, interruptPending: true }), true);
});

test("logs an owner collect gathered are counted as the owner's; anything else is not", () => {
  assert.equal(ownerLogsDelivered(repairGateTask("user", TaskStatus.COMPLETED)), 3);
  assert.equal(ownerLogsDelivered({ ...repairGateTask("user", TaskStatus.COMPLETED), parameters: { resource: "crimson_stem", quantity: 5 } }), 5);
  assert.equal(ownerLogsDelivered({ ...repairGateTask("user", TaskStatus.COMPLETED), parameters: { resource: "cobblestone", quantity: 64 } }), 0);
  assert.equal(ownerLogsDelivered({ ...repairGateTask("user", TaskStatus.COMPLETED), type: "go_home", parameters: {} }), 0);
});

test("the home-chest repair keeps the logs the owner just had gathered (owner-logs-kept-no-chest)", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  const repairs: Array<{ keepLogs?: number }> = [];
  (h.options.bootstrap as unknown as { restoreHomeChest: (o?: { keepLogs?: number }) => Promise<unknown> }).restoreHomeChest = async (o = {}) => {
    repairs.push(o);
    return { ok: true, message: "test chest" };
  };
  // While the owner's collect runs, the repair stands by.
  const scheduler = h.options.scheduler as unknown as { active: Task | null };
  scheduler.active = repairGateTask("user", TaskStatus.ACTIVE);
  await h.manager.tick();
  assert.equal(repairs.length, 0, "no repair while the owner's task is active");
  // The collect completes with the logs kept on the bot (no chest to
  // deposit into); the next idle pass repairs, keeping those three logs.
  scheduler.active = null;
  h.bus.emit("task.completed", { task: repairGateTask("user", TaskStatus.COMPLETED) });
  await h.manager.tick();
  assert.deepEqual(repairs, [{ keepLogs: 3 }]);
  h.manager.stop();
});

test("homeLacksBed reports a missing bed only when the bot is near home", () => {
  const home = { x: 0, y: 64, z: 0, dimension: "overworld" } as AgentState["home"];
  let found: unknown[] = [];
  const bot = { entity: { position: { x: 3, y: 64, z: -2 } }, findBlocks: () => found } as unknown as Bot;
  assert.equal(homeLacksBed(bot, home), true);
  found = [{ x: 1, y: 64, z: 1 }];
  assert.equal(homeLacksBed(bot, home), false, "a standing bed at home");
  found = [];
  (bot as unknown as { entity: { position: { x: number } } }).entity.position.x = 200;
  assert.equal(homeLacksBed(bot, home), false, "far from home, the last look (a bed) stands");
  assert.equal(homeLacksBed(bot, null), false);
  // 2026-12-15: the bed blown up, the bot out mining all day.
  (bot as unknown as { entity: { position: { x: number } } }).entity.position.x = 3;
  assert.equal(homeLacksBed(bot, home), true, "looked at home: no bed");
  (bot as unknown as { entity: { position: { x: number } } }).entity.position.x = 200;
  assert.equal(homeLacksBed(bot, home), true, "away, the missing bed is remembered");
});

test("an idle day near a bedless home gets a bed, and a failure backs off", async () => {
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  (h.config as unknown as { behavior: Record<string, unknown> }).behavior = { auto_upgrade_tools: false };
  h.options.state = { worldId: null, home: { x: 0, y: 64, z: 0, dimension: "overworld" }, timePhase: "day" } as unknown as AgentState;
  (h.options.bot as unknown as { entity: unknown }).entity = { position: { x: 2, y: 64, z: 2 } };
  (h.options.bot as unknown as { time: unknown }).time = { isDay: true };
  const manager = new BackgroundManager(h.options);
  manager.start();
  h.manager.stop();

  await manager.tick();
  const bed = h.enqueued.find((task) => task.type === "obtain_bed");
  assert.ok(bed, "obtain_bed was enqueued");
  assert.equal(bed.source, "background");
  assert.equal(bed.workKey, "obtain-bed");

  h.bus.emit("task.failed", { task: { ...bed, status: TaskStatus.FAILED, lastError: "only 0/3 wool found nearby" } as Task });
  h.queued.length = 0;
  h.advance(1_000);
  await manager.tick();
  assert.equal(h.enqueued.filter((task) => task.type === "obtain_bed").length, 1, "the bed hunt waits out its cooldown");
  manager.stop();
});

test("a director wait far from home is spent at home", () => {
  // Death 536 (2026-12-10): out of work at a field 25 blocks off, the bot
  // stood beside a cave mouth until zombies came up.
  const h = newHarness(20, 20);
  const state = h.options.state as unknown as { home: { x: number; y: number; z: number } };
  state.home = { x: 24, y: 66, z: -43 };
  const apply = (decision: unknown) => (h.manager as unknown as { applyDirectedDecision(d: unknown, s: unknown): boolean }).applyDirectedDecision(decision, {});
  h.options.bot.entity.position = { x: 47, y: 56, z: -57 } as never;
  assert.equal(apply({ task: { type: "wait" } }), true);
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0]!.type, "go_home");
  assert.equal(h.enqueued[0]!.workKey, "idle-return-home");
  h.enqueued.length = 0;
  h.options.bot.entity.position = { x: 30, y: 66, z: -40 } as never;
  assert.equal(apply({ task: { type: "wait" } }), true);
  assert.equal(h.enqueued.length, 0, "already home: just wait");
  h.manager.stop();
});

test("at night, walled in far from home, the bot is not sent home through the wall", async () => {
  // 2026-12-11 12:50-13:20: the night trip home dug out of a wall-in cell,
  // the reflex walled in again, and the two took turns 1400 times.
  const h = newHarness(20, 20);
  try {
    h.crisis = null;
    const state = h.options.state as unknown as { home: { x: number; y: number; z: number }; timePhase: string };
    state.home = { x: 24, y: 66, z: -43 }; state.timePhase = "night";
    h.options.bot.entity.position = { x: 49.5, y: 39, z: -45.5 } as never;
    const cell = (open: boolean) => (v: { x: number; y: number; z: number }) => {
      const air = open ? Math.floor(v.y) >= 39 : Math.floor(v.x) === 49 && Math.floor(v.z) === -46 && (Math.floor(v.y) === 39 || Math.floor(v.y) === 40);
      return (air ? { name: "air", boundingBox: "empty" } : { name: "stone", boundingBox: "block" }) as never;
    };
    (h.options.bot as unknown as { blockAt: unknown }).blockAt = cell(false);
    await h.manager.tick();
    assert.equal(h.enqueued.filter((task) => task.workKey === "night-return-home").length, 0, "sealed: the shelter has the night");
    (h.options.bot as unknown as { blockAt: unknown }).blockAt = cell(true);
    await h.manager.tick();
    assert.equal(h.enqueued.filter((task) => task.workKey === "night-return-home").length, 1, "in the open: walk home");
  } finally { h.manager.stop(); }
});

test("short of wood, the tree farm may still be planted; other development waits", async () => {
  // 2026-12-11 21:00: 2 logs short with no oak near home, the wood restore
  // failed again and again while the deficit gate held back the tree farm.
  const h = newHarness(20, 20);
  try {
    h.crisis = null;
    (h.options.state as any).timePhase = "day";
    const wood = { levels: { wood: 62 }, targets: { wood: 64 }, deficits: [{ kind: "wood", have: 62, want: 64 }] };
    h.options.developLand = { hasWork: () => true, nextWork: () => ({ plot: "-2,19", kind: "plant_trees" }) };
    assert.equal(await (h.manager as any).developWhenIdle(wood), true, "tree planting goes ahead");
    h.queued.length = 0; h.enqueued.length = 0;
    h.options.developLand = { hasWork: () => true, nextWork: () => ({ plot: "8,0", kind: "field" }) };
    assert.equal(await (h.manager as any).developWhenIdle(wood), false, "a field waits for the wood");
  } finally { h.manager.stop(); }
});

test("not hungry and unarmed after a respawn, the sword comes before the bread run", () => {
  // Deaths 596-598, 2026-12-13: food stock below its floor, the bot went for
  // bread with empty hands and the first zombie near home killed it, three
  // times in eight minutes.
  const bot = { food: 17, health: 20, entities: {}, inventory: { items: () => [{ name: "wheat_seeds", count: 11 }] }, game: { gameMode: "survival" } } as never;
  assert.equal(workReadiness(bot)?.item, "stone_sword");
  const hungry = { food: 8, health: 20, entities: {}, inventory: { items: () => [{ name: "wheat_seeds", count: 11 }] }, game: { gameMode: "survival" } } as never;
  assert.equal(workReadiness(hungry)?.item, "bread", "a hungry bot still stocks food first");
});

/** Switch off the house-first step so the director decides about the base. */
function standDownBuild(h: ReturnType<typeof newHarness>): void {
  (h.manager as unknown as { buildHouseFirst(): Promise<boolean> }).buildHouseFirst = async () => false;
}

test("a home with no house builds it before the iron kit", async () => {
  // Deaths 601-626, 2026-12-13: the upgrade always ran first, the base never
  // got its turn, and patrols shot the bot at its open-air spawn.
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.buildNeedsWork = true;
  (h.options.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "bread", count: 6 }, { name: "cobblestone", count: 32 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))] };
  await h.manager.tick();
  const types = [...h.queued.map((task) => task.type), h.options.scheduler.active?.type].filter(Boolean);
  assert.ok(types.includes("build_base"), types.join(","));
  assert.ok(!types.includes("upgrade_equipment"), types.join(","));
  h.manager.stop();
});

test("a fed bot with no carried food and no sword queues the sword, not nothing", async () => {
  // 2026-12-13 18:38-19:04: readiness asked for a sword before bread, the
  // work-safety gate refused any errand without carried food, and the bot
  // idled at home through a whole day.
  const h = newHarness(20, 20);
  h.crisis = null;
  h.shortage = null;
  (h.options.state as any).timePhase = "day";
  h.options.bot.entities = {};
  (h.options.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "wheat_seeds", count: 4 }] };
  await h.manager.tick();
  const tasks = [...h.queued, h.options.scheduler.active].filter((task) => task !== null && task !== undefined) as Array<{ type: string; parameters: Record<string, unknown> }>;
  assert.ok(tasks.some((task) => task.type === "ensure_item" && task.parameters.item === "stone_sword"), JSON.stringify(tasks.map((task) => [task.type, task.parameters.item])));
  h.manager.stop();
});

test("with no bed at home, the bed comes before the house and the iron kit", async () => {
  // 2026-12-13: after a creeper blast the house and the iron kit kept the
  // background busy for hours and the bed step never ran.
  const h = newHarness(20, 19);
  h.crisis = null;
  h.shortage = null;
  h.buildNeedsWork = true;
  (h.options.state as any).timePhase = "day";
  (h.options.state as any).home = { x: 0, y: 64, z: 0, dimension: "overworld" };
  h.options.bot.entity.position = { x: 0.5, y: 64, z: 0.5 } as never;
  h.options.bot.entities = {};
  (h.options.bot as unknown as { findBlocks: () => unknown[] }).findBlocks = () => [];
  (h.options.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "bread", count: 6 }, { name: "cobblestone", count: 32 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))] };
  await h.manager.tick();
  const types = [...h.queued.map((task) => task.type), h.options.scheduler.active?.type].filter(Boolean);
  assert.ok(types.includes("obtain_bed"), types.join(","));
  assert.ok(!types.includes("build_base") && !types.includes("upgrade_equipment"), types.join(","));
  h.manager.stop();
});

test("a kit re-arm asks for the items in hand, not merely in the chest", async () => {
  // 2026-12-14: 759 "Already have 40 cobblestone" re-arms in 30 minutes: the
  // chest stock satisfied ensure_item, nothing was withdrawn, and readiness
  // (which counts carried wall blocks) asked again a second later.
  const h = newHarness(20, 20);
  h.crisis = null;
  h.shortage = null;
  (h.options.state as any).timePhase = "day";
  h.options.bot.entities = {};
  (h.options.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "bread", count: 6 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))] };
  await h.manager.tick();
  const tasks = [...h.queued, h.options.scheduler.active].filter(Boolean) as Array<{ type: string; parameters: Record<string, unknown> }>;
  const rearm = tasks.find((task) => task.type === "ensure_item" && task.parameters.item === "cobblestone");
  assert.equal(rearm?.parameters.carried, true, JSON.stringify(tasks.map((task) => task.parameters)));
  h.manager.stop();
});

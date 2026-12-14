import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import pino from "pino";
import { Vec3 } from "vec3";
import { EventBus } from "../events/bus.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import { Scheduler } from "./scheduler.js";
import { TaskPriority, TaskStatus } from "./task.js";
import { WorkSafetyCoordinator, taskSafeToRun } from "./work-safety.js";

function harness() {
  const db = new AppDatabase(":memory:"); db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  const bot = { health: 20, entity: { position: new Vec3(0, 64, 0) }, entities: {} } as unknown as Bot;
  const safety = new WorkSafetyCoordinator({ bot, scheduler, bus, logger: pino({ level: "silent" }) });
  safety.attach();
  return { db, bot, bus, scheduler, safety, close: () => { safety.detach(); db.close(); } };
}
test("a healthy checkpoint waits for carried food while bread retrieval can run", () => {
  const h = harness();
  try {
    h.bot.food = 20;
    const stock: { name: string; count: number }[] = [];
    h.bot.inventory = { items: () => stock } as never;
    const work = h.scheduler.enqueue({ type: "upgrade_equipment", source: "goal", priority: TaskPriority.BACKGROUND, objective: "tools", parameters: {} });
    assert.equal(h.scheduler.claim(), null);
    assert.equal(h.scheduler.activate(work.id), null);
    const food = h.scheduler.enqueue({ type: "ensure_item", source: "background", priority: TaskPriority.MAINTENANCE, objective: "food", parameters: { item: "bread", quantity: 6 } });
    assert.equal(taskSafeToRun(h.bot, food), true);
    assert.equal(h.scheduler.claim()?.id, food.id);
    stock.push({ name: "bread", count: 6 });
    h.scheduler.completeActive();
    assert.equal(h.scheduler.active?.id, work.id);
  } finally { h.close(); }
});
test("a failed retreat cannot resume a discretionary checkpoint while hurt", () => {
  const h = harness();
  try {
    const work = h.scheduler.enqueue({ type: "upgrade_equipment", source: "background", priority: TaskPriority.BACKGROUND, objective: "tools", parameters: {} });
    h.scheduler.claim(); h.scheduler.checkpoint({ gathered: 3 });
    h.scheduler.enqueue({ type: "defend_self", source: "maintenance", priority: TaskPriority.REFLEX, objective: "fight", parameters: {} });
    h.scheduler.claim(); h.scheduler.settleInterrupted();
    assert.equal(h.scheduler.active?.type, "defend_self");
    h.bot.health = 6;
    h.scheduler.failActive("could not retreat");
    assert.equal(h.scheduler.active, null);
    assert.equal(work.status, TaskStatus.PAUSED);
    assert.deepEqual(work.resumeState, { gathered: 3 });
    assert.equal(h.scheduler.activate(work.id), null, "direct activation also honors safety");
    h.bot.health = 20; h.safety.scan();
    assert.equal((h.scheduler.active as { id: string } | null)?.id, work.id);
    assert.deepEqual(work.resumeState, { gathered: 3 });
  } finally { h.close(); }
});
test("damage immediately pauses autonomous work; food recovery can still run", () => {
  const h = harness();
  try {
    h.scheduler.enqueue({ type: "develop_land", source: "background", priority: TaskPriority.BACKGROUND, objective: "field", parameters: {} });
    h.scheduler.claim(); h.bot.health = 9;
    h.bus.emit("damage.received", { health: 9 } as never);
    assert.equal(h.scheduler.interruptPending, true);
    h.scheduler.settleInterrupted();
    assert.equal(h.scheduler.active, null);
    h.scheduler.enqueue({ type: "stockpile_maintenance", source: "background", priority: TaskPriority.MAINTENANCE, objective: "food", parameters: { kind: "food" } });
    assert.equal(h.scheduler.claim()?.type, "stockpile_maintenance");
  } finally { h.close(); }
});
test("unsafe work rehydrated after restart remains parked without losing its checkpoint", () => {
  const h = harness();
  try {
    const task = h.scheduler.enqueue({ type: "upgrade_equipment", source: "background", priority: TaskPriority.BACKGROUND, objective: "tools", parameters: {} });
    h.scheduler.claim(); h.scheduler.checkpoint({ gathered: 3 }); h.scheduler.requestPause(); h.scheduler.settleInterrupted();
    h.safety.detach();
    const restarted = new Scheduler({ bus: new EventBus(), tasks: new TasksRepository(h.db) });
    h.bot.health = 6;
    const safety = new WorkSafetyCoordinator({ bot: h.bot, bus: new EventBus(), scheduler: restarted, logger: pino({ level: "silent" }) });
    safety.attach(); restarted.loadFromPersistence();
    try { assert.equal(restarted.claim(), null); assert.deepEqual(restarted.queued.find(t => t.id === task.id)?.resumeState, { gathered: 3 }); }
    finally { safety.detach(); }
  } finally { h.close(); }
});

test("an ACTIVE crash checkpoint is parked when the session guard binds before dispatch", () => {
  const h = harness();
  try {
    const task = h.scheduler.enqueue({ type: "upgrade_equipment", source: "background", priority: TaskPriority.BACKGROUND, objective: "tools", parameters: {} });
    h.scheduler.claim(); h.scheduler.checkpoint({ gathered: 3 });
    h.safety.detach();
    const bus = new EventBus();
    const restarted = new Scheduler({ bus, tasks: new TasksRepository(h.db) });
    restarted.loadFromPersistence();
    assert.equal(restarted.active?.id, task.id);
    h.bot.health = 6;
    const safety = new WorkSafetyCoordinator({ bot: h.bot, bus, scheduler: restarted, logger: pino({ level: "silent" }) });
    safety.attach();
    try {
      assert.equal(restarted.active, null);
      assert.equal(restarted.queued.find(t => t.id === task.id)?.status, TaskStatus.PAUSED);
      assert.deepEqual(restarted.queued.find(t => t.id === task.id)?.resumeState, { gathered: 3 });
    } finally { safety.detach(); }
  } finally { h.close(); }
});
test("a scan between login and spawn claims no work (2026-12-01)", () => {
  const db = new AppDatabase(":memory:"); db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  // mineflayer has created bot.entity at login; the world has not loaded.
  const bot = { health: 20, entity: { position: new Vec3(0, 0, 0) }, entities: {} } as unknown as Bot;
  let ready = false;
  const safety = new WorkSafetyCoordinator({ bot, scheduler, bus, logger: pino({ level: "silent" }), ready: () => ready });
  try {
    scheduler.enqueue({ type: "night_shelter", source: "maintenance", priority: TaskPriority.EMERGENCY, objective: "shelter", parameters: {} });
    safety.scan();
    assert.equal(scheduler.active, null);
    ready = true;
    safety.scan();
    assert.equal((scheduler.active as { type: string } | null)?.type, "night_shelter");
  } finally { db.close(); }
});
test("from evening the paused errand waits for morning; going home and sleeping still run", () => {
  // 2026-12-09 11:02: the dusk return brought the bot home three times and
  // the paused equipment upgrade walked it back out to mine each time.
  const h = harness();
  try {
    h.bot.food = 20;
    h.bot.inventory = { items: () => [{ name: "bread", count: 6 }] } as never;
    (h.bot as unknown as { game: { dimension: string } }).game = { dimension: "overworld" };
    const time = { timeOfDay: 6_000 };
    (h.bot as unknown as { time: typeof time }).time = time;
    const errand = h.scheduler.enqueue({ type: "upgrade_equipment", source: "background", priority: TaskPriority.BACKGROUND, objective: "iron", parameters: {} });
    const owner = h.scheduler.enqueue({ type: "collect_resource", source: "user", priority: TaskPriority.FOREGROUND, objective: "logs", parameters: {} });
    const sleep = h.scheduler.enqueue({ type: "sleep", source: "background", priority: TaskPriority.BACKGROUND, objective: "sleep", parameters: {} });
    assert.equal(taskSafeToRun(h.bot, errand), true);
    time.timeOfDay = 11_874;
    assert.equal(taskSafeToRun(h.bot, errand), false);
    assert.equal(taskSafeToRun(h.bot, owner), true, "the owner decides the night");
    assert.equal(taskSafeToRun(h.bot, sleep), true);
    const restock = h.scheduler.enqueue({ type: "stockpile_maintenance", source: "background", priority: TaskPriority.BACKGROUND, objective: "food", parameters: { kind: "food" } });
    assert.equal(taskSafeToRun(h.bot, restock), false, "6 bread carried: the food restock waits for morning (13:25)");
    h.bot.inventory = { items: () => [] } as never;
    assert.equal(taskSafeToRun(h.bot, restock), false, "respawned with a full bar: the restock still waits (14:01)");
    h.bot.food = 10;
    assert.equal(taskSafeToRun(h.bot, restock), true, "hungry with nothing to eat: food runs at night");
    h.bot.food = 20;
    const bed = h.scheduler.enqueue({ type: "obtain_bed", source: "background", priority: TaskPriority.BACKGROUND, objective: "bed", parameters: {} });
    assert.equal(taskSafeToRun(h.bot, bed), false, "no bed carried: wool hunting waits for morning");
    h.bot.inventory = { items: () => [{ name: "bread", count: 6 }, { name: "white_bed", count: 1 }] } as never;
    assert.equal(taskSafeToRun(h.bot, bed), true, "a carried bed goes down at night");
    h.bot.inventory = { items: () => [{ name: "bread", count: 6 }] } as never;
    h.bot.inventory = { items: () => [{ name: "bread", count: 6 }] } as never;
    (h.bot as unknown as { game: { dimension: string } }).game = { dimension: "the_nether" };
    assert.equal(taskSafeToRun(h.bot, errand), true, "no night in the nether");
    (h.bot as unknown as { game: { dimension: string } }).game = { dimension: "overworld" };
    time.timeOfDay = 200;
    assert.equal(taskSafeToRun(h.bot, errand), true, "morning");
  } finally { h.close(); }
});

test("sealed in with pillagers outside, the bot holds in the shelter instead of resuming work", () => {
  // 2026-12-13 22:28: walled in at 17 health, the food run planned through
  // the fresh walls and walked back out into the pillagers, three times.
  const h = harness();
  try {
    const bot = h.bot as unknown as { blockAt: (p: Vec3) => { name: string }; entities: Record<number, unknown>; health: number };
    bot.health = 17;
    bot.blockAt = (p: Vec3) => ({ name: p.x === 0 && p.z === 0 && (p.y === 64 || p.y === 65) ? "air" : "cobblestone" });
    bot.entities = { 7: { type: "hostile", name: "pillager", position: new Vec3(10, 64, 0), isValid: true } };
    h.safety.scan();
    const held = [...h.scheduler.queued, h.scheduler.active].filter(Boolean).find((task) => task!.workKey === "hold-in-shelter");
    assert.equal(held?.type, "night_shelter");
  } finally { h.close(); }
});

test("a creeper by a sealed tunnel does not trigger the pillager hold", () => {
  // 2026-12-14 11:16: branch mining at y=42, a creeper nearby, and the hold
  // fired "pillagers outside" with no pillager within 64 blocks.
  const h = harness();
  try {
    const bot = h.bot as unknown as { blockAt: (p: Vec3) => { name: string }; entities: Record<number, unknown> };
    bot.blockAt = (p: Vec3) => ({ name: p.x === 0 && p.z === 0 && (p.y === 64 || p.y === 65) ? "air" : "stone" });
    bot.entities = { 7: { type: "hostile", name: "creeper", position: new Vec3(10, 64, 0), isValid: true } };
    h.safety.scan();
    assert.equal([...h.scheduler.queued, h.scheduler.active].filter(Boolean).some((task) => task!.workKey === "hold-in-shelter"), false);
  } finally { h.close(); }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import { EventBus } from "../events/bus.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import { NightShelterWatch } from "./night-shelter.js";
import { Scheduler } from "./scheduler.js";
import { TaskPriority } from "./task.js";

test("walled in, a pending dusk return is cancelled so the trip home does not dig out", () => {
  // 2026-12-11 12:51-13:25: a dusk return resumed after every wall-in all
  // night, dug out into the zombies outside and was walled in again.
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  let sealed = true;
  const bot = {
    entity: { position: { x: 49.5, y: 39, z: -45.5 } },
    health: 20,
    time: { timeOfDay: 6_000 },
    game: { dimension: "overworld" },
    blockAt: (v: { x: number; y: number; z: number }) => {
      const air = Math.floor(v.x) === 49 && Math.floor(v.z) === -46 && (Math.floor(v.y) === 39 || Math.floor(v.y) === 40);
      return (air || !sealed ? { name: "air", boundingBox: "empty" } : { name: "stone", boundingBox: "block" });
    },
  } as never;
  const state = { home: { x: 24, y: 66, z: -43, dimension: "overworld" } } as never;
  const watch = new NightShelterWatch({ bot, bus, scheduler, state, config: {} as never, logger: pino({ level: "silent" }), now: () => 0 });
  try {
    const busy = scheduler.enqueue({ type: "defend_self", priority: TaskPriority.REFLEX, source: "maintenance", objective: "fight", parameters: {} });
    assert.equal(scheduler.claim()?.id, busy.id);
    const dusk = scheduler.enqueue({ type: "go_home", priority: TaskPriority.INTERRUPT, source: "maintenance", objective: "Head home before dark, to sleep there.", parameters: {}, workKey: "dusk-return" });
    watch.check();
    assert.equal(scheduler.queued.some((task) => task.id === dusk.id), false, "sealed: the trip home is called off");
    sealed = false;
    const again = scheduler.enqueue({ type: "go_home", priority: TaskPriority.INTERRUPT, source: "maintenance", objective: "Head home before dark, to sleep there.", parameters: {}, workKey: "dusk-return" });
    watch.check();
    assert.equal(scheduler.queued.some((task) => task.id === again.id), true, "in the open the trip home stands");
  } finally { watch.detach(); db.close(); }
});

test("NightShelterWatch does not enqueue a duplicate shelter when heal-in-shelter is already queued or active", () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  const bot = {
    entity: { position: { x: 499.5, y: 37, z: 334.5 } },
    health: 20,
    time: { timeOfDay: 13_500 },
    game: { dimension: "overworld" },
    isSleeping: false,
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
  } as never;
  const state = { home: { x: 499, y: 71, z: 340, dimension: "overworld" } } as never;
  const watch = new NightShelterWatch({ bot, bus, scheduler, state, config: {} as never, logger: pino({ level: "silent" }), now: () => 0 });
  try {
    scheduler.enqueue({ type: "night_shelter", priority: TaskPriority.INTERRUPT, source: "maintenance", objective: "heal", parameters: {}, workKey: "heal-in-shelter" });
    watch.check();
    assert.equal(scheduler.queued.filter((t) => t.type === "night_shelter").length, 1, "queued heal-in-shelter suppresses duplicate night_shelter");
    scheduler.claim();
    watch.check();
    assert.equal(scheduler.active?.workKey, "heal-in-shelter");
    assert.equal(scheduler.queued.filter((t) => t.type === "night_shelter").length, 0, "active heal-in-shelter suppresses duplicate night_shelter");
  } finally { watch.detach(); db.close(); }
});

test("NightShelterWatch waits for loaded feet block and detects water from blocks even when isInWater is false", () => {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  let feetBlock: { name: string; boundingBox: string } | null = null;
  const bot = {
    entity: { position: { x: 517.5, y: 18.8, z: 339.5 }, isInWater: false },
    health: 20,
    time: { timeOfDay: 21_283 },
    game: { dimension: "overworld" },
    isSleeping: false,
    blockAt: () => feetBlock,
  } as never;
  const state = { home: null } as never;
  const watch = new NightShelterWatch({ bot, bus, scheduler, state, config: {} as never, logger: pino({ level: "silent" }), now: () => 0 });
  try {
    watch.check();
    assert.equal(scheduler.active, null, "unloaded feet chunk does not activate night_shelter");
    assert.equal(scheduler.queued.length, 0, "unloaded feet chunk defers night_shelter");

    feetBlock = { name: "water", boundingBox: "empty" };
    watch.check();
    assert.equal(scheduler.active, null, "water at feet does not activate night_shelter");
    assert.equal(scheduler.queued.length, 0, "water at feet suppresses night_shelter even when entity.isInWater is false");

    feetBlock = { name: "bubble_column", boundingBox: "empty" };
    watch.check();
    assert.equal(scheduler.active, null, "bubble_column at feet does not activate night_shelter");
    assert.equal(scheduler.queued.length, 0, "bubble_column at feet suppresses night_shelter");

    feetBlock = { name: "air", boundingBox: "empty" };
    watch.check();
    const live = [scheduler.active, ...scheduler.queued].filter((t) => t?.type === "night_shelter");
    assert.equal(live.length, 1, "dry loaded ground triggers night_shelter");
  } finally { watch.detach(); db.close(); }
});

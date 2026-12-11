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

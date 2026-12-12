import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import pino from "pino";
import { EventBus } from "../events/bus.js";
import { AppDatabase } from "../memory/database.js";
import { MIGRATIONS } from "../memory/migrations.js";
import { TasksRepository } from "../memory/tasks.js";
import { Scheduler } from "./scheduler.js";
import { SelfDefenseReflex } from "./self-defense.js";
import { TaskPriority } from "./task.js";

function harness() {
  const db = new AppDatabase(":memory:");
  db.runMigrations(MIGRATIONS);
  const bus = new EventBus();
  const scheduler = new Scheduler({ bus, tasks: new TasksRepository(db) });
  const emitter = new EventEmitter();
  const self = { id: 1, type: "player", name: "CobbleBob", position: { x: 0, y: 64, z: 0 } };
  const bot = Object.assign(emitter, { entity: self, health: 20, entities: {} as Record<number, unknown> }) as unknown as Bot & { entities: Record<number, unknown> };
  let clock = 0;
  const reflex = new SelfDefenseReflex({ bot, bus, scheduler, logger: pino({ level: "silent" }), now: () => clock });
  return { db, bus, scheduler, bot, self, reflex, advance: (ms: number) => { clock += ms; } };
}

const activeType = (h: ReturnType<typeof harness>): string | undefined => h.scheduler.active?.type;
const zombie = (x: number, y = 64) => ({ id: 7, type: "hostile", name: "zombie", position: { x, y, z: 0 } });

test("unattributed projectile damage finds a nearby ranged threat and bypasses failed-pass cooldown", () => {
  const h = harness();
  try {
    h.reflex.attach();
    h.bot.entities[7] = { ...zombie(12), name: "skeleton" };
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self");
    h.scheduler.failActive("approach failed");
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self);
    assert.equal(activeType(h), "defend_self", "fresh damage cannot be ignored during passive cooldown");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("unattributed fall damage with no threat does not start a fight", () => {
  const h = harness();
  try {
    h.reflex.attach();
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self);
    assert.equal(activeType(h), undefined);
  } finally { h.reflex.detach(); h.db.close(); }
});

test("a zombie closing in triggers one emergency defense pass that preempts owner work", () => {
  const h = harness();
  try {
    const owner = h.scheduler.enqueue({ type: "collect_resource", priority: TaskPriority.FOREGROUND, source: "user", objective: "get logs", parameters: {} });
    assert.equal(h.scheduler.claim()?.id, owner.id);
    h.bot.entities[7] = zombie(10);
    h.reflex.scan();
    assert.equal(h.scheduler.queued.filter((task) => task.type === "defend_self").length, 0, "10 blocks away is not an attack");
    h.bot.entities[7] = zombie(4);
    h.reflex.scan();
    h.reflex.scan();
    const defense = h.scheduler.queued.filter((task) => task.type === "defend_self");
    assert.equal(defense.length, 1, "deduplicated");
    assert.equal(defense[0]?.priority, TaskPriority.REFLEX);
    assert.equal(h.scheduler.interruptPending, true, "owner work asked to pause");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("damage from a hostile triggers defense; a mob on another floor does not", () => {
  const h = harness();
  try {
    h.bot.entities[7] = zombie(3, 50);
    h.reflex.scan();
    assert.equal(h.scheduler.active, null, "a zombie 14 blocks below in the mine is not an attack");
    h.reflex.attach();
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self, { id: 9, type: "hostile", name: "skeleton", position: { x: 12, y: 64, z: 0 } });
    assert.equal(activeType(h), "defend_self");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("a failed pass stands the reflex down for a cooldown", () => {
  const h = harness();
  try {
    h.reflex.attach();
    h.bot.entities[7] = zombie(3);
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self");
    h.scheduler.failActive("could not approach the zombie");
    h.advance(5_000);
    h.reflex.scan();
    assert.equal(h.scheduler.active, null, "cooling down after a failure");
    h.advance(30_000);
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("the defense reflex preempts an emergency death-recovery trip", () => {
  const h = harness();
  try {
    const recovery = h.scheduler.enqueue({ type: "death_recovery", priority: TaskPriority.EMERGENCY, source: "system", objective: "Recover items", parameters: {} });
    assert.equal(h.scheduler.claim()?.id, recovery.id);
    h.bot.entities[7] = zombie(3);
    h.reflex.scan();
    assert.equal(h.scheduler.interruptPending, true, "death recovery is asked to pause for the fight");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("sealed in a night shelter, a nearby mob is ignored but damage still calls the reflex", () => {
  const h = harness();
  try {
    const shelter = h.scheduler.enqueue({ type: "night_shelter", priority: TaskPriority.INTERRUPT, source: "maintenance", objective: "dig in", parameters: {} });
    assert.equal(h.scheduler.claim()?.id, shelter.id);
    h.bot.entities[7] = { ...zombie(3), name: "creeper" };
    h.reflex.scan();
    assert.equal(h.scheduler.queued.filter((task) => task.type === "defend_self").length, 0, "a creeper in the next cave is behind solid ground");
    h.reflex.attach();
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self, zombie(1));
    assert.equal(h.scheduler.queued.filter((task) => task.type === "defend_self").length, 1);
  } finally { h.reflex.detach(); h.db.close(); }
});

test("an enderman nearby does not trigger the reflex; one that hits the bot does", () => {
  const h = harness();
  try {
    h.bot.entities[7] = { ...zombie(3), name: "enderman" };
    h.reflex.scan();
    assert.equal(h.scheduler.active, null, "looking at it is what provokes it");
    h.reflex.attach();
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self, { ...zombie(2), name: "enderman" });
    assert.equal(activeType(h), "defend_self");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("unchanged failed threats back off, while movement and new damage release defense", () => {
  const h = harness();
  try {
    h.reflex.attach();
    h.bot.entities[7] = zombie(3);
    h.reflex.scan();
    h.scheduler.failActive("stalled");
    h.advance(30_000);
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self");
    h.scheduler.failActive("still stalled");
    h.advance(30_000);
    h.reflex.scan();
    assert.equal(activeType(h), undefined, "second unchanged failure backs off for a minute");
    h.self.position.z = 4;
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self", "moving away releases the old failure context");
    h.scheduler.failActive("failed after moving");
    (h.bot as unknown as EventEmitter).emit("entityHurt", h.self, h.bot.entities[7]);
    assert.equal(activeType(h), "defend_self", "actual damage bypasses backoff");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("a new attacker bypasses another mob's failed-defense cooldown", () => {
  const h = harness();
  try {
    h.reflex.attach();
    h.bot.entities[7] = zombie(3);
    h.reflex.scan();
    h.scheduler.failActive("stalled");
    h.bot.entities[8] = { ...zombie(1), id: 8 };
    h.reflex.scan();
    assert.equal(activeType(h), "defend_self");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("dead and invalid entities cannot repeatedly trigger passive defense", () => {
  const h = harness();
  try {
    h.bot.entities[7] = { ...zombie(3), health: 0 };
    h.bot.entities[8] = { ...zombie(2), id: 8, isValid: false };
    h.reflex.scan();
    assert.equal(activeType(h), undefined);
  } finally { h.reflex.detach(); h.db.close(); }
});

test("walled in, mobs outside the cell do not re-trigger the reflex; damage still does", () => {
  // 2026-12-11 12:44: sealed at full health with four zombies outside, the
  // reflex walled in again once a second for as long as they stayed.
  const h = harness();
  try {
    // The bot's cell and the open diagonal cell the zombie stands in are air.
    const sealed = (x: number, y: number, z: number): boolean => !(((x === 0 && z === 0) || (x === 1 && z === 1)) && (y === 64 || y === 65));
    (h.bot as unknown as { blockAt: (v: { x: number; y: number; z: number }) => { name: string } }).blockAt = (v) => (sealed(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) ? { name: "stone", boundingBox: "block" } : { name: "air", boundingBox: "empty" }) as never;
    h.self.position = { x: 0.5, y: 64, z: 0.5 };
    // Diagonal, beside the corner: the sight line passes between two wall
    // blocks through the open corner cell.
    h.bot.entities[7] = { id: 7, type: "hostile", name: "zombie", position: { x: 1.5, y: 64, z: 1.5 } };
    h.reflex.scan();
    const defending = (): number => h.scheduler.queued.filter((task) => task.type === "defend_self").length + (activeType(h) === "defend_self" ? 1 : 0);
    assert.equal(defending(), 0, "sealed: the zombie cannot reach");
    (h.bot as unknown as { blockAt: (v: { x: number; y: number; z: number }) => { name: string } }).blockAt = (v) => (Math.floor(v.y) >= 64 ? { name: "air", boundingBox: "empty" } : { name: "stone", boundingBox: "block" }) as never;
    h.reflex.scan();
    assert.equal(defending(), 1, "open: the reflex fires");
  } finally { h.reflex.detach(); h.db.close(); }
});

test("walled in, a creeper beside the cell still calls the reflex", () => {
  // Death 556 (2026-12-11): walled in at 19 health, killed through the wall
  // by a creeper that blew beside the cell.
  const h = harness();
  try {
    h.self.position = { x: 0.5, y: 64, z: 0.5 };
    const sealed = (x: number, y: number, z: number): boolean => !(x === 0 && z === 0 && (y === 64 || y === 65));
    (h.bot as unknown as { blockAt: (v: { x: number; y: number; z: number }) => unknown }).blockAt = (v) => (sealed(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) ? { name: "stone", boundingBox: "block" } : { name: "air", boundingBox: "empty" });
    h.bot.entities[9] = { id: 9, type: "hostile", name: "creeper", position: { x: 2.5, y: 64, z: 0.5 } };
    h.reflex.scan();
    const defending = h.scheduler.queued.filter((task) => task.type === "defend_self").length + (activeType(h) === "defend_self" ? 1 : 0);
    assert.equal(defending, 1);
  } finally { h.reflex.detach(); h.db.close(); }
});

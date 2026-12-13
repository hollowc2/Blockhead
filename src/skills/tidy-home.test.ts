import assert from "node:assert/strict";
import { test } from "node:test";
import { Vec3 } from "vec3";
import minecraftData from "minecraft-data";
import { WorldActionExecutor, type WorldMutation } from "../agent/world-actions.js";
import { TidyHomeRunner } from "./tidy-home.js";

/** Home at 24,66,-43 on flat dirt, with crafting tables at `tables`. */
function homeBot(tables: Vec3[], doorAbove?: Vec3) {
  const live = new Set(tables.map(String));
  const dug: string[] = [];
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, health: 20, entities: {},
    entity: { position: new Vec3(24.5, 66, -42.5), onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = live.has(String(p)) ? "crafting_table" : doorAbove !== undefined && p.equals(doorAbove) ? "oak_door" : p.y <= 65 ? "dirt" : "air";
      return { position: p, name, boundingBox: name === "air" || name === "oak_door" ? "empty" : "block", getProperties: () => ({}) };
    },
    findBlocks: ({ point, maxDistance }: { point: Vec3; maxDistance: number }) =>
      [...live].map(key => new Vec3(...(key.slice(1, -1).split(", ").map(Number) as [number, number, number]))).filter(cell => cell.distanceTo(point) <= maxDistance),
    dig: async (block: { position: Vec3 }) => { live.delete(String(block.position)); dug.push(String(block.position)); },
    tool: { equipForBlock: async () => {} },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => {} },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
  } as any;
  return { bot, dug, live };
}

const state = { home: { x: 24, y: 66, z: -43, dimension: "overworld" } } as any;
const logger = { info: () => {}, warn: () => {} } as any;

test("tidying picks up every spare crafting table but the one nearest home", async () => {
  // 2026-12-08: 44 tables around home, two of them walls of the pocket that
  // held the bot for 7 hours.
  const station = new Vec3(24, 66, -42);
  const spare = [new Vec3(23, 66, -42), new Vec3(22, 66, -41), new Vec3(26, 66, -44)];
  const { bot, dug, live } = homeBot([station, ...spare]);
  const runner = new TidyHomeRunner({ bot, state, logger });
  assert.equal(runner.spareTables().length, 3);
  const mutations: WorldMutation[] = [];
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("tidy", signal, () => runner.run(), { beforeMutation: (mutation) => { mutations.push(mutation); } });
  assert.equal(result.status, "completed");
  assert.equal(result.data?.taken, 3);
  assert.deepEqual([...live], [String(station)], "the station table stays");
  assert.equal(dug.length, 3);
  assert.ok(mutations.filter(m => m.action === "dig").every(m => m.spareStation === true), "digs are marked as spare-station pickups for the policy");
  assert.equal(runner.spareTables().length, 0);
});

test("a table holding up a door is not spare", () => {
  const { bot } = homeBot([new Vec3(24, 66, -42), new Vec3(22, 66, -41)], new Vec3(22, 67, -41));
  assert.equal(new TidyHomeRunner({ bot, state, logger }).spareTables().length, 0);
});

test("drops lying around home are home's to pick up; far drops and mobs are not", () => {
  // 2026-12-13: a creeper blast took both home chests and 15 stacks of the
  // bot's stores lay on the ground until they despawned.
  const { bot } = homeBot([]);
  bot.entities = {
    1: { name: "item", type: "object", position: new Vec3(27.4, 66, -40.2) },
    2: { name: "item", type: "object", position: new Vec3(24.6, 66, -43.3) },
    3: { name: "item", type: "object", position: new Vec3(24, 66, -73) },
    4: { name: "zombie", type: "hostile", position: new Vec3(25, 66, -43) },
  };
  const drops = new TidyHomeRunner({ bot, state, logger }).homeDrops();
  assert.deepEqual(drops.map(String), [String(new Vec3(24.6, 66, -43.3)), String(new Vec3(27.4, 66, -40.2))], "the two near piles, nearest home first");
});

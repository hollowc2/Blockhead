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

test("entranceObstructions and interiorObstructions find own-placed and natural blockers without touching doors, chests, or foreign planks", () => {
  // Home at (499,71,340): door at (499,71..72,343), approach at z=344..345, interior y=72.
  const blocks: Record<string, string> = {
    "499,71,343": "oak_door",
    "499,72,343": "oak_door",
    "499,73,345": "birch_planks", // own-placed shifted wall
    "499,72,345": "oak_planks",   // own-placed shifted wall
    "499,71,344": "dirt",         // natural fill in front of door
    "498,72,340": "birch_planks", // own-placed shifted interior wall
    "500,72,340": "oak_planks",   // NOT in placedBlocks -> protected player build
    "498,72,342": "chest",        // protected container
  };
  const ownPlaced = new Set(["499,73,345", "499,72,345", "498,72,340"]);
  const bot = {
    registry: minecraftData("1.21.4"),
    game: { dimension: "overworld" },
    entity: { position: new Vec3(495.5, 71, 340.5), onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = blocks[`${p.x},${p.y},${p.z}`] ?? (p.y <= 70 ? "oak_planks" : "air");
      return { position: p, name, boundingBox: name === "air" || name === "oak_door" ? "empty" : "block" };
    },
  } as any;
  const homeState = { worldId: 1, home: { x: 499, y: 71, z: 340, dimension: "overworld" } } as any;
  const placedBlocks = {
    placedHere: (_wid: number, _dim: string, cell: { x: number; y: number; z: number }, name: string) =>
      ownPlaced.has(`${cell.x},${cell.y},${cell.z}`) && blocks[`${cell.x},${cell.y},${cell.z}`] === name,
  } as any;
  const runner = new TidyHomeRunner({ bot, state: homeState, logger, placedBlocks });
  assert.deepEqual(
    runner.entranceObstructions().map((v) => `${v.x},${v.y},${v.z}`),
    ["499,73,345", "499,72,345", "499,71,344"],
  );
  assert.deepEqual(
    runner.interiorObstructions().map((v) => `${v.x},${v.y},${v.z}`),
    ["498,72,340"],
  );
});

test("the bot's own blocks around the house that are not the house are clutter, top down", () => {
  // 2026-12-19: a second plank shell one block off the house, and a sealed
  // gap between the two that held the bot for 34 hours.
  const blocks = new Map<string, string>([
    ["28,68,-41", "oak_planks"], // stray shell wall: own block, not the base
    ["28,70,-41", "oak_planks"], // its roof, higher: taken first
    ["21,66,-43", "oak_planks"], // a base wall cell: kept
    ["28,67,-41", "cobblestone"], // own cobblestone pillar
    ["29,67,-41", "stone"], // natural stone the bot never placed: kept
    ["26,67,-45", "oak_planks"], // holds up a torch: kept
    ["26,68,-45", "torch"],
    ["24,66,-30", "oak_planks"], // too far from the house
  ]);
  const own = new Set(["28,68,-41", "28,70,-41", "21,66,-43", "28,67,-41", "26,67,-45", "24,66,-30"]);
  const bot = {
    entity: { position: new Vec3(24.5, 66, -42.5) },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? (p.y <= 65 ? "dirt" : "air");
      return { position: p, name, boundingBox: name === "air" || name === "torch" ? "empty" : "block" };
    },
  } as any;
  const placedBlocks = { placedHere: (_w: number, _d: string, c: { x: number; y: number; z: number }) => own.has(`${c.x},${c.y},${c.z}`) } as any;
  const runner = new TidyHomeRunner({ bot, state: { ...state, worldId: 1 }, logger, placedBlocks });
  assert.deepEqual(runner.strayClutter().map(c => `${c.x},${c.y},${c.z}`), ["28,70,-41", "28,68,-41", "28,67,-41"]);
});

test("ground around the house is put back lowest first, never in the house, over crops or beside water", () => {
  // Home 24,66,-43: ground level is y=65. A crater east of the house.
  const blocks = new Map<string, string>();
  const at = (x: number, y: number, z: number): string => `${x},${y},${z}`;
  // Crater: columns x=28..30, z=-43 dug down to y=63 (solid at 62).
  for (const x of [28, 29, 30]) for (const y of [63, 64, 65]) blocks.set(at(x, y, -43), "air");
  blocks.set(at(30, 63, -43), "water"); // a pool in the crater bottom
  blocks.set(at(24, 64, -43), "air"); // a hole under the house: build_base's floor job
  blocks.set(at(24, 65, -43), "air");
  blocks.set(at(20, 65, -48), "air"); // over farmland
  blocks.set(at(20, 64, -48), "farmland");
  const bot = {
    entity: { position: new Vec3(28.5, 66, -40.5) },
    inventory: { items: () => [{ name: "cobblestone", count: 64 }] },
    blockAt: (v: Vec3) => {
      const p = v.floored();
      const name = blocks.get(at(p.x, p.y, p.z)) ?? (p.y <= 65 ? "dirt" : "air");
      return { position: p, name, boundingBox: /air|water/.test(name) ? "empty" : "block" };
    },
  } as any;
  const runner = new TidyHomeRunner({ bot, state, logger });
  const cells = runner.groundCells().map(c => at(c.x, c.y, c.z));
  // 29,63 (beside the pool at 30,63) and 30,64 (over the pool) are left alone.
  assert.deepEqual(cells, ["28,63,-43"], "only the supported bottom cell clear of water");
  assert.ok(runner.groundWork() > 0);
});

test("a stray door of the bot's own is clutter; the house door is not", () => {
  // 2026-12-20 13:00: the bot woke in a stray shell's doorway, bed on one
  // side and a six-block drop on the other, and no trip could start.
  const blocks = new Map<string, string>([
    ["26,66,-38", "oak_door"], ["26,67,-38", "oak_door"], // stray shell door
    ["24,66,-40", "oak_door"], ["24,67,-40", "oak_door"], // the house door
  ]);
  const own = new Set(["26,66,-38", "24,66,-40"]);
  const bot = {
    entity: { position: new Vec3(24.5, 66, -42.5) },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? (p.y <= 65 ? "dirt" : "air");
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as any;
  const placedBlocks = { placedHere: (_w: number, _d: string, c: { x: number; y: number; z: number }) => own.has(`${c.x},${c.y},${c.z}`) } as any;
  const runner = new TidyHomeRunner({ bot, state: { ...state, worldId: 1 }, logger, placedBlocks });
  assert.deepEqual(runner.strayClutter().map(c => `${c.x},${c.y},${c.z}`), ["26,66,-38"]);
});

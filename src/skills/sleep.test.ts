import assert from "node:assert/strict";
import { test } from "node:test";
import { Vec3 } from "vec3";
import minecraftData from "minecraft-data";
import { WorldActionExecutor, type WorldMutation } from "../agent/world-actions.js";
import { UtilityRunner } from "./utility.js";

/** Home at 24,66,-43; a white bed with its foot at 24,66,-44 and head at 25,66,-44. */
function bedroomBot(timeOfDay: number, cells: Record<string, string>) {
  const world = new Map(Object.entries(cells));
  const dug: string[] = [];
  let slept = false;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, health: 20, food: 20, entities: {},
    time: { timeOfDay }, isRaining: false, thunderState: 0, isSleeping: false,
    entity: { position: new Vec3(24.5, 66, -42.5), onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = world.get(String(p)) ?? (p.y <= 65 ? "dirt" : "air");
      const part = String(p) === String(new Vec3(25, 66, -44)) ? "head" : "foot";
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block", getProperties: () => (name.endsWith("bed") ? { part, facing: "east" } : {}) };
    },
    findBlocks: ({ matching }: { matching: (block: unknown) => boolean }) =>
      [...world.keys()].map(key => new Vec3(...(key.slice(1, -1).split(", ").map(Number) as [number, number, number])))
        .filter(cell => matching(bot.blockAt(cell))),
    dig: async (block: { position: Vec3 }) => { world.delete(String(block.position)); dug.push(String(block.position)); },
    sleep: async () => {
      if (bot.time.timeOfDay < 12_541) throw new Error("it's not night and it's not a thunderstorm");
      if (world.get(String(new Vec3(25, 67, -44))) !== undefined) throw new Error("bot is not sleeping");
      slept = true;
    },
    wake: async () => {},
    tool: { equipForBlock: async () => {} },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => {} },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
  } as any;
  return { bot, dug, slept: () => slept };
}

const state = { home: { x: 24, y: 66, z: -43, dimension: "overworld" } } as any;
const logger = { info: () => {}, warn: () => {} } as any;
const bed = { "(24, 66, -44)": "white_bed", "(25, 66, -44)": "white_bed" };

async function sleepIn(bot: any) {
  const runner = new UtilityRunner({ bot, state, config: {} as any, storage: {} as any, logger });
  const mutations: WorldMutation[] = [];
  const result = await new WorldActionExecutor().run("sleep", new AbortController().signal, () => runner.sleep(), { beforeMutation: (mutation) => { mutations.push(mutation); } });
  return { result, mutations };
}

test("a block over the bed's head is cleared before sleeping", async () => {
  // 2026-12-09: cobblestone at 25,67,-44 sat on the home bed's head; every
  // night the server refused the bed ("bot is not sleeping") and the bot
  // spent the night outside, dying 13 times in 15 hours.
  const { bot, dug, slept } = bedroomBot(18_000, { ...bed, "(25, 67, -44)": "cobblestone" });
  const { result, mutations } = await sleepIn(bot);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(dug, ["(25, 67, -44)"]);
  assert.ok(mutations.some(m => m.action === "dig" && m.bedHeadroom === true), "the dig is marked as bed headroom for the policy");
  assert.equal(slept(), true);
});

test("at dawn the sleep task stands down instead of failing", async () => {
  const { bot, slept } = bedroomBot(23_600, bed);
  const { result } = await sleepIn(bot);
  assert.equal(result.ok, true);
  assert.equal(slept(), false);
});

test("banking spare bread before bed never keeps the bot out of it", async () => {
  // 2026-12-15: no food reached the chest all day; each death took it all.
  // With no chest to be found the deposit fails, and the bot still sleeps.
  const { bot, slept } = bedroomBot(18_000, bed);
  bot.inventory.items = () => [{ name: "bread", count: 40, type: 1 }];
  const { result } = await sleepIn(bot);
  assert.equal(result.ok, true, result.message);
  assert.equal(slept(), true);
});

test("at the bed early in the dusk the bot waits for bedtime instead of failing", async (t) => {
  // Death 681 (2026-12-15 17:21): 75 s at the bed ran out before bedtime.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { bot, slept } = bedroomBot(10_500, bed);
  const run = sleepIn(bot);
  // Bedtime comes 102 s in (2041 ticks); the fixed wait gave up at 75 s.
  for (let s = 0; s < 110; s += 1) { await new Promise((resolve) => setImmediate(resolve)); t.mock.timers.tick(1_000); bot.time.timeOfDay += 20; }
  const { result } = await run;
  assert.equal(result.ok, true, result.message);
  assert.equal(slept(), true);
});

test("monsters by the bed are waited out instead of failing the night", async (t) => {
  // 2026-12-16 05:54: three failures in two seconds, sleep held ten minutes.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { bot, slept } = bedroomBot(18_000, bed);
  let refusals = 2;
  const sleep = bot.sleep;
  bot.sleep = async (...args: unknown[]) => { if (refusals-- > 0) throw new Error("there are monsters nearby"); return sleep(...args); };
  const run = sleepIn(bot);
  for (let s = 0; s < 20; s += 1) { await new Promise((resolve) => setImmediate(resolve)); t.mock.timers.tick(1_000); }
  const { result } = await run;
  assert.equal(result.ok, true, result.message);
  assert.equal(slept(), true);
});

test("a sleep task resumed in broad day stands down at once", async () => {
  // 2026-12-16 09:04: resumed after a restart, it waited three minutes and failed.
  const { bot, slept } = bedroomBot(1_000, bed);
  const { result } = await sleepIn(bot);
  assert.equal(result.ok, true);
  assert.equal(slept(), false);
});

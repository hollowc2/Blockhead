import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { WorldActionExecutor } from "../agent/world-actions.js";
import { DAWN_TICK, UtilityRunner } from "./utility.js";

function makeSleepBot(timeOfDay: number, sleepImpl: () => Promise<void>): Bot {
  const bedPos = new Vec3(0, 64, 0);
  const bedBlock = {
    name: "white_bed",
    position: bedPos,
    boundingBox: "block",
    getProperties: () => ({ part: "head" }),
  };
  return {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    game: { dimension: "overworld", gameMode: "survival" },
    registry: minecraftData("1.21.4"),
    time: { timeOfDay },
    isRaining: false,
    thunderState: 0,
    isSleeping: false,
    inventory: { items: () => [] },
    findBlocks: () => [bedPos],
    blockAt: (at: Vec3) => {
      const f = at.floored();
      if (f.x === 0 && f.y === 64 && f.z === 0) return bedBlock;
      return { name: "air", position: f, boundingBox: "empty" };
    },
    sleep: sleepImpl,
    wake: async () => undefined,
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => {} },
  } as unknown as Bot;
}

test("UtilityRunner.sleep retries transient 'bot is not sleeping' errors at night and succeeds", async () => {
  let calls = 0;
  const bot = makeSleepBot(14_000, async () => {
    calls += 1;
    if (calls === 1) throw new Error("bot is not sleeping");
  });
  const runner = new UtilityRunner({
    bot,
    state: { home: { x: 0, y: 64, z: 0, dimension: "overworld" } } as never,
    config: {} as never,
    storage: {} as never,
    logger: pino({ level: "silent" }),
  });
  const result = await new WorldActionExecutor().run("sleep-retry", new AbortController().signal, (lease) =>
    runner.sleep({ signals: { signal: lease.signal, cancelled: false, checkpoint: () => true } as never }));
  assert.equal(result.ok, true, result.message);
  assert.equal(calls, 2);
});

test("UtilityRunner.sleep treats 'bot is not sleeping' after dawn as morning already", async () => {
  let calls = 0;
  const bot = makeSleepBot(14_000, async () => {
    calls += 1;
    bot.time.timeOfDay = DAWN_TICK + 1;
    throw new Error("bot is not sleeping");
  });
  const runner = new UtilityRunner({
    bot,
    state: { home: { x: 0, y: 64, z: 0, dimension: "overworld" } } as never,
    config: {} as never,
    storage: {} as never,
    logger: pino({ level: "silent" }),
  });
  const result = await new WorldActionExecutor().run("sleep-dawn", new AbortController().signal, (lease) =>
    runner.sleep({ signals: { signal: lease.signal, cancelled: false, checkpoint: () => true } as never }));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.message, "Morning already.");
  assert.equal(calls, 1);
});

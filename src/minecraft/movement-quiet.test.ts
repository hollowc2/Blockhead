import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { quietPathfinder } from "./movement.js";

/** A pathfinder whose `digging` flag clears the way mineflayer-pathfinder's does. */
function fakeBot(options: { mining: boolean; settlesAfterMs?: number }) {
  const bot = new EventEmitter() as EventEmitter & { pathfinder: unknown; targetDigBlock: unknown; goals: unknown[] };
  let digging = options.mining;
  bot.goals = [];
  bot.targetDigBlock = null;
  bot.pathfinder = {
    isMoving: () => false,
    isMining: () => digging,
    setGoal: (goal: unknown) => {
      bot.goals.push(goal);
      // resetPath: with a dig flagged, wait for it to report stopping.
      if (digging) bot.once("diggingAborted", () => { digging = false; });
      if (options.settlesAfterMs !== undefined) setTimeout(() => { digging = false; }, options.settlesAfterMs);
    },
  };
  return bot;
}

test("an idle pathfinder is left alone", async () => {
  const bot = fakeBot({ mining: false });
  await quietPathfinder(bot as never);
  assert.deepEqual(bot.goals, []);
});

test("a pathfinder dig in flight is stopped and allowed to settle", async () => {
  const bot = fakeBot({ mining: true, settlesAfterMs: 100 });
  await quietPathfinder(bot as never);
  assert.deepEqual(bot.goals, [null]);
  assert.equal((bot.pathfinder as { isMining: () => boolean }).isMining(), false);
});

test("a mining flag stuck with no dig in flight is cleared", async () => {
  // 2026-12-15: 112 climb digs on one stone at 512,54,333 aborted in two minutes.
  const bot = fakeBot({ mining: true });
  await quietPathfinder(bot as never);
  assert.equal((bot.pathfinder as { isMining: () => boolean }).isMining(), false);
});

test("a pathfinder still holding a goal is stopped even while idle", async () => {
  const bot = fakeBot({ mining: false });
  (bot.pathfinder as { goal: unknown }).goal = { x: 499, y: 71, z: 340 };
  await quietPathfinder(bot as never);
  assert.deepEqual(bot.goals, [null]);
});

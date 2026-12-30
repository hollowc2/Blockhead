import assert from "node:assert/strict";
import { test } from "node:test";
import { WorldActionExecutor } from "../agent/world-actions.js";
import { EventEmitter } from "node:events";
import { craftRecipe, deposit, equipItem, equipToolForBlock, openContainer, placeBlock } from "./primitives.js";
import { placeItemAt, type PlacementSpot } from "./world.js";

test("a hanging container mutation retains the lease until the plugin settles", async () => {
  const executor = new WorldActionExecutor();
  const controller = new AbortController();
  let settleDeposit!: () => void;
  let replacementStarted = false;
  const bot = {
    openContainer: async () => ({
      deposit: () => new Promise<void>((resolve) => { settleDeposit = resolve; }),
      withdraw: async () => undefined,
      close: async () => undefined,
    }),
  } as any;

  const first = executor.run("hanging-window", controller.signal, async () => {
    const window = await openContainer(bot, {} as any);
    await deposit(window, 1, null, 1);
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const replacement = executor.run("replacement-window", new AbortController().signal, async () => {
    replacementStarted = true;
  });
  controller.abort(new Error("window cancelled"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(replacementStarted, false);
  settleDeposit();
  await assert.rejects(first, /window cancelled|aborted/i);
  await replacement;
  assert.equal(replacementStarted, true);
  assert.equal(executor.activeOwner, null);
});

test("window adapters reject an already-aborted signal before mutation", async () => {
  const executor = new WorldActionExecutor();
  const controller = new AbortController();
  controller.abort(new Error("missing window"));
  let opened = false;
  const bot = { openContainer: async () => { opened = true; return {} as any; } } as any;
  await assert.rejects(
    executor.run("aborted-window", controller.signal, async () => openContainer(bot, {} as any, controller.signal)),
    /missing window|aborted/i,
  );
  assert.equal(opened, false);
});

test("an explicit signal cannot bypass the active lease requirement", async () => {
  let opened = false;
  const bot = { openContainer: async () => { opened = true; return {} as any; } } as any;
  await assert.rejects(openContainer(bot, {} as any, new AbortController().signal), /active scheduler lease/);
  assert.equal(opened, false);
});

test("crafting is rejected outside a scheduler lease", async () => {
  let crafted = false;
  const bot = { craft: async () => { crafted = true; } } as any;
  await assert.rejects(craftRecipe(bot, {} as any, 1, undefined, new AbortController().signal), /active scheduler lease/);
  assert.equal(crafted, false);
});

test("window mutations retain the opened block for each policy recheck", async () => {
  const executor = new WorldActionExecutor();
  const seen: Array<{ action: string; point?: { x: number; y: number; z: number } }> = [];
  const bot = {
    openContainer: async () => ({ deposit: async () => undefined, close: async () => undefined }),
  } as any;
  const block = { name: "chest", position: { x: 9, y: 64, z: -3 } } as any;
  await executor.run("window-policy-point", new AbortController().signal, async () => {
    const window = await openContainer(bot, block);
    await deposit(window, 1, null, 1);
  }, { beforeMutation: (mutation) => seen.push({ action: mutation.action, point: mutation.point }) });
  assert.deepEqual(seen, [
    { action: "container", point: block.position },
    { action: "container", point: block.position },
  ]);
});

test("placement waits for a late authoritative block update and reports every poll", async () => {
  const executor = new WorldActionExecutor();
  const controller = new AbortController();
  const item = { name: "oak_planks", count: 1 } as any;
  const target = { x: 2, y: 64, z: 2 };
  const reference = { name: "stone", position: { x: 2, y: 63, z: 2 } } as any;
  let polls = 0;
  let placed = false;
  const observations: string[] = [];
  const bot = {
    inventory: { items: () => [item] },
    equip: async () => undefined,
    placeBlock: async () => { placed = true; },
    blockAt: () => {
      polls += 1;
      return placed && polls >= 3 ? { name: "oak_planks", boundingBox: "block", position: target } as any : { name: "air", boundingBox: "empty", position: target } as any;
    },
  } as any;
  const spot: PlacementSpot = { position: target as any, reference, face: { x: 0, y: 1, z: 0 } as any };
  const result = await executor.run("late-placement", controller.signal, async () => placeItemAt(bot, item, spot, controller.signal, {
    onPoll: (observation) => observations.push(observation.block?.name ?? "null"),
  }));
  assert.equal(result?.name, "oak_planks");
  assert.deepEqual(observations.slice(0, 3), ["air", "air", "oak_planks"]);
  assert.equal(placed, true);
});

test("a placement error still checks whether the server accepted the block", async () => {
  const executor = new WorldActionExecutor();
  const controller = new AbortController();
  const item = { name: "oak_planks", count: 1 } as any;
  const target = { x: 4, y: 64, z: 4 };
  const bot = {
    inventory: { items: () => [item] },
    equip: async () => undefined,
    placeBlock: async () => { throw Object.assign(new Error("client acknowledgement lost"), { acceptedByServer: true }); },
    blockAt: () => ({ name: "oak_planks", boundingBox: "block", position: target } as any),
  } as any;
  const spot: PlacementSpot = { position: target as any, reference: { name: "stone", position: { x: 4, y: 63, z: 4 } } as any, face: { x: 0, y: 1, z: 0 } as any };
  const result = await executor.run("accepted-after-error", controller.signal, async () => placeItemAt(bot, item, spot, controller.signal));
  assert.equal(result?.name, "oak_planks");
});

test("placement skips an equip round-trip when the requested item is already held", async () => {
  const executor = new WorldActionExecutor();
  const item = { name: "stone_bricks", count: 1 } as any;
  let equips = 0;
  const target = { x: 6, y: 64, z: 6 };
  const bot = {
    heldItem: item,
    inventory: { items: () => [item] },
    equip: async () => { equips += 1; },
    placeBlock: async () => undefined,
    blockAt: () => ({ name: "stone_bricks", boundingBox: "block", position: target } as any),
  } as any;
  const spot: PlacementSpot = { position: target as any, reference: { name: "stone", position: { x: 6, y: 63, z: 6 } } as any, face: { x: 0, y: 1, z: 0 } as any };
  const result = await executor.run("held-placement", new AbortController().signal, async () => placeItemAt(bot, item, spot));
  assert.equal(result?.name, "stone_bricks");
  assert.equal(equips, 0);
});

test("placement confirmation supports a bounded fast polling policy", async () => {
  const executor = new WorldActionExecutor();
  const item = { name: "stone_bricks", count: 1 } as any;
  const target = { x: 8, y: 64, z: 8 };
  let polls = 0;
  const bot = {
    inventory: { items: () => [item] },
    equip: async () => undefined,
    placeBlock: async () => undefined,
    blockAt: () => {
      polls += 1;
      return { name: "air", boundingBox: "empty", position: target } as any;
    },
  } as any;
  const spot: PlacementSpot = { position: target as any, reference: { name: "stone", position: { x: 8, y: 63, z: 8 } } as any, face: { x: 0, y: 1, z: 0 } as any };
  const result = await executor.run("fast-placement-poll", new AbortController().signal, async () => placeItemAt(bot, item, spot, undefined, { maxPolls: 3, pollIntervalMs: 1 }));
  assert.equal(result, null);
  assert.equal(polls, 3);
});

test("a placement waits for the server to take the block out of the hand", async () => {
  const executor = new WorldActionExecutor();
  const inventory = Object.assign(new EventEmitter(), { hotbarStart: 36, slots: [] as any[] });
  inventory.slots[36] = { name: "dirt", count: 1 };
  const bot = { inventory, quickBarSlot: 0, game: { gameMode: "survival" }, placeBlock: async () => undefined } as any;
  setTimeout(() => {
    inventory.slots[36] = null;
    inventory.emit("updateSlot", 36, { name: "dirt", count: 1 }, null);
  }, 30);
  const started = Date.now();
  await executor.run("hand-spent", new AbortController().signal, async () => placeBlock(bot, { position: { x: 0, y: 63, z: 0 } } as any, { x: 0, y: 1, z: 0 } as any));
  assert.equal(inventory.slots[36], null);
  assert.ok(Date.now() - started >= 25);
  assert.equal(inventory.listenerCount("updateSlot"), 0);
});

test("equipToolForBlock waits for an in-flight auto-eat meal to finish", async () => {
  const executor = new WorldActionExecutor();
  const autoEat = Object.assign(new EventEmitter(), { isEating: true });
  const events: string[] = [];
  const bot = {
    autoEat,
    tool: { equipForBlock: async () => { events.push("equip"); } },
  } as any;
  const run = executor.run("tool-waits-eat", new AbortController().signal, () =>
    equipToolForBlock(bot, { name: "stone", position: { x: 1, y: 64, z: 1 } } as any));
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(events, [], "tool equip waits while autoEat.isEating is true");
  autoEat.isEating = false;
  autoEat.emit("eatFinish");
  await run;
  assert.deepEqual(events, ["equip"]);
  assert.equal(autoEat.listenerCount("eatFinish"), 0);
  assert.equal(autoEat.listenerCount("eatFail"), 0);
});

test("equipItem yields for non-sword items during auto-eat, skips yield for swords, and respects abort", async () => {
  const executor = new WorldActionExecutor();
  const autoEat = Object.assign(new EventEmitter(), { isEating: true });
  const equipped: string[] = [];
  const cobble = { name: "cobblestone", slot: 36 } as any;
  const sword = { name: "iron_sword", slot: 37 } as any;
  const bot = {
    autoEat,
    inventory: { items: () => [cobble, sword] },
    equip: async (item: { name: string }) => { equipped.push(item.name); },
  } as any;

  // Sword skips yield immediately.
  await executor.run("sword-skips-eat", new AbortController().signal, () => equipItem(bot, sword));
  assert.deepEqual(equipped, ["iron_sword"]);

  // Non-sword waits for eatFinish.
  const cobbleRun = executor.run("cobble-waits-eat", new AbortController().signal, () => equipItem(bot, cobble));
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(equipped, ["iron_sword"]);
  autoEat.isEating = false;
  autoEat.emit("eatFinish");
  await cobbleRun;
  assert.deepEqual(equipped, ["iron_sword", "cobblestone"]);

  // Abort during yield throws without calling bot.equip.
  autoEat.isEating = true;
  const controller = new AbortController();
  const abortRun = executor.run("cobble-abort-eat", controller.signal, () => equipItem(bot, cobble, controller.signal));
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  controller.abort(new Error("cancelled while eating"));
  await assert.rejects(abortRun, /cancelled while eating|aborted/i);
  assert.deepEqual(equipped, ["iron_sword", "cobblestone"]);
  assert.equal(autoEat.listenerCount("eatFinish"), 0);
  assert.equal(autoEat.listenerCount("eatFail"), 0);
});

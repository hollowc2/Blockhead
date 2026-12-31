import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import { withWorldActionLease } from "../agent/world-actions.js";
import type { StorageRepository } from "../memory/storage.js";
import { adoptHomeChests, chestOpenableAt, countStoredItems, measureStorage, findHomeChest, deliverCarried, describeDeliveryFailure, homeStorageUnloaded, rememberChestContents, pruneBlockedChests, withdrawFirstOfEach } from "./containers.js";
import { junkToShed, MIN_FREE_SLOTS_FOR_GATHER } from "./inventory.js";

function leased<T>(action: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return withWorldActionLease({ owner: "containers-test", signal: controller.signal, acknowledged: Promise.resolve() }, action);
}

const silent = { warn() {}, info() {}, debug() {} } as unknown as Logger;
const state = { worldId: 1, home: null, protectedRegion: null } as unknown as AgentState;
const CHEST = { x: 67, y: 96, z: 49 };
const storage = {
  listByCategory: () => [{ ...CHEST }],
  list: () => [{ ...CHEST }],
  register() {},
} as unknown as StorageRepository;

/** A bot standing at `at`, carrying `coal` coal, next to (or far from) the home chest. */
function fakeBot(at: Vec3, coal: number, chestExists = true) {
  const carried = [{ name: "coal", count: coal }];
  const opened: string[] = [];
  const bot = {
    entity: { position: at },
    registry: { itemsByName: { coal: { id: 1 } } },
    inventory: { items: () => carried.filter((item) => item.count > 0) },
    findBlocks: () => [],
    blockAt: (pos: Vec3) =>
      chestExists && pos.x === CHEST.x && pos.y === CHEST.y && pos.z === CHEST.z
        ? { name: "chest", position: new Vec3(CHEST.x, CHEST.y, CHEST.z) }
        : null,
    openContainer: async () => {
      opened.push("chest");
      return {
        deposit: async (_id: number, _meta: null, count: number) => { carried[0]!.count -= count; },
        close: async () => {},
      };
    },
  };
  return { bot: bot as unknown as Bot, opened };
}

test("a chest beyond window reach is reported unreachable, never 'no chest'", async () => {
  // Live 2026-10-04 15:07: returnHome stopped 5.5 blocks from the chest at
  // 67,96,49; the open failed and the owner was told there was no chest.
  const { bot, opened } = fakeBot(new Vec3(73, 98, 52), 55);
  const result = await leased(() => deliverCarried(bot, state, storage, "coal", silent));
  assert.equal(result.delivered, 0);
  assert.equal(result.failure, "unreachable");
  assert.deepEqual(opened, [], "no click from out of reach");
  assert.match(describeDeliveryFailure(result.failure), /could not reach/);
});

test("a chest within reach takes the deposit", async () => {
  const { bot, opened } = fakeBot(new Vec3(66.5, 96, 50.5), 55);
  const result = await leased(() => deliverCarried(bot, state, storage, "coal", silent));
  assert.deepEqual(result, { delivered: 55 });
  assert.deepEqual(opened, ["chest"]);
});

test("only a missing chest is reported as 'no chest'", async () => {
  const { bot } = fakeBot(new Vec3(66.5, 96, 50.5), 55, false);
  const result = await leased(() => deliverCarried(bot, { ...state, worldId: null } as AgentState, storage, "coal", silent));
  assert.equal(result.failure, "no_chest");
  assert.match(describeDeliveryFailure(result.failure), /no chest/);
  assert.match(describeDeliveryFailure("chest_full"), /full/);
});

test("junk is shed only when the inventory is nearly full, keeping a stack of cobblestone", () => {
  const items = [
    { name: "cobblestone", count: 64 },
    { name: "cobblestone", count: 31 },
    { name: "granite", count: 5 },
    { name: "gravel", count: 3 },
    { name: "poppy", count: 2 },
    { name: "wheat_seeds", count: 20 },
    { name: "wooden_pickaxe", count: 1 },
    { name: "coal", count: 55 },
  ];
  assert.deepEqual(junkToShed(items, MIN_FREE_SLOTS_FOR_GATHER), {}, "room to spare");
  assert.deepEqual(junkToShed(items, 1), { cobblestone: 31, granite: 5, gravel: 3, poppy: 2 });
  assert.deepEqual(junkToShed(items, 0, ["minecraft:gravel"]), { cobblestone: 31, granite: 5, poppy: 2 }, "the gathered item is kept");
});

test("a chest out of range counts what it held when last read, not zero", async () => {
  const chest = { x: 67, y: 96, z: 49 };
  const storage = { list: () => [chest] } as unknown as StorageRepository;
  const state = { worldId: 991 } as unknown as AgentState;
  const away = { blockAt: () => null } as unknown as Bot;
  assert.deepEqual(await leased(() => countStoredItems(away, state, storage)), {}, "never read: nothing known");
  rememberChestContents(991, chest, { coal: 54, oak_log: 33 });
  assert.deepEqual(await leased(() => countStoredItems(away, state, storage)), { coal: 54, oak_log: 33 });
  const broken = { blockAt: () => ({ name: "air" }) } as unknown as Bot;
  assert.deepEqual(await leased(() => countStoredItems(broken, state, storage)), {}, "a loaded non-chest drops the memory");
  assert.deepEqual(await leased(() => countStoredItems(away, state, storage)), {});
});

test("the stockpile pass does not try to open a loaded chest beyond reach", async () => {
  const chest = { x: 10, y: 64, z: 0 };
  const storage = { list: () => [chest] } as unknown as StorageRepository;
  const state = { worldId: 992 } as unknown as AgentState;
  let opens = 0;
  const far = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: () => ({ name: "chest", type: 1, position: new Vec3(chest.x, chest.y, chest.z) }),
    openContainer: async () => { opens++; throw new Error("should not open"); },
  } as unknown as Bot;
  rememberChestContents(992, chest, { coal: 7 });
  assert.deepEqual(await leased(() => countStoredItems(far, state, storage)), { coal: 7 }, "falls back to the last read");
  assert.equal(opens, 0);
});

test("measuring storage skips a loaded chest beyond reach instead of trying to open it", async () => {
  const chest = { x: 10, y: 64, z: 0 };
  const storage = { list: () => [chest] } as unknown as StorageRepository;
  const state = { worldId: 993 } as unknown as AgentState;
  let opens = 0;
  const far = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: () => ({ name: "chest", type: 1, position: new Vec3(chest.x, chest.y, chest.z) }),
    openContainer: async () => { opens++; throw new Error("should not open"); },
  } as unknown as Bot;
  const measured = await leased(() => measureStorage(far, state, storage));
  assert.equal(measured.reachable, false);
  assert.equal(measured.missingChests, 0);
  assert.equal(opens, 0);
});

test("a home chest in an unloaded chunk is not reported missing", () => {
  const unloaded = { blockAt: () => null } as unknown as Bot;
  assert.equal(homeStorageUnloaded(unloaded, state, storage), true);
  const loaded = { blockAt: () => ({ name: "air" }) } as unknown as Bot;
  assert.equal(homeStorageUnloaded(loaded, state, storage), false, "loaded and gone: really missing");
});

test("a chest standing at home but missing from the registry is adopted", () => {
  // 20:14: the real home chest (67,96,49) was pruned and a new one placed.
  const registered: Array<{ x: number; y: number; z: number }> = [{ x: 65, y: 96, z: 51 }];
  const homeState = { worldId: 1, home: { x: 65, y: 96, z: 51, dimension: "overworld" } } as unknown as AgentState;
  const repo = {
    list: () => registered.map((at, id) => ({ id, ...at })),
    register: (_w: number, at: { x: number; y: number; z: number }) => { registered.push({ x: at.x, y: at.y, z: at.z }); },
  } as unknown as StorageRepository;
  const bot = {
    entity: { position: new Vec3(65.5, 97, 50.5) },
    findBlocks: () => [new Vec3(65, 96, 51), new Vec3(67, 96, 49), new Vec3(120, 70, 51)],
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
  } as unknown as Bot;
  assert.equal(adoptHomeChests(bot, homeState, repo), 1);
  assert.deepEqual(registered.at(-1), { x: 67, y: 96, z: 49 });
  assert.equal(adoptHomeChests(bot, homeState, repo), 0, "idempotent");
});

test("a chest under a furnace cannot open and is not the home chest", () => {
  // 20:14: the repair set the chest at 65,96,51 under the home furnace.
  const furnace = { name: "furnace", boundingBox: "block", transparent: false };
  const chest = { name: "chest", boundingBox: "block", position: new Vec3(65, 96, 51) };
  const blocked = { blockAt: (pos: Vec3) => (pos.y === 97 ? furnace : chest), entity: null } as unknown as Bot;
  assert.equal(chestOpenableAt(blocked, { x: 65, y: 96, z: 51 }), false);
  const clear = { blockAt: (pos: Vec3) => (pos.y === 97 ? { name: "air", boundingBox: "empty" } : chest) } as unknown as Bot;
  assert.equal(chestOpenableAt(clear, { x: 65, y: 96, z: 51 }), true);
  const slab = { blockAt: () => ({ name: "oak_slab", boundingBox: "block", transparent: false }) } as unknown as Bot;
  assert.equal(chestOpenableAt(slab, { x: 0, y: 0, z: 0 }), true);
  const homeState = { worldId: 1, home: null } as unknown as AgentState;
  const repo = { listByCategory: () => [{ x: 65, y: 96, z: 51 }], list: () => [{ x: 65, y: 96, z: 51 }] } as unknown as StorageRepository;
  assert.equal(findHomeChest(blocked, homeState, repo), null);
});

test("the home chest scan survives a matcher handed position-less blocks", () => {
  // mineflayer's findBlocks matches palette entries (Block.fromStateId) that
  // carry no position; reading .position.x there crashed every tick (20:39).
  const homeState = { worldId: 1, home: { x: 65, y: 96, z: 51, dimension: "overworld" } } as unknown as AgentState;
  const repo = { listByCategory: () => [], list: () => [], register() {} } as unknown as StorageRepository;
  const bot = {
    entity: { position: new Vec3(65.5, 97, 50.5) },
    blockAt: (pos: Vec3) => (pos.y === 96 ? { name: "chest", boundingBox: "block", position: pos } : { name: "air", boundingBox: "empty" }),
    findBlocks: (options: { matching: (block: unknown) => boolean }) =>
      options.matching({ name: "chest", boundingBox: "block", position: null }) ? [new Vec3(66, 96, 52)] : [],
  } as unknown as Bot;
  assert.equal(findHomeChest(bot, homeState, repo)?.name, "chest");
});

test("a mining chest far below home is never picked as the home chest", () => {
  // 2026-12-24: the newest general chest stood at 508,-51,345. findHomeChest
  // chose it over the real home chests at y=96, walked into the cave and died.
  const homeState = { worldId: 1, home: { x: 65, y: 96, z: 51, dimension: "overworld" } } as unknown as AgentState;
  const deep = { id: 4, x: 74, y: -26, z: 56, dimension: "overworld" };
  const home = { id: 3, x: 65, y: 97, z: 52, dimension: "overworld" };
  const repo = {
    listByCategory: () => [deep, home],
    list: () => [deep, home],
  } as unknown as StorageRepository;
  const bot = {
    blockAt: (pos: Vec3) => ({ name: "chest", boundingBox: "block", position: pos }),
  } as unknown as Bot;
  assert.equal(findHomeChest(bot, homeState, repo)?.position.x, 65);
});

test("after a restart, an unreachable chest counts its persisted reading", async () => {
  const chest = { id: 7, x: 64, y: 96, z: 52, lastContents: { coal: 52, charcoal: 14 } };
  const storage = { list: () => [chest] } as unknown as StorageRepository;
  const away = { blockAt: () => null } as unknown as Bot;
  // Fresh process: nothing read this session (world 992 never seen).
  assert.deepEqual(await leased(() => countStoredItems(away, { worldId: 992 } as unknown as AgentState, storage)), { coal: 52, charcoal: 14 });
});

test("spare tools come from one chest visit, asking only for what it holds", async () => {
  // Live 22:00:25: six "Can't find X" withdraws per recovery, one per spare.
  const carried: { name: string; count: number }[] = [];
  const chestItems = [{ name: "stone_pickaxe", count: 1 }, { name: "coal", count: 42 }];
  const ids: Record<string, number> = { iron_axe: 1, stone_axe: 2, wooden_axe: 3, iron_pickaxe: 4, stone_pickaxe: 5, wooden_pickaxe: 6, coal: 7 };
  const asked: string[] = [];
  let opens = 0;
  const bot = {
    entity: { position: new Vec3(66.5, 96, 50.5) },
    registry: { itemsByName: Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, { id }])) },
    inventory: { items: () => carried },
    findBlocks: () => [],
    blockAt: (pos: Vec3) => pos.x === CHEST.x && pos.y === CHEST.y && pos.z === CHEST.z ? { name: "chest", position: new Vec3(CHEST.x, CHEST.y, CHEST.z) } : null,
    openContainer: async () => {
      opens += 1;
      return {
        containerItems: () => chestItems,
        withdraw: async (id: number) => {
          const name = Object.keys(ids).find((key) => ids[key] === id)!;
          asked.push(name);
          carried.push({ name, count: 1 });
        },
        close: async () => {},
      };
    },
  } as unknown as Bot;
  const groups = [["iron_axe", "stone_axe", "wooden_axe"], ["iron_pickaxe", "stone_pickaxe", "wooden_pickaxe"]];
  const taken = await leased(() => withdrawFirstOfEach(bot, state, storage, groups, silent));
  assert.deepEqual(taken, ["stone_pickaxe"]);
  assert.deepEqual(asked, ["stone_pickaxe"], "no withdraw for spares the chest does not hold");
  assert.equal(opens, 1);
});

test("a registered chest under the furnace is unregistered; the real one stays", () => {
  // 65,96,51 sat under the home furnace (65,97,51), could never open, and
  // stayed registered beside the real home chest at 64,96,52.
  const rows = [{ id: 3, x: 65, y: 96, z: 51 }, { id: 4, x: 64, y: 96, z: 52 }, { id: 5, x: 200, y: 70, z: 200 }];
  const removed: number[] = [];
  const repo = { list: () => rows, remove: (_world: number, id: number) => { removed.push(id); } } as unknown as StorageRepository;
  const blocks: Record<string, { name: string; boundingBox: string }> = {
    "65,96,51": { name: "chest", boundingBox: "block" },
    "65,97,51": { name: "furnace", boundingBox: "block" },
    "64,96,52": { name: "chest", boundingBox: "block" },
    "64,97,52": { name: "air", boundingBox: "empty" },
  };
  const bot = { blockAt: (p: Vec3) => blocks[`${p.x},${p.y},${p.z}`] ?? null } as unknown as Bot;
  assert.equal(pruneBlockedChests(bot, state, repo), 1);
  assert.deepEqual(removed, [3], "the open chest and the unloaded far one are kept");
});

test("a withdraw opens the category chest that holds the item, not just the general one", async () => {
  // 2026-10-05 15:24: logs had moved to a wood chest; every withdraw opened
  // the general chest and failed "Can't find oak_log" with oak in stock.
  const { withdrawFromHomeChest, rememberChestContents } = await import("./containers.js");
  const general = { id: 4, x: 64, y: 96, z: 52, category: "general" };
  const wood = { id: 5, x: 66, y: 96, z: 52, category: "wood" };
  const repo = { list: () => [general, wood], listByCategory: (_w: number, c: string) => (c === "general" ? [general] : [wood]) } as unknown as StorageRepository;
  rememberChestContents(1, wood, { oak_log: 20 });
  rememberChestContents(1, general, { coal: 40 });
  const carried: { name: string; count: number }[] = [];
  const opened: number[] = [];
  const at = (p: Vec3) => [general, wood].find((c) => c.x === p.x && c.y === p.y && c.z === p.z);
  const bot = {
    entity: { position: new Vec3(65.5, 96, 51.5) },
    registry: { itemsByName: { oak_log: { id: 9 } } },
    inventory: { items: () => carried },
    findBlocks: () => [],
    blockAt: (p: Vec3) => (at(p) !== undefined ? { name: "chest", position: new Vec3(p.x, p.y, p.z) } : { name: "air", boundingBox: "empty", position: p }),
    openContainer: async (block: { position: Vec3 }) => {
      const chest = at(block.position)!;
      opened.push(chest.id);
      return {
        containerItems: () => (chest === wood ? [{ name: "oak_log", count: 20 }] : [{ name: "coal", count: 40 }]),
        withdraw: async (_id: number, _m: null, count: number) => { carried.push({ name: "oak_log", count }); },
        close: async () => {},
      };
    },
  } as unknown as Bot;
  const result = await leased(() => withdrawFromHomeChest(bot, { ...state, worldId: 1 } as AgentState, repo, "oak_log", 13, silent));
  assert.equal(result.withdrawn, 13);
  assert.deepEqual(opened, [5], "straight to the wood chest");
});

test("a full inventory sheds junk before a withdraw instead of failing it", async () => {
  // 2026-10-22 18:00-19:15: 14 stacks of cobblestone filled every slot and
  // each bread withdraw failed "Bot inventory is full" for an hour.
  const { withdrawFromHomeChest, rememberChestContents } = await import("./containers.js");
  const general = { id: 4, x: 64, y: 96, z: 52, category: "general" };
  const repo = { list: () => [general], listByCategory: () => [general] } as unknown as StorageRepository;
  rememberChestContents(3, general, { bread: 10 });
  const carried: { name: string; count: number }[] = [...Array.from({ length: 35 }, () => ({ name: "cobblestone", count: 64 })), { name: "bread", count: 5 }];
  const slots = 36;
  const tossed: Record<number, number> = {};
  const bot = {
    entity: { position: new Vec3(65.5, 96, 51.5) },
    registry: { itemsByName: { bread: { id: 1 }, cobblestone: { id: 2 } } },
    inventory: { items: () => carried, emptySlotCount: () => slots - carried.length },
    toss: async (id: number, _m: null, count: number) => {
      tossed[id] = (tossed[id] ?? 0) + count;
      let left = count;
      for (let i = carried.length - 1; i >= 0 && left > 0; i--) {
        if (carried[i]!.name !== "cobblestone") continue;
        const take = Math.min(left, carried[i]!.count); carried[i]!.count -= take; left -= take;
        if (carried[i]!.count === 0) carried.splice(i, 1);
      }
    },
    findBlocks: () => [],
    blockAt: (p: Vec3) => (p.x === 64 && p.y === 96 && p.z === 52 ? { name: "chest", position: new Vec3(64, 96, 52) } : { name: "air", boundingBox: "empty", position: p }),
    openContainer: async () => ({
      containerItems: () => [{ name: "bread", count: 10 }],
      withdraw: async (_id: number, _m: null, count: number) => {
        if (carried.length >= slots) throw new Error("Unable to withdraw, Bot inventory is full.");
        carried.push({ name: "bread", count });
      },
      close: async () => {},
    }),
  } as unknown as Bot;
  const result = await leased(() => withdrawFromHomeChest(bot, { ...state, worldId: 3 } as AgentState, repo, "bread", 1, silent));
  assert.equal(result.withdrawn, 1);
  assert.equal(tossed[2], 34 * 64, "one stack of cobblestone is kept");
});

test("seeds past two stacks and saplings past the tree farm's need are shed when the inventory fills", () => {
  // 17:05-17:15 (2026-10-05): 20 stacks of seeds left no room for crafts.
  // Saplings are kept, 16 of each, for the tree farm (2026-10-06).
  const items = [...Array.from({ length: 20 }, () => ({ name: "wheat_seeds", count: 64 })), { name: "oak_sapling", count: 40 }, { name: "bread", count: 64 }];
  const plan = junkToShed(items, 0);
  assert.equal(plan["wheat_seeds"], 20 * 64 - 128);
  assert.equal(plan["oak_sapling"], 40 - 16);
  assert.equal(plan["bread"], undefined);
});

test("transferItem flags inventory_full when withdraw fails due to full bot inventory or destination", async () => {
  const { transferItem } = await import("./containers.js");
  for (const message of ["Unable to withdraw, Bot inventory is full.", "destination full"]) {
    const chestA = { name: "chest", position: new Vec3(1, 64, 0) } as any;
    const chestB = { name: "chest", position: new Vec3(2, 64, 0) } as any;
    const bot = {
      entity: { position: new Vec3(1.5, 64, 1.5) },
      registry: { itemsByName: { coal: { id: 10 } } },
      openContainer: async () => ({
        containerCount: () => 5,
        withdraw: async () => { throw new Error(message); },
        close: async () => {},
      }),
    } as unknown as Bot;
    const res = await leased(() => transferItem(bot, { ...state, worldId: 3 } as AgentState, chestA, chestB, "coal", 5, silent));
    assert.deepEqual(res, { moved: 0, reason: "inventory_full" });
  }
});

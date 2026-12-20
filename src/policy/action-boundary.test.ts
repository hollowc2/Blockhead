import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import type { MinecraftConfig } from "../config/schema.js";
import { revalidateAction } from "./action-boundary.js";
import { asEscapeMove, isEscapeMove } from "../agent/world-actions.js";

const bot = (health: number) => ({ entity: { position: { x: 0, y: 64, z: 0 } }, health, food: 20, blockAt: () => null, findBlocks: () => [] }) as unknown as Bot;
const config = {} as MinecraftConfig;
const point = { x: 5, y: 64, z: 5 };

test("critical health stops ordinary digs but not an escape move", async () => {
  // 2026-10-22 11:50: the combat perch could not dig at 3.9 HP with a zombie on it.
  assert.equal(revalidateAction(bot(3.9), "dig", point, config, null, { blockName: "stone" }).allowed, false);
  assert.equal(revalidateAction(bot(3.9), "dig", point, config, null, { blockName: "stone", escape: true }).allowed, true);
  assert.equal(revalidateAction(bot(12), "dig", point, config, null, { blockName: "stone" }).allowed, true);
  assert.equal(isEscapeMove(), false);
  assert.equal(await asEscapeMove(async () => isEscapeMove()), true);
});

test("inside home the bot may dig blocks it placed, but not storage or beds, and spare tables only via tidying", async () => {
  // Owner decision 2026-12-08: protection guards the owner's structures,
  // not the bot's own fill, pillars and duplicate tables.
  const { createProtectedRegion } = await import("../minecraft/protection.js");
  const region = createProtectedRegion({ name: "home", dimension: "overworld", center: { x: 0, z: 0 }, sizeX: 100, sizeZ: 100 });
  const dig = (blockName: string, options: { ownPlaced?: boolean; spareStation?: boolean; bedMove?: boolean } = {}) =>
    revalidateAction(bot(20), "dig", point, config, region, { blockName, ...options }).allowed;
  assert.equal(dig("oak_planks"), false, "someone else's planks stay protected");
  assert.equal(dig("oak_planks", { ownPlaced: true }), true);
  assert.equal(dig("cobblestone", { ownPlaced: true }), true);
  assert.equal(dig("crafting_table", { ownPlaced: true }), true);
  assert.equal(dig("chest", { ownPlaced: true }), false, "a chest spills its contents");
  assert.equal(dig("furnace", { ownPlaced: true }), false);
  assert.equal(dig("white_bed", { ownPlaced: true }), false, "the bed is the spawn point");
  assert.equal(dig("crafting_table"), false);
  assert.equal(dig("crafting_table", { spareStation: true }), true);
  assert.equal(dig("oak_planks", { spareStation: true }), false, "tidying takes tables, nothing else");
  assert.equal(dig("black_bed", { bedMove: true }), true, "the bed task may carry the bed inside");
  assert.equal(dig("chest", { bedMove: true }), false, "moving the bed takes only the bed");
});

test("inside home the bot may clear a block off the top of a bed, and nothing else for the bed's sake", async () => {
  // 2026-12-09: cobblestone over the home bed's head made it unusable; the
  // bot spent every night outside and died 13 times in 15 hours.
  const { createProtectedRegion } = await import("../minecraft/protection.js");
  const region = createProtectedRegion({ name: "home", dimension: "overworld", center: { x: 0, z: 0 }, sizeX: 100, sizeZ: 100 });
  const bedAt = { x: 5, y: 63, z: 5 };
  const world = { ...bot(20), blockAt: (at: { x: number; y: number; z: number }) => at.x === bedAt.x && at.y === bedAt.y && at.z === bedAt.z ? { name: "white_bed" } : null } as unknown as Bot;
  const dig = (blockName: string, at: { x: number; y: number; z: number }, bedHeadroom = true) =>
    revalidateAction(world, "dig", at, config, region, { blockName, bedHeadroom }).allowed;
  assert.equal(dig("cobblestone", point), true);
  assert.equal(dig("oak_planks", point), true);
  assert.equal(dig("cobblestone", point, false), false, "only for the bed");
  assert.equal(dig("chest", point), false, "a chest on the bed stays");
  assert.equal(dig("cobblestone", { x: 6, y: 64, z: 5 }), false, "no bed under this one");
});

test("inside home the bot may dig rough fill beside a bed to step off it, and only that", async () => {
  // 2026-12-09 12:10: walled in on the home bed by its own cobblestone.
  const { createProtectedRegion } = await import("../minecraft/protection.js");
  const region = createProtectedRegion({ name: "home", dimension: "overworld", center: { x: 0, z: 0 }, sizeX: 100, sizeZ: 100 });
  const bedAt = { x: 5, y: 64, z: 5 };
  const world = { ...bot(20), blockAt: (at: { x: number; y: number; z: number }) => at.x === bedAt.x && at.y === bedAt.y && at.z === bedAt.z ? { name: "white_bed" } : null } as unknown as Bot;
  const dig = (blockName: string, at: { x: number; y: number; z: number }, bedExit = true) =>
    revalidateAction(world, "dig", at, config, region, { blockName, bedExit }).allowed;
  assert.equal(dig("cobblestone", { x: 5, y: 64, z: 6 }), true, "beside the bed");
  assert.equal(dig("dirt", { x: 5, y: 65, z: 6 }), true, "head height beside the bed");
  assert.equal(dig("oak_planks", { x: 5, y: 64, z: 6 }), false, "walls stay");
  assert.equal(dig("chest", { x: 5, y: 64, z: 6 }), false);
  assert.equal(dig("cobblestone", { x: 5, y: 64, z: 8 }), false, "not beside a bed");
  assert.equal(dig("cobblestone", { x: 5, y: 64, z: 6 }, false), false);
});

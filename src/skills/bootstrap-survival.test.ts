import assert from "node:assert/strict";
import { test } from "node:test";
import { BootstrapRunner, groundLevelAt, homeAnchorNear, homeSnapAllowed, isNearAnySite, isNearSurfaceElevation, isUsableStoneRelocation, logsForSticks, maxWoolColorCount, stoneExplorationSites, woolExpeditionStops } from "./bootstrap-survival.js";
import { BootstrapStage, nextBootstrapStage } from "../agent/bootstrap.js";
import { Vec3 } from "vec3";

function fakeBot(items: Array<{ name: string; count: number }>) {
  return { inventory: { items: () => items } } as any;
}

test("bed bootstrap requires three wool of one color", () => {
  assert.equal(
    maxWoolColorCount(fakeBot([
      { name: "white_wool", count: 1 },
      { name: "brown_wool", count: 1 },
      { name: "gray_wool", count: 1 },
    ])),
    1,
  );
  assert.equal(
    maxWoolColorCount(fakeBot([
      { name: "white_wool", count: 2 },
      { name: "white_wool", count: 1 },
      { name: "brown_wool", count: 2 },
    ])),
    3,
  );
});

test("a wool expedition walks out from home to sheep hundreds of blocks away (2026-12-01)", () => {
  // Home 24,-43; the nearest herd stood near 0,250, 290 blocks south.
  const stops = woolExpeditionStops({ x: 24, z: -43 }, [0, 1]);
  assert.deepEqual(stops.map((s) => s.z), [21, 85, 149, 213, 277]);
  assert.ok(stops.every((s) => s.x === 24));
  assert.ok(stops.some((s) => Math.hypot(s.x - 0, s.z - 250) <= 96), "a stop scans the herd");
});

test("core survival stages precede optional wool and bed stages", () => {
  assert.equal(nextBootstrapStage(BootstrapStage.FOOD), BootstrapStage.STORAGE);
  assert.equal(nextBootstrapStage(BootstrapStage.TORCHES), BootstrapStage.WOOL);
  assert.equal(nextBootstrapStage(BootstrapStage.WOOL), BootstrapStage.BED);
});

test("a blocked bootstrap remains resumable from its last completed stage", () => {
  const runner = new BootstrapRunner({
    state: { worldId: 9 },
    stages: {
      get: () => BootstrapStage.CRAFTING,
      getState: () => ({ stage: BootstrapStage.CRAFTING, status: "blocked" }),
    },
  } as any);

  assert.equal(runner.currentStage, BootstrapStage.STONE_TOOLS);
});

test("stone exploration sites are bounded and meaningfully separated", () => {
  const home = { x: -61, y: 63, z: -11 };
  const sites = stoneExplorationSites(home);
  assert.equal(sites.length, 7);
  for (const site of sites) {
    assert.ok(Math.hypot(site.x - home.x, site.z - home.z) <= 96);
  }
  for (let a = 1; a < sites.length; a++) {
    for (let b = a + 1; b < sites.length; b++) {
      assert.ok(Math.hypot(sites[a]!.x - sites[b]!.x, sites[a]!.z - sites[b]!.z) >= 32);
    }
  }
});

test("a flooded first hole is excluded from subsequent site selection", () => {
  const sites = stoneExplorationSites({ x: 0, y: 64, z: 0 });
  const flooded = [{ x: sites[1]!.x, z: sites[1]!.z, reason: "trench exposed water" }];
  assert.equal(isNearAnySite(sites[1]!, flooded, 24), true);
  assert.equal(isNearAnySite(sites[2]!, flooded, 24), false);
});

test("all bounded stone sites can be exhausted without repeating a failed route", () => {
  const sites = stoneExplorationSites({ x: 0, y: 64, z: 0 });
  const failed = sites.slice(1, 4).map((site, index) => ({ x: site.x, z: site.z, reason: `hazard-${index}` }));
  assert.deepEqual(
    sites.slice(1).filter((site) => !isNearAnySite(site, failed, 24)).map((site) => [site.x, site.z]),
    sites.slice(4).map((site) => [site.x, site.z]),
  );
});

test("a partial route endpoint is rescanned only when bounded and separated", () => {
  const home = { x: 0, z: 0 };
  const visited = [{ x: 0, z: 0 }, { x: 40, z: 0 }];
  assert.equal(isUsableStoneRelocation({ x: 0, z: 40 }, home, visited), true);
  assert.equal(isUsableStoneRelocation({ x: 20, z: 0 }, home, visited), false);
  assert.equal(isUsableStoneRelocation({ x: 97, z: 0 }, home, visited), false);
});

test("surface stone search excludes deep cave faces", () => {
  assert.equal(isNearSurfaceElevation({ y: 63 }, { y: 64 }), true);
  assert.equal(isNearSurfaceElevation({ y: 57 }, { y: 63 }), true);
  assert.equal(isNearSurfaceElevation({ y: 40 }, { y: 64 }), false);
});

function columnBot(column: Record<number, string>, feet: { x: number; y: number; z: number } | null = null) {
  const block = (name: string) => ({ name, boundingBox: name === "air" || name === "torch" ? "empty" : "block", hardness: 1 });
  const position = feet && { ...feet, floored: () => new Vec3(feet.x, feet.y, feet.z) };
  return {
    entity: position && { position },
    blockAt: (v: Vec3) => block(v.x === 0 && v.z === 0 ? column[v.y] ?? (v.y < 90 ? "stone" : "air") : "air"),
  } as never;
}

test("home ground level ignores a roof built over the home column", () => {
  const house = { 95: "dirt", 96: "oak_planks", 101: "oak_planks", 102: "torch" };
  assert.equal(groundLevelAt(columnBot(house), 0, 0), 97);
  assert.equal(groundLevelAt(columnBot(house, { x: 0, y: 97, z: 0 }), 0, 0), 97, "standing inside the house counts");
  assert.equal(groundLevelAt(columnBot({ ...house, 100: "oak_planks" }), 0, 0), 97, "a two-layer roof is still a roof");
});

test("home ground level still lands on natural overhangs and plank floors", () => {
  assert.equal(groundLevelAt(columnBot({ 95: "dirt", 101: "stone" }), 0, 0), 102);
  assert.equal(groundLevelAt(columnBot({ 95: "dirt", 96: "oak_planks" }), 0, 0), 97);
});

test("an odd plank cannot make sticks, so a log is gathered", () => {
  // 2026-10-21: 6/7 sticks, one plank, no logs: stone tools stalled for hours.
  assert.equal(logsForSticks(1, [["oak_planks", 1]]), 1);
  assert.equal(logsForSticks(1, [["oak_planks", 1], ["birch_planks", 1]]), 1, "mixed species do not pair");
  assert.equal(logsForSticks(4, [["oak_planks", 2]]), 0);
  assert.equal(logsForSticks(5, [["oak_planks", 2]]), 1);
  assert.equal(logsForSticks(0, []), 0);
});

test("a home Y snap cannot drag home down into the bot's own shaft", () => {
  // 2026-11-06: home y=63 slid to y=50 under a plank roof and fill.
  const home = { x: 0, y: 63, z: 0 };
  const covered: Record<number, string> = { 64: "oak_planks", 65: "oak_planks", 58: "dirt" };
  for (const y of [50, 51, 59, 60, 61, 62, 63, 70, 71]) covered[y] = "air"; // the candidate levels are open cells
  const bot = columnBot(covered);
  assert.equal(homeSnapAllowed(bot, home, 50), false, "a 13 block drop under cover");
  assert.equal(homeSnapAllowed(bot, home, 59), true, "a small adjustment still passes");
  assert.equal(homeSnapAllowed(bot, home, 70), true, "raising home always passes");
  assert.equal(homeSnapAllowed(columnBot({}), { x: 0, y: 100, z: 0 }, 90), true, "a real lower surface under open sky passes");
});

/** Flat ground (solid below y=65) with named blocks placed at "x,y,z". */
function gridBot(placed: Record<string, string>, feet: { x: number; y: number; z: number } | null = null) {
  const block = (name: string) => ({ name, boundingBox: name === "air" ? "empty" : "block", hardness: 1 });
  const position = feet && { ...feet, floored: () => new Vec3(feet.x, feet.y, feet.z) };
  return {
    entity: position && { position },
    blockAt: (v: Vec3) => block(placed[`${v.x},${v.y},${v.z}`] ?? (v.y < 65 ? "dirt" : "air")),
  } as never;
}

test("home anchors beside a chest or station, never inside it", () => {
  // 2026-11-28: home aligned onto the chest's own cell; every return ended path.entrance_blocked.
  const station = { "0,65,0": "chest", "0,66,0": "crafting_table" };
  const anchor = homeAnchorNear(gridBot(station), { x: 0, y: 65, z: 0 });
  assert.ok(anchor !== null);
  assert.equal(anchor.y, 65);
  assert.equal(Math.hypot(anchor.x, anchor.z), 1, "the nearest standing cell beside the chest");
  const walled: Record<string, string> = { ...station };
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 62; y <= 69; y++) walled[`${x},${y},${z}`] ??= "stone";
  assert.equal(homeAnchorNear(gridBot(walled), { x: 0, y: 65, z: 0 }), null, "no standing cell, no anchor");
});

test("a home Y snap never puts home's feet inside a station", () => {
  // The sky scan skips the table and lands in its cell over the plank pillar: 59 -> 62 -> 66.
  const bot = columnBot({ 95: "dirt", 96: "oak_planks", 97: "crafting_table" });
  assert.equal(homeSnapAllowed(bot, { x: 0, y: 96, z: 0 }, 97), false);
  assert.equal(homeSnapAllowed(bot, { x: 0, y: 96, z: 0 }, 98), true);
});

function anchorRunner(bot: unknown, home: { x: number; y: number; z: number }, chest: { x: number; y: number; z: number } | null) {
  type Home = { dimension: string; x: number; y: number; z: number };
  const state: { worldId: number; home: Home; setHome(next: Home): void } = {
    worldId: 1,
    home: { dimension: "overworld", ...home },
    setHome(next) { state.home = next; },
  };
  const logs: string[] = [];
  const log = (_: unknown, msg: string) => { logs.push(msg); };
  const runner = new BootstrapRunner({
    bot,
    state,
    storage: { listByCategory: () => chest === null ? [] : [{ dimension: "overworld", ...chest }] },
    logger: { info: log, warn: log, debug: log, error: log },
    stages: { get: () => BootstrapStage.NORMAL_OPERATION, getState: () => null },
  } as never);
  return { runner: runner as unknown as { ensureReachableHome(scope: string): Promise<boolean> }, state, logs };
}

test("realigning home to the registered chest stands beside the chest", async () => {
  const bot = gridBot({ "0,65,0": "chest" }, { x: 1, y: 65, z: 0 });
  const { runner, state, logs } = anchorRunner(bot, { x: 3, y: 65, z: 3 }, { x: 0, y: 65, z: 0 });
  assert.equal(await runner.ensureReachableHome("bed"), true);
  assert.ok(logs.includes("home aligned to registered chest"));
  assert.notDeepEqual([state.home.x, state.home.z], [0, 0], "not the chest's own cell");
  assert.ok(Math.hypot(state.home.x, state.home.z) <= 2);
  assert.equal(state.home.y, 65);
});

test("a home that ended up inside a station block moves beside it", async () => {
  const bot = gridBot({ "0,65,0": "crafting_table", "0,64,0": "oak_planks" }, { x: 1, y: 65, z: 0 });
  const { runner, state, logs } = anchorRunner(bot, { x: 0, y: 65, z: 0 }, null);
  assert.equal(await runner.ensureReachableHome("bed"), true);
  assert.ok(logs.includes("home moved off a station block"));
  assert.notDeepEqual([state.home.x, state.home.z], [0, 0]);
  assert.equal(state.home.y, 65);
});

test("a trip home that stops a couple of blocks short is near enough for the table", async () => {
  // 2026-12-14 10:19: at the new home the exact-cell trip stopped 2.1 blocks
  // short and the bed failed "could not find a crafting table at home".
  const { nearEnoughForTable } = await import("./bootstrap-survival.js");
  const home = { x: 499, z: 340 };
  assert.equal(nearEnoughForTable({ x: 500.6, z: 341.5 }, home), true);
  assert.equal(nearEnoughForTable({ x: 520, z: 340 }, home), false);
  assert.equal(nearEnoughForTable(null, home), false);
});

test("a home Y snap never drops home into a pit dug in its column", () => {
  // 2026-12-14 11:12: night shelters dug in the home column left an open
  // shaft; standing at its bottom the bot snapped home from 71 to 68.
  const placed: Record<string, string> = {};
  for (let y = 62; y <= 64; y++) placed[`0,${y},0`] = "air"; // a 1x1 shaft, open to the sky
  const bot = gridBot(placed);
  assert.equal(homeSnapAllowed(bot, { x: 0, y: 65, z: 0 }, 62), false, "the shaft bottom is a pit");
  assert.equal(homeSnapAllowed(gridBot({}), { x: 0, y: 66, z: 0 }, 65), true, "an open surface one lower still passes");
});

test("registered chests inside the base interior do not drag home into a corner", async () => {
  // 2026-12-17: chests at (497,71,338) and (500,71,342) were 2.2-2.8 blocks
  // from home=(499,71,340), > ARRIVE_RANGE=2, dragging home to (501,71,342).
  const bot = gridBot({ "1,65,2": "chest" }, { x: 0, y: 65, z: 0 });
  const { runner, state, logs } = anchorRunner(bot, { x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 2 });
  assert.equal(await runner.ensureReachableHome("bed"), true);
  assert.equal(logs.includes("home aligned to registered chest"), false);
  assert.deepEqual([state.home.x, state.home.y, state.home.z], [0, 65, 0]);
});

test("groundLevelAt ignores feet walled off from home and homeSnapAllowed rejects air floor or roof head", () => {
  // Standing outside a 2-high wall at y=66 must not snap home=(0,65,0) up to 66.
  const placed: Record<string, string> = {
    "0,65,2": "oak_planks",
    "0,66,2": "oak_planks",
    "1,65,2": "oak_planks",
    "1,66,2": "oak_planks",
    "-1,65,2": "oak_planks",
    "-1,66,2": "oak_planks",
    "0,65,3": "dirt",
    "0,67,0": "oak_planks", // roof over home=(0,65,0)
  };
  const outsideBot = gridBot(placed, { x: 0, y: 66, z: 3 });
  assert.equal(groundLevelAt(outsideBot, 0, 0), 65);
  assert.equal(homeSnapAllowed(outsideBot, { x: 0, y: 65, z: 0 }, 66), false, "y=66 has air below and roof at head height");
  const roofHeadOnly = gridBot({ "0,65,0": "stone", "0,67,0": "oak_planks" });
  assert.equal(homeSnapAllowed(roofHeadOnly, { x: 0, y: 65, z: 0 }, 66), false, "head cell is solid roof");
});

test("homeAnchorNear never picks a cell on the far side of a wall", () => {
  const placed: Record<string, string> = { "0,65,0": "chest" };
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      placed[`${x},67,${z}`] = "oak_planks";
      placed[`${x},68,${z}`] = "oak_planks";
    }
  }
  for (let x = -2; x <= 2; x++) {
    for (const y of [65, 66, 67, 68]) {
      placed[`${x},${y},-1`] = "oak_planks";
      placed[`${x},${y},1`] = "oak_planks";
    }
  }
  for (let z = -1; z <= 1; z++) {
    for (const y of [65, 66, 67, 68]) {
      placed[`-1,${y},${z}`] = "oak_planks";
      placed[`1,${y},${z}`] = "oak_planks";
    }
  }
  const bot = gridBot(placed);
  assert.equal(homeAnchorNear(bot, { x: 0, y: 65, z: 0 }, 2), null, "cells outside the wall are rejected");
});

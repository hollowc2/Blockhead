import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import pino from "pino";
import { NightShelterRunner } from "./night-shelter.js";
import { WorldActionExecutor } from "../agent/world-actions.js";
import { duskReturnDecision, ownerWorkPending, shelterDecision, type DuskReturnInput, type ShelterDecisionInput } from "../agent/night-shelter.js";
import { duskReturnTick } from "./night-shelter.js";
import { findHutSite, findShelterSpot, hutPlacements, inSurfaceHut, isSealedPocket, isShelterNight, isThundering, shelterDigCells, shelterPocketFeet, validShelterSpot, shelterCanLeave, type CellLookup } from "./night-shelter.js";

/** Flat world: grass at y=63 over dirt (60-62) over stone; air above. */
function flatWorld(overrides: Record<string, string> = {}): CellLookup {
  return (x, y, z) => {
    const key = `${x},${y},${z}`;
    if (key in overrides) return overrides[key]!;
    if (y >= 64) return "air";
    if (y === 63) return "grass_block";
    if (y >= 60) return "dirt";
    return "stone";
  };
}

const night: ShelterDecisionInput = {
  timeOfDay: 14_000,
  dimension: "minecraft:overworld",
  isSleeping: false,
  inWater: false,
  bedAvailable: false,
  ownerWorkPending: false,
  shelterLive: false,
  cooldownActive: false,
};

test("an emergency shelter stays sealed during daylight until health recovers", async () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 9, time: { timeOfDay: 6_000 }, entities: {},
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let left = false;
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => { left = true; return null; };
  const running = runner.run({ healUntilHealth: 14 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(left, false, "daylight alone does not release a hurt bot");
  bot.health = 20;
  const result = await running;
  assert.equal(result.ok, true);
  assert.equal(left, true);
  assert.match(result.message ?? "", /Health recovered/);
});

test("too hungry to heal, an emergency shelter lets the bot out by day to find food, not by night", async () => {
  // 2026-12-09 13:36: sealed at 5 health and 10 hunger with nothing to eat,
  // waiting for a heal that could not come.
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 5, food: 10, time: { timeOfDay: 14_000 }, entities: {},
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let left = false;
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => { left = true; return null; };
  const running = runner.run({ healUntilHealth: 14 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(left, false, "at night it stays sealed");
  (bot as unknown as { time: { timeOfDay: number } }).time.timeOfDay = 3_000;
  const result = await running;
  assert.equal(left, true);
  assert.match(result.message ?? "", /Too hungry to heal/);
});

test("hungry in the shelter with food carried, the bot eats in place instead of leaving", async () => {
  // Death 538 (2026-12-11): 5.9 health, 17 food, 4 bread; it dug out at y=3
  // "to find food" and cave zombies came in through the gap.
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 6, food: 17, time: { timeOfDay: 3_000 }, entities: {},
    inventory: { items: () => [{ name: "bread", count: 4 }] },
    autoEat: { eat: async () => { bot.food = 20; bot.health = 20; }, cancelEat: async () => undefined },
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot & { food: number; health: number };
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let ate = false;
  (bot as unknown as { autoEat: { eat: () => Promise<void> } }).autoEat.eat = async () => { ate = true; bot.food = 20; bot.health = 20; };
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => null;
  const result = await new WorldActionExecutor().run("shelter-eat", new AbortController().signal, () => runner.run({ healUntilHealth: 14 }));
  assert.equal(ate, true);
  assert.doesNotMatch(result?.message ?? "", /Too hungry/);
  assert.match(result?.message ?? "", /Health recovered/);
});

test("shelter triggers at dusk with no bed, and not by day", () => {
  assert.equal(shelterDecision(night).shelter, true);
  assert.equal(shelterDecision({ ...night, timeOfDay: 12_600 }).shelter, true);
  assert.equal(shelterDecision({ ...night, timeOfDay: 6_000 }).shelter, false);
  assert.equal(shelterDecision({ ...night, timeOfDay: 0 }).shelter, false);
  assert.equal(isShelterNight(23_999), true);
});

test("shelter stands down for a bed, sleep, water, owner work, a live task, and the cooldown", () => {
  assert.equal(shelterDecision({ ...night, bedAvailable: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, isSleeping: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, inWater: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, ownerWorkPending: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, shelterLive: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, cooldownActive: true }).shelter, false);
  assert.equal(shelterDecision({ ...night, dimension: "minecraft:the_nether" }).shelter, false);
});

test("owner work pending counts active and queued user tasks only", () => {
  const task = (source: string) => ({ source }) as never;
  assert.equal(ownerWorkPending({ active: null, queued: [] } as never), false);
  assert.equal(ownerWorkPending({ active: task("user"), queued: [] } as never), true);
  assert.equal(ownerWorkPending({ active: task("maintenance"), queued: [task("user")] } as never), true);
  assert.equal(ownerWorkPending({ active: task("background"), queued: [task("maintenance")] } as never), false);
});

test("a flat dirt field gives a spot right under the bot, soil only, without a pickaxe", () => {
  const spot = findShelterSpot(flatWorld(), { x: 0, y: 64, z: 0 }, false);
  assert.notEqual(spot, null);
  assert.deepEqual(spot!.shaft, { x: 0, y: 64, z: 0 });
  const { shaft, pocket } = shelterDigCells(spot!);
  assert.deepEqual(shaft.map((c) => c.y), [63, 62, 61, 60]);
  assert.deepEqual(pocket.map((c) => c.y), [60, 61]);
  // Pocket feet 4 below the surface feet level: mobs on top stay > 3 blocks up.
  assert.equal(shelterPocketFeet(spot!).y, 60);
});

test("stone needs a pickaxe", () => {
  // Thin soil: stone from y=62 down.
  const rocky: CellLookup = (x, y, z) => (y >= 64 ? "air" : y === 63 ? "grass_block" : "stone");
  assert.equal(findShelterSpot(rocky, { x: 0, y: 64, z: 0 }, false), null);
  assert.notEqual(findShelterSpot(rocky, { x: 0, y: 64, z: 0 }, true), null);
});

test("water next to any dug cell rejects the spot, and the search moves on", () => {
  const spot = { shaft: { x: 0, y: 64, z: 0 }, dir: { dx: 1, dz: 0 } };
  const wet = flatWorld({ "-1,61,0": "water" });
  assert.equal(validShelterSpot(wet, spot, false), false);
  const found = findShelterSpot(wet, { x: 0, y: 64, z: 0 }, false);
  assert.notEqual(found, null);
  assert.notDeepEqual(found!.shaft, { x: 0, y: 64, z: 0 });
});

test("falling or missing roof blocks reject the spot", () => {
  const spot = { shaft: { x: 0, y: 64, z: 0 }, dir: { dx: 1, dz: 0 } };
  assert.equal(validShelterSpot(flatWorld(), spot, false), true);
  assert.equal(validShelterSpot(flatWorld({ "1,62,0": "gravel" }), spot, false), false);
  assert.equal(validShelterSpot(flatWorld({ "1,63,0": "air" }), spot, false), false);
  // Unloaded chunk next to the pocket: refuse rather than guess.
  assert.equal(validShelterSpot((x, y, z) => (x === 2 ? null : flatWorld()(x, y, z)), spot, false), false);
});

test("the surface cell must be standable", () => {
  const spot = { shaft: { x: 0, y: 64, z: 0 }, dir: { dx: 1, dz: 0 } };
  assert.equal(validShelterSpot(flatWorld({ "0,64,0": "short_grass" }), spot, false), true);
  assert.equal(validShelterSpot(flatWorld({ "0,65,0": "oak_log" }), spot, false), false);
});

test("a sealed pocket is recognized, an open shaft is not", () => {
  const spot = { shaft: { x: 0, y: 64, z: 0 }, dir: { dx: 1, dz: 0 } };
  const { shaft, pocket } = shelterDigCells(spot);
  const dug: Record<string, string> = {};
  for (const c of [...shaft, ...pocket]) dug[`${c.x},${c.y},${c.z}`] = "air";
  const feet = shelterPocketFeet(spot);
  assert.equal(isSealedPocket(flatWorld(dug), feet), false);
  // Refill the two shaft cells beside the pocket.
  assert.equal(isSealedPocket(flatWorld({ ...dug, "0,60,0": "dirt", "0,61,0": "dirt" }), feet), true);
});

test("the shelter opens only in full morning, and waits for nearby hostiles to clear", () => {
  assert.equal(shelterCanLeave(18_000, false), false, "night");
  assert.equal(shelterCanLeave(200, false), false, "first light: the night's mobs have not burned yet");
  assert.equal(shelterCanLeave(2_000, false), true);
  assert.equal(shelterCanLeave(2_000, true), false, "a zombie at the exit");
  assert.equal(shelterCanLeave(4_500, true), true, "a mob in shade can linger all day");
});

test("a thunderstorm at noon is shelter time, like night", () => {
  // 2026-10-05 13:08-13:18 (frozen noon): a storm brought phantoms and
  // zombies; the bot fought in the open and died twice.
  const noon = { ...night, timeOfDay: 6_000 };
  assert.equal(shelterDecision(noon).shelter, false);
  assert.deepEqual(shelterDecision({ ...noon, thundering: true }), { shelter: true, reason: "thunderstorm" });
  assert.equal(shelterDecision({ ...noon, thundering: true, bedAvailable: true }).shelter, false, "a bed handles daytime thunderstorms through the sleep path");
  assert.equal(isThundering({ thunderState: 1, isRaining: true }), true);
  assert.equal(isThundering({ thunderState: 0 }), false);
  assert.equal(isThundering({}), false);
});

test("a blocked owner task does not hold off the shelter", () => {
  // The owner's house slice (blocked since 2026-10-04) counted as owner work
  // and the shelter never triggered; a storm at 13:39 killed the bot.
  const blocked = { source: "user", status: "blocked" } as never;
  const queued = { source: "user", status: "queued" } as never;
  assert.equal(ownerWorkPending({ active: null, queued: [blocked] }), false);
  assert.equal(ownerWorkPending({ active: null, queued: [blocked, queued] }), true);
});

test("a leftover thunder level without rain is not a storm", () => {
  assert.equal(isThundering({ thunderState: 0.4, isRaining: false }), false);
  assert.equal(isThundering({ thunderState: 0.4, isRaining: true }), true);
  assert.equal(isThundering({ thunderState: 0, isRaining: true }), false);
});

/** Sand six deep over stone, air from y=64: nowhere to dig a shelter safely. */
function sandWorld(overrides: Record<string, string> = {}): CellLookup {
  return (x, y, z) => {
    const key = `${x},${y},${z}`;
    if (key in overrides) return overrides[key]!;
    if (y >= 64) return "air";
    if (y >= 58) return "sand";
    return "stone";
  };
}

test("on sand with no diggable spot, the bot walls itself in on the surface with carried blocks", () => {
  const world = sandWorld();
  const origin = { x: 0, y: 64, z: 0 };
  assert.equal(findShelterSpot(world, origin, true), null);
  const hut = findHutSite(world, origin, 24);
  assert.ok(hut !== null);
  assert.deepEqual(hut.feet, origin);
  // 4 feet walls, 4 head walls, a cap on one head wall, then the roof.
  assert.equal(hut.placements.length, 10);
  const placed = new Set<string>();
  const key = (c: { x: number; y: number; z: number }): string => `${c.x},${c.y},${c.z}`;
  for (const { cell, reference } of hut.placements) {
    // Every reference is solid ground or an earlier placement, one face away.
    assert.ok(placed.has(key(reference)) || world(reference.x, reference.y, reference.z) === "sand", `unsupported ${key(cell)}`);
    assert.equal(Math.abs(cell.x - reference.x) + Math.abs(cell.y - reference.y) + Math.abs(cell.z - reference.z), 1);
    placed.add(key(cell));
  }
  // The finished hut is exactly what isSealedPocket (and the eval) checks.
  const built: CellLookup = (x, y, z) => (placed.has(`${x},${y},${z}`) ? "cobblestone" : world(x, y, z));
  assert.equal(isSealedPocket(built, origin), true);
  assert.equal(inSurfaceHut(built, origin), true);
});

test("the hut needs enough blocks, and never stands next to water", () => {
  assert.equal(findHutSite(sandWorld(), { x: 0, y: 64, z: 0 }, 9), null);
  // Water at the feet-level wall cell: the next site over is used instead.
  const wet = sandWorld({ "1,64,0": "water" });
  const hut = findHutSite(wet, { x: 0, y: 64, z: 0 }, 24);
  assert.ok(hut !== null);
  assert.notDeepEqual(hut.feet, { x: 0, y: 64, z: 0 });
  assert.ok(hut.placements.every(({ cell }) => wet(cell.x, cell.y, cell.z) !== "water"));
  // A wall cell over a water pool has nothing to stand a block on.
  assert.equal(hutPlacements(sandWorld({ "1,63,0": "water" }), { x: 0, y: 64, z: 0 }), null);
});

test("walls already standing are reused, and the roof hangs on a block beside it", () => {
  const world = sandWorld({ "1,64,0": "stone", "1,65,0": "stone", "1,66,0": "stone" });
  const placements = hutPlacements(world, { x: 0, y: 64, z: 0 });
  assert.ok(placements !== null);
  assert.equal(placements.length, 7);
  assert.deepEqual(placements.at(-1), { cell: { x: 0, y: 66, z: 0 }, reference: { x: 1, y: 66, z: 0 } });
});

test("a dug pocket is not mistaken for a surface hut", () => {
  const world = flatWorld({ "0,60,0": "air", "0,61,0": "air" });
  assert.equal(inSurfaceHut(world, { x: 0, y: 60, z: 0 }), false);
});

test("a shelter claimed before login waits for the bot to spawn instead of failing", async () => {
  const bot = { entity: null, health: 20, time: { timeOfDay: 6_000 }, entities: {}, blockAt: () => ({ name: "air" }) } as unknown as Bot;
  const fake = bot as unknown as { entity: unknown };
  setTimeout(() => { fake.entity = { position: new Vec3(0, 64, 0) }; }, 300);
  const result = await new NightShelterRunner({ bot, logger: pino({ level: "silent" }) }).run();
  assert.equal(result.status, "completed");
});

test("at dusk the bot heads home in time to sleep, leaving earlier the farther out it is", () => {
  // 2026-12-09: two nights caught the bot 50-110 blocks from home; the
  // shelter failed 25 times that day and the night mobs killed it.
  const dusk: DuskReturnInput = { timeOfDay: 11_000, sameDimension: true, isSleeping: false, distance: 110, ownerWorkPending: false, returnLive: false, cooldownActive: false };
  assert.equal(duskReturnTick(110), 10_800, "55 s on the road plus 30 s spare before 12500");
  assert.equal(duskReturnDecision(dusk).go, true);
  assert.equal(duskReturnDecision({ ...dusk, timeOfDay: 10_700 }).go, false, "not yet");
  assert.equal(duskReturnDecision({ ...dusk, distance: 50, timeOfDay: 11_000 }).go, false, "closer in, it works on a while longer");
  assert.equal(duskReturnDecision({ ...dusk, distance: 50, timeOfDay: 11_400 }).go, true);
  assert.equal(duskReturnDecision({ ...dusk, distance: 12 }).go, false, "already home");
  assert.equal(duskReturnTick(400), null);
  assert.equal(duskReturnDecision({ ...dusk, distance: 400, timeOfDay: 11_900 }).go, false, "too far: shelter where it is");
  assert.equal(duskReturnDecision({ ...dusk, timeOfDay: 12_600 }).go, false, "past the shelter tick");
  // Death 540 (2026-12-11): 17 blocks from the bed after dark, it dug in among skeletons.
  assert.equal(duskReturnDecision({ ...dusk, distance: 17, timeOfDay: 18_000 }).go, true, "a short night walk to the bed");
  assert.equal(duskReturnDecision({ ...dusk, distance: 17, timeOfDay: 18_000, cooldownActive: true }).go, false, "after a failed walk, the shelter");
  assert.equal(duskReturnDecision({ ...dusk, distance: 60, timeOfDay: 18_000 }).go, false, "farther out, the shelter");
  assert.equal(duskReturnDecision({ ...dusk, thundering: true }).go, false);
  assert.equal(duskReturnDecision({ ...dusk, sameDimension: false }).go, false);
  assert.equal(duskReturnDecision({ ...dusk, ownerWorkPending: true }).go, false);
  assert.equal(duskReturnDecision({ ...dusk, returnLive: true }).go, false);
  assert.equal(duskReturnDecision({ ...dusk, cooldownActive: true }).go, false);
});

test("pillagers outside keep the shelter shut even past mid-morning", async () => {
  // Death 633 (2026-12-13): healed to full in a sealed cell, the bot left at
  // mid-morning into the three pillagers that had put it there; the sun does
  // not burn them.
  const { shelterCanLeave } = await import("./night-shelter.js");
  assert.equal(shelterCanLeave(5_000, true), true, "undead in the shade: leave anyway by mid-morning");
  assert.equal(shelterCanLeave(5_000, true, true), false, "a pillager outside: stay sealed");
  assert.equal(shelterCanLeave(5_000, false, false), true);
});

test("resumed with no heal target at 3 health, a fed bot stays sealed by day until it has healed", async () => {
  // 2026-12-13 20:11: after a restart the resumed shelter carried no heal
  // target and broke out "at day" at 3 health into the waiting pillagers.
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 3, food: 20, time: { timeOfDay: 6_000 }, entities: {},
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot & { health: number };
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let left = false;
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => { left = true; return null; };
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 3_400));
  assert.equal(left, false, "3 health and able to heal: stay sealed");
  bot.health = 13;
  const result = await running;
  assert.equal(left, true);
  assert.equal(result.ok, true);
});

test("pillagers that never leave hold the shelter only so long", async () => {
  // 2026-12-13 20:12-20:57: beside the outpost, sealed at 3 health with
  // nothing to eat, the pillager hold kept the bot in for 45 minutes.
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, health: 20, food: 20, time: { timeOfDay: 6_000 },
    entities: { 7: { type: "hostile", name: "pillager", position: new Vec3(10, 64, 0), isValid: true } },
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 64 || at.y === 65) ? "air" : "stone" }),
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  (runner as unknown as { daylightHoldMs: number }).daylightHoldMs = 3_600;
  let left = false;
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => { left = true; return null; };
  const running = runner.run();
  await new Promise(resolve => setTimeout(resolve, 3_300));
  assert.equal(left, false, "a pillager 10 blocks out keeps the shelter shut for now");
  const result = await running;
  assert.equal(left, true, "but not forever");
  assert.equal(result.ok, true);
});

test("resumed inside a surface hut with empty hutCells, breakout digs a 2-high doorway out", async () => {
  const blocks = new Map<string, string>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    blocks.set(key(dx, 64, dz), "cobblestone");
    blocks.set(key(dx, 65, dz), "cobblestone");
  }
  blocks.set(key(0, 66, 0), "cobblestone");
  const blockAt = (at: Vec3) => {
    const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
    if (y <= 63) return { name: "grass_block", position: new Vec3(x, y, z) };
    const name = blocks.get(key(x, y, z)) ?? "air";
    return { name, position: new Vec3(x, y, z) };
  };
  const dug: string[] = [];
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    health: 20, food: 20, time: { timeOfDay: 6_000 }, entities: {},
    inventory: { items: () => [] },
    tool: { equipForBlock: async () => undefined },
    blockAt,
    canDigBlock: () => true,
    dig: async (block: { position: Vec3 }) => {
      const k = key(block.position.x, block.position.y, block.position.z);
      dug.push(k);
      blocks.set(k, "air");
    },
    pathfinder: {
      setMovements: () => undefined,
      setGoal: () => undefined,
      stop: () => undefined,
      isMoving: () => false,
    },
    on: () => undefined,
    removeListener: () => undefined,
    off: () => undefined,
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  const executor = new WorldActionExecutor();
  const lookup: CellLookup = (x, y, z) => blockAt(new Vec3(x, y, z)).name;
  assert.equal(isSealedPocket(lookup, { x: 0, y: 64, z: 0 }), true);
  assert.equal(inSurfaceHut(lookup, { x: 0, y: 64, z: 0 }), true);
  await executor.run("test-hut-breakout", new AbortController().signal, async (lease) => {
    const internal = runner as unknown as {
      signals: unknown;
      stopRequested: boolean;
      breakOut(data: { sheltered: boolean; spot: null; interruptions: number; hutCells: [] }): Promise<unknown>;
    };
    internal.signals = { signal: lease.signal, cancelled: false, checkpoint: () => true };
    internal.stopRequested = false;
    return internal.breakOut({ sheltered: true, spot: null, interruptions: 0, hutCells: [] });
  });
  assert.equal(isSealedPocket(lookup, { x: 0, y: 64, z: 0 }), false, "a doorway must be dug out");
  assert.equal(dug.length, 2, "both feet and head wall blocks must be dug");
});

test("buildHut pauses auto-eat around sealing placements and resumes it afterwards", async () => {
  const mcData = (await import("minecraft-data")).default("1.21.4");
  const events: string[] = [];
  const blocks = new Map<string, string>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const blockAt = (at: Vec3) => {
    const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
    if (y <= 63) return { name: "sand", position: new Vec3(x, y, z) };
    return { name: blocks.get(key(x, y, z)) ?? "air", position: new Vec3(x, y, z) };
  };
  const bot = {
    entity: { position: new Vec3(0, 64, 0), onGround: true },
    health: 6, food: 15, time: { timeOfDay: 12_600 }, entities: {},
    game: { gameMode: "survival" },
    registry: mcData,
    inventory: {
      items: () => [{ name: "cobblestone", count: 16, slot: 36 }, { name: "bread", count: 4, slot: 37 }],
      slots: [],
      hotbarStart: 36,
    },
    quickBarSlot: 0,
    heldItem: { name: "cobblestone", count: 16 },
    autoEat: {
      disableAuto: () => { events.push("disable"); },
      cancelEat: async () => { events.push("cancel"); },
      enableAuto: () => { events.push("enable"); },
    },
    pathfinder: { setMovements: () => undefined, setGoal: () => undefined, stop: () => undefined, isMoving: () => false },
    equip: async () => { events.push("equip"); },
    placeBlock: async (_ref: unknown, _face: unknown) => {
      events.push("place");
      throw new Error("stop after first placement");
    },
    setControlState: () => undefined,
    lookAt: async () => undefined,
    blockAt,
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  const executor = new WorldActionExecutor();
  const result = await executor.run("test-hut-autoeat", new AbortController().signal, async (lease) => {
    const internal = runner as unknown as {
      signals: unknown;
      stopRequested: boolean;
      buildHut(data: { sheltered: boolean; spot: null; interruptions: number }, site: { x: number; y: number; z: number }): Promise<{ ok: boolean; errorCode?: string }>;
    };
    internal.signals = { signal: lease.signal, cancelled: false, checkpoint: () => true };
    internal.stopRequested = false;
    return internal.buildHut({ sheltered: false, spot: null, interruptions: 0 }, { x: 0, y: 64, z: 0 });
  });
  assert.equal(result.ok, false);
  assert.equal(events[0], "disable");
  assert.equal(events[1], "cancel");
  assert.ok(events.includes("place"));
  assert.equal(events.at(-1), "enable");
});

test("digIn falls back to a surface hut when the chosen dig spot is unreachable", async () => {
  const mcData = (await import("minecraft-data")).default("1.21.4");
  const bot = {
    entity: { position: new Vec3(0, 64, 0), onGround: true },
    health: 20, food: 20, time: { timeOfDay: 12_600 }, entities: {},
    game: { gameMode: "survival", dimension: "overworld" },
    registry: mcData,
    inventory: {
      items: () => [{ name: "dirt", count: 20, slot: 36 }],
      slots: [],
      hotbarStart: 36,
    },
    pathfinder: {
      setMovements: () => undefined,
      setGoal: () => undefined,
      stop: () => undefined,
      isMoving: () => false,
      goto: async () => { throw new Error("noPath"); },
    },
    on: () => undefined,
    removeListener: () => undefined,
    off: () => undefined,
    blockAt: (at: Vec3) => {
      const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
      // Surface right under the bot is sand (not diggable), while (2,64,0) is grass/dirt (diggable spot chosen by digIn).
      if (y <= 63) {
        if (Math.hypot(x - 2, z) <= 1) return { name: y === 63 ? "grass_block" : "dirt", position: new Vec3(x, y, z) };
        return { name: "sand", position: new Vec3(x, y, z) };
      }
      return { name: "air", position: new Vec3(x, y, z) };
    },
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let hutSite: { x: number; y: number; z: number } | null = null;
  (runner as unknown as { buildHut: (_data: unknown, site: { x: number; y: number; z: number }) => Promise<null> }).buildHut = async (_data, site) => {
    hutSite = site;
    return null;
  };
  const result = await new WorldActionExecutor().run("test-digin-hut-fallback", new AbortController().signal, async (lease) => {
    const internal = runner as unknown as {
      signals: unknown;
      stopRequested: boolean;
      digIn(data: { sheltered: boolean; spot: null; interruptions: number }, cell: CellLookup): Promise<unknown>;
      lookup(): CellLookup;
    };
    internal.signals = { signal: lease.signal, cancelled: false, checkpoint: () => true };
    internal.stopRequested = false;
    return internal.digIn({ sheltered: false, spot: null, interruptions: 0 }, internal.lookup());
  });
  assert.equal(result, null, "fallback hut success should return null");
  assert.deepEqual(hutSite, { x: 0, y: 64, z: 0 });
});

test("mobThreatensExit ignores mobs in other vertical cave layers", async () => {
  const { mobThreatensExit, EXIT_THREAT_VERTICAL, DAYLIGHT_PROOF_RADIUS } = await import("./night-shelter.js");
  const self = { x: 499, y: 37, z: 334 };
  assert.equal(mobThreatensExit(self, { x: 505, y: 37 + EXIT_THREAT_VERTICAL, z: 334 }, DAYLIGHT_PROOF_RADIUS), true);
  assert.equal(mobThreatensExit(self, { x: 500, y: 37 + EXIT_THREAT_VERTICAL + 4, z: 334 }, DAYLIGHT_PROOF_RADIUS), false, "12 blocks above is another layer");
  assert.equal(mobThreatensExit(self, { x: 500, y: 37 - EXIT_THREAT_VERTICAL - 4, z: 334 }, DAYLIGHT_PROOF_RADIUS), false, "12 blocks below is another layer");
  assert.equal(mobThreatensExit(self, { x: 530, y: 37, z: 334 }, DAYLIGHT_PROOF_RADIUS), false, "outside radius");
});

test("a creeper or pillager 12 blocks above the pocket does not hold the shelter shut by day", async () => {
  const bot = {
    entity: { position: new Vec3(0, 37, 0) }, health: 20, food: 20, time: { timeOfDay: 6_000 },
    entities: {
      1: { type: "hostile", name: "creeper", position: new Vec3(2, 49, 0), isValid: true },
      2: { type: "hostile", name: "pillager", position: new Vec3(0, 25, 2), isValid: true },
    },
    blockAt: (at: Vec3) => ({ name: at.x === 0 && at.z === 0 && (at.y === 37 || at.y === 38) ? "air" : "stone" }),
  } as unknown as Bot;
  const runner = new NightShelterRunner({ bot, logger: pino({ level: "silent" }) });
  let left = false;
  (runner as unknown as { breakOut(): Promise<null> }).breakOut = async () => { left = true; return null; };
  const result = await runner.run();
  assert.equal(left, true);
  assert.equal(result.ok, true);
});

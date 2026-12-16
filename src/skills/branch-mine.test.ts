import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import pino from "pino";
import { Vec3 } from "vec3";
import { branchMine, emptyBranchRun, freshSide, nearFailedStair, noteFailedStair, pickMineEntrance, setFailedStairStore, stepCells, type BranchMineActions } from "./branch-mine.js";

/** A solid stone world with a few overrides; dug cells become air. */
function world(overrides: Record<string, string> = {}) {
  const dug = new Set<string>();
  const names = new Map(Object.entries(overrides));
  const nameAt = (p: Vec3): string => {
    const key = p.floored().toString();
    if (dug.has(key)) return "air";
    return names.get(key) ?? "stone";
  };
  const blockAt = (p: Vec3) => {
    const name = nameAt(p);
    const solid = !/^(air|water|lava|torch)$/.test(name);
    return { name, position: p.floored(), boundingBox: solid ? "block" : "empty", hardness: solid ? 1.5 : 0 } as unknown as Block;
  };
  return { dug, names, blockAt };
}

function miner(start: Vec3, overrides: Record<string, string> = {}) {
  const w = world(overrides);
  // The bot stands in an open 1x2 pocket.
  w.dug.add(start.toString());
  w.dug.add(start.offset(0, 1, 0).toString());
  const position = new Vec3(start.x + 0.5, start.y, start.z + 0.5);
  let rawIron = 0;
  const bot = {
    entity: { position },
    health: 20,
    blockAt: w.blockAt,
    inventory: { items: () => [{ name: "stone_pickaxe", count: 1 }, ...(rawIron > 0 ? [{ name: "raw_iron", count: rawIron }] : [])] },
    findBlocks: ({ matching, maxDistance }: { matching: (b: Block) => boolean; maxDistance: number }) => {
      const out: Vec3[] = [];
      const c = position.floored();
      for (let x = -maxDistance; x <= maxDistance; x++) for (let y = -maxDistance; y <= maxDistance; y++) for (let z = -maxDistance; z <= maxDistance; z++) {
        const p = c.offset(x, y, z);
        if (matching(w.blockAt(p))) out.push(p);
      }
      return out;
    },
  } as unknown as Bot;
  const torches: string[] = [];
  const actions: BranchMineActions = {
    dig: async (_bot, block) => { w.dug.add(block.position.toString()); },
    travel: async (_bot, to) => { position.x = to.x; position.y = to.y; position.z = to.z; return true; },
    collect: async (_bot, targets) => { for (const t of targets) { w.dug.add(t.position.toString()); rawIron += 1; } },
    torch: async (_bot, _floor, at) => { torches.push(at.toString()); },
    shed: async () => 0,
    floor: async (_bot, at) => { w.dug.delete(at.toString()); w.names.set(at.toString(), "cobblestone"); return true; },
  };
  return { bot, w, position, torches, actions, get rawIron() { return rawIron; } };
}

const isIron = (block: Block) => block.name === "iron_ore" || block.name === "deepslate_iron_ore";

test("a step down opens the landing cell, head room, and the cell above", () => {
  assert.deepEqual(stepCells({ x: 0, y: 64, z: 0 }, [1, 0], true).map(String), ["(1, 63, 0)", "(1, 64, 0)", "(1, 65, 0)"]);
  assert.deepEqual(stepCells({ x: 0, y: 16, z: 0 }, [0, -1], false).map(String), ["(0, 16, -1)", "(0, 17, -1)"]);
});

test("branch mining stairs down to depth, tunnels, and mines ore the walls expose", async () => {
  // Iron one block beside the tunnel line at y=60, east of the stair's foot.
  const m = miner(new Vec3(0, 64, 0), { "(8, 60, 1)": "iron_ore", "(10, 61, -1)": "iron_ore" });
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 2, targetY: 60, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(result.mined, 2);
  assert.equal(result.reason, "target reached");
  assert.equal(m.position.y, 64, "walked its own stairs back up");
  assert.equal(Math.floor(m.position.x), 0);
});

test("the stair never opens into water: it turns, and stops when every way floods", async () => {
  // Water beside the first eastward step: the stair turns south instead.
  const m = miner(new Vec3(0, 64, 0), { "(2, 63, 0)": "water" });
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 62, tunnelLength: 0, deadline: Date.now() + 5_000, actions: m.actions });
  assert.ok(![...m.w.dug].includes("(1, 63, 0)"), "did not dig the cell next to water");
  assert.ok([...m.w.dug].includes("(0, 63, 1)"), "the stair went south instead");

  const water: Record<string, string> = {};
  for (const [x, z] of [[2, 0], [-2, 0], [0, 2], [0, -2]] as const) water[new Vec3(x, 63, z).toString()] = "water";
  const boxed = miner(new Vec3(0, 64, 0), water);
  const result = await branchMine({ bot: boxed.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 60, tunnelLength: 0, deadline: Date.now() + 5_000, actions: boxed.actions });
  assert.equal(boxed.position.y, 64, "never stepped down");
  assert.match(result.reason, /water or lava/);
});

test("the tunnel is lit every eight steps", async () => {
  const m = miner(new Vec3(0, 20, 0));
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 99, targetY: 20, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(m.torches.length, 2);
});

test("a repeat run walks the old tunnel and extends it into fresh rock", async () => {
  // 19:25-19:28 (2026-10-22): two runs from home walked the same tunnel and
  // mined nothing. Iron sits just past where the first run's tunnel ended.
  const old: Record<string, string> = { "(19, 20, 1)": "iron_ore" };
  const m = miner(new Vec3(0, 20, 0), old);
  for (let x = 1; x <= 16; x++) { m.w.dug.add(new Vec3(x, 20, 0).toString()); m.w.dug.add(new Vec3(x, 21, 0).toString()); }
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 20, tunnelLength: 8, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(result.mined, 1, "reached the ore beyond the old tunnel's end");
});

test("a run deep in an old tunnel branches off into fresh rock instead of walking it to the end", async () => {
  // 2026-12-08 18:29 on: every iron run walked the same 200-cell tunnel at
  // y=21 to the walk cap and mined nothing (1 iron in 28 runs). Here the old
  // tunnel runs 100 cells east; the iron sits in the wall of the branch
  // 24 cells in, nowhere near the old tunnel.
  const m = miner(new Vec3(0, 20, 0), { "(25, 20, -8)": "iron_ore" });
  for (let x = 1; x <= 100; x++) { m.w.dug.add(new Vec3(x, 20, 0).toString()); m.w.dug.add(new Vec3(x, 21, 0).toString()); }
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 20, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(result.mined, 1, result.reason);
});

test("a tunnel blocked by a cave on every side backs up and branches into fresh rock", async () => {
  // 2026-12-09: four of ten iron runs under home met a cave a few steps
  // into the tunnel and came home empty.
  const cave: Record<string, string> = { "(3, 19, 1)": "air", "(3, 19, -1)": "air" };
  for (let x = 4; x <= 9; x++) for (let z = -3; z <= 3; z++) for (let y = 19; y <= 22; y++) cave[String(new Vec3(x, y, z))] = "air";
  const m = miner(new Vec3(0, 20, 0), { ...cave, "(2, 20, 6)": "iron_ore" });
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 20, tunnelLength: 16, deadline: Date.now() + 10_000, actions: { ...m.actions, floor: async () => false } });
  assert.equal(result.mined, 1, result.reason);
});

test("a stair blocked by a cave far above its depth detours through rock and goes on down", async () => {
  // 2026-12-09 12:43: the first diamond stair met a cave 100 blocks above
  // y=-54 and came home empty. Here a cave roofs y=30-48 north of z=5.
  const cave: Record<string, string> = {};
  for (let x = -10; x <= 30; x++) for (let z = -10; z <= 4; z++) for (let y = 30; y <= 48; y++) cave[String(new Vec3(x, y, z))] = "air";
  const m = miner(new Vec3(0, 64, 0), cave);
  let lowest = 64;
  const travel = m.actions.travel;
  const actions = { ...m.actions, floor: async () => false, travel: async (bot: Bot, to: Vec3, signal?: AbortSignal) => { lowest = Math.min(lowest, Math.floor(to.y)); return travel(bot, to, signal); } };
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 20, tunnelLength: 4, deadline: Date.now() + 10_000, actions });
  assert.ok(!result.reason.startsWith("stair blocked"), result.reason);
  assert.ok(lowest <= 20, `reached y=${lowest}`);
});

test("a branch leaves two blocks of rock beside an earlier branch", () => {
  const w = world();
  const feet = new Vec3(30, 20, 0);
  // The main tunnel, and an old branch going north two cells east of here.
  for (let x = 0; x <= 40; x++) { w.dug.add(new Vec3(x, 20, 0).toString()); w.dug.add(new Vec3(x, 21, 0).toString()); }
  for (let z = -1; z >= -5; z--) { w.dug.add(new Vec3(32, 20, z).toString()); w.dug.add(new Vec3(32, 21, z).toString()); }
  const bot = { blockAt: w.blockAt } as unknown as Bot;
  assert.deepEqual(freshSide(bot, feet, [1, 0]), [0, 1], "north is too close to the old branch; south is fresh");
  assert.deepEqual(freshSide(bot, new Vec3(36, 20, 0), [1, 0]), [0, -1], "far enough past the old branch, north is fresh");
  for (let z = 1; z <= 5; z++) { w.dug.add(new Vec3(30, 20, z).toString()); w.dug.add(new Vec3(30, 21, z).toString()); }
  assert.equal(freshSide(bot, feet, [1, 0]), null);
});

test("the way back joins the trail at the nearest cell and skips one that will not take a step", async () => {
  // 19:41 (2026-10-22): ore pickup left the bot off the trail; the first
  // retrace leg stalled and it dug a new stair up from y=15 instead.
  const m = miner(new Vec3(0, 64, 0), { "(8, 60, 1)": "iron_ore" });
  const travel = m.actions.travel;
  let refused = false;
  m.actions.travel = async (bot, to, signal) => {
    if (!refused && m.rawIron > 0 && to.y === 60) { refused = true; return false; }
    return travel(bot, to, signal);
  };
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 60, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(result.mined, 1);
  assert.ok(refused, "one leg was refused");
  assert.equal(m.position.y, 64, "still walked its own stairs back up");
});

test("cobblestone deep under the stair's top is dug through; near the top it is left alone", async () => {
  // 20:08 (2026-10-22): the stair stopped 32 cells down on the bot's own
  // cobblestone patch and the iron run came back empty.
  const deep = miner(new Vec3(0, 64, 0), { "(9, 55, 0)": "cobblestone", "(9, 56, 0)": "cobblestone", "(9, 57, 0)": "cobblestone" });
  const r = await branchMine({ bot: deep.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 52, tunnelLength: 0, deadline: Date.now() + 10_000, actions: deep.actions });
  assert.ok([...deep.w.dug].includes("(9, 55, 0)"), r.reason);

  const shallow = miner(new Vec3(0, 64, 0), { "(1, 63, 0)": "cobblestone" });
  await branchMine({ bot: shallow.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 60, tunnelLength: 0, deadline: Date.now() + 5_000, actions: shallow.actions });
  assert.ok(![...shallow.w.dug].includes("(1, 63, 0)"), "a block by the surface may be a build");
});

test("a step with no floor gets one laid instead of ending the run", async () => {
  // 2026-10-27: the ground under home was hollow, and every iron run in a
  // day stopped on the first step ("no floor") with nothing mined.
  const hollow: Record<string, string> = {};
  for (const [x, z] of [[1, 0], [0, 1], [-1, 0], [0, -1]] as const) hollow[new Vec3(x, 62, z).toString()] = "air";
  const m = miner(new Vec3(0, 64, 0), { ...hollow, "(6, 60, 1)": "iron_ore" });
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 60, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.equal(result.mined, 1, result.reason);
  assert.equal(m.w.names.get("(1, 62, 0)"), "cobblestone", "laid the missing floor");
});

test("the stair starts the way that already has a floor", async () => {
  const m = miner(new Vec3(0, 64, 0), { "(1, 62, 0)": "air" });
  m.actions.floor = async () => false;
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 62, tunnelLength: 0, deadline: Date.now() + 5_000, actions: m.actions });
  assert.ok([...m.w.dug].includes("(0, 63, 1)"), "went south, where the floor was");
  assert.equal(m.position.y, 64, "and walked back up");
});

test("a stair blocked near its depth tunnels from there instead of climbing home empty", async () => {
  // 2026-10-28 17:47: a cave at y=33 stopped the stair on its way to 16.
  const cave: Record<string, string> = { "(8, 38, 1)": "iron_ore" };
  for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) for (let y = 30; y <= 36; y++) cave[new Vec3(x, y, z).toString()] = "air";
  const m = miner(new Vec3(0, 40, 0), cave);
  m.actions.floor = async () => false;
  const result = await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 16, tunnelLength: 16, deadline: Date.now() + 10_000, actions: m.actions });
  assert.ok(!result.reason.startsWith("stair blocked"), result.reason);
  assert.ok(m.w.dug.size > 40, "it tunnelled");
});

test("a stair blocked by a narrow cave near its depth detours and goes on down to it", async () => {
  // 2026-12-09 19:51: settled at y=21 and tunnelled past iron three below.
  const cave: Record<string, string> = {};
  for (let x = 2; x <= 40; x++) for (let z = -1; z <= 1; z++) for (let y = 30; y <= 36; y++) cave[new Vec3(x, y, z).toString()] = "air";
  const m = miner(new Vec3(0, 40, 0), cave);
  m.actions.floor = async () => false;
  let lowest = 40;
  const travel = m.actions.travel;
  m.actions.travel = async (bot, to, signal) => { lowest = Math.min(lowest, Math.floor(to.y)); return travel(bot, to, signal); };
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 16, tunnelLength: 4, deadline: Date.now() + 10_000, actions: m.actions });
  assert.ok(lowest <= 17, `reached y=${lowest}`);
});

test("no floor is laid into an open cave; the stair goes around it", async () => {
  // 2026-10-28 19:41: bridging down through the cavern under home led into a skeleton and two zombies.
  const cave: Record<string, string> = {};
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = 58; y <= 62; y++) cave[new Vec3(x, y, z).toString()] = "air";
  const m = miner(new Vec3(0, 64, 0), cave);
  let laid = 0;
  const floor = m.actions.floor;
  m.actions.floor = async (bot, at, signal) => { laid += 1; return floor(bot, at, signal); };
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 1, targetY: 60, tunnelLength: 0, deadline: Date.now() + 5_000, actions: m.actions });
  assert.equal(laid, 0, "never bridged into the cave");
  assert.equal(m.position.y, 64, "stayed on the rock above it");
});

test("the tunnel turns away from gravel that would fall into the bot's head cell", async () => {
  // 2026-10-28 18:40: suffocated under gravel in its own tunnel at y=15.
  const m = miner(new Vec3(0, 20, 0), { "(3, 22, 0)": "gravel" });
  await branchMine({ bot: m.bot, logger: pino({ level: "silent" }), isOre: isIron, drop: "raw_iron", target: 99, targetY: 20, tunnelLength: 6, deadline: Date.now() + 10_000, actions: m.actions });
  assert.ok(![...m.w.dug].includes("(3, 21, 0)"), "did not open the cell under the gravel");
});

test("a new mine entrance is picked over solid rock, not over the cave", () => {
  // Surface at y=64 (stone below, air above); a cave under everything east and south.
  const blockAt = (p: Vec3) => {
    const caveUnder = (p.x > 4 || p.z > 4) && p.y >= 55 && p.y <= 60;
    const solid = p.y < 64 && !caveUnder;
    return { name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
  };
  const entrance = pickMineEntrance(blockAt, new Vec3(0, 64, 0));
  assert.ok(entrance !== null);
  assert.equal(entrance.y, 64);
  assert.ok(entrance.x <= 4 && entrance.z <= 4, `picked ${entrance}`);
  assert.equal(Math.abs(entrance.x) + Math.abs(entrance.z) >= 16, true);
});

test("an entrance over deep rock beats a nearer one over a deeper cave", () => {
  // 2026-12-09 18:33-19:33: 9 of 10 iron runs broke into caves 10-30 blocks
  // below starts that had six solid cells under them.
  const blockAt = (p: Vec3) => {
    const deepCave = Math.abs(p.x) <= 40 && Math.abs(p.z) <= 40 && p.y >= 40 && p.y <= 52;
    const solid = p.y < 64 && !deepCave;
    return { name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
  };
  const entrance = pickMineEntrance(blockAt, new Vec3(0, 64, 0));
  assert.ok(entrance !== null);
  assert.ok(Math.max(Math.abs(entrance.x), Math.abs(entrance.z)) > 40, `picked ${entrance}, over the cave`);
  // With deep rock nowhere, the shallow test still finds a start.
  const everywhere = (p: Vec3) => {
    const solid = p.y < 64 && !(p.y >= 40 && p.y <= 52);
    return { name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
  };
  assert.ok(pickMineEntrance(everywhere, new Vec3(0, 64, 0)) !== null);
});

test("an entrance needs a floor for its first step down beside it", () => {
  // 2026-12-09 19:47: rock under the start, a hollow all around one down.
  const blockAt = (p: Vec3) => {
    const ring = (Math.abs(p.x - 16) === 1 && p.z === 0) || (p.x === 16 && Math.abs(p.z) === 1);
    const solid = p.y < 64 && !(ring && p.y >= 50 && p.y <= 62);
    return { name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
  };
  const entrance = pickMineEntrance(blockAt, new Vec3(0, 64, 0));
  assert.ok(entrance !== null);
  assert.ok(!(entrance.x === 16 && entrance.z === 0), `picked ${entrance}`);
});

test("a new entrance skips stair starts that already failed, trying between them before reaching farther out (2026-12-01)", () => {
  // Flat stone at y=64 everywhere: every 16-block candidate qualifies.
  const blockAt = (p: Vec3) => ({ name: p.y < 64 ? "stone" : "air", boundingBox: p.y < 64 ? "block" : "empty" });
  const bot = {};
  const from = new Vec3(0, 64, 0);
  assert.deepEqual(pickMineEntrance(blockAt, from, (p) => nearFailedStair(bot, p))?.toArray(), [16, 64, 0]);
  // Every 16-block start failed: the next pick is on the 32-block ring.
  for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]]) noteFailedStair(bot, new Vec3(dx! * 16, 64, dz! * 16));
  assert.equal(nearFailedStair(bot, new Vec3(14, 70, 2)), true);
  assert.equal(nearFailedStair(bot, new Vec3(8, 64, 0)), false);
  // Every compass start at 16 failed: the next pick sits between them, same ring.
  const between = pickMineEntrance(blockAt, from, (p) => nearFailedStair(bot, p));
  assert.ok(between !== null);
  assert.equal(nearFailedStair(bot, between), false);
  assert.ok(Math.abs(Math.hypot(between.x, between.z) - 16) < 1, `picked ${between}`);
  // 2026-12-11: with the whole first ring spent, it still finds a start farther out.
  for (let k = 1; k < 16; k += 2) noteFailedStair(bot, new Vec3(Math.round(16 * Math.cos((k * Math.PI) / 8)), 64, Math.round(16 * Math.sin((k * Math.PI) / 8))));
  const farther = pickMineEntrance(blockAt, from, (p) => nearFailedStair(bot, p));
  assert.ok(farther !== null && Math.hypot(farther.x, farther.z) > 20, `picked ${farther}`);
});

test("a run that came back empty spends its stair start, whatever stopped it", () => {
  assert.equal(emptyBranchRun({ mined: 0, reason: "tunnel blocked: no floor (a cave or drop)" }), true);
  assert.equal(emptyBranchRun({ mined: 0, reason: "tunnel finished" }), true);
  assert.equal(emptyBranchRun({ mined: 0, reason: "stair blocked: dig failed: AbortError: task paused" }), false, "paused at dusk: the stair is still good");
  assert.equal(emptyBranchRun({ mined: 0, reason: "stair blocked: oak_planks in the way" }), true);
  assert.equal(emptyBranchRun({ mined: 2, reason: "tunnel blocked: no floor (a cave or drop)" }), false, "it found ore there");
  assert.equal(emptyBranchRun({ mined: 0, reason: "water or lava on every side" }), true, "a start in a pond");
  assert.equal(emptyBranchRun({ mined: 0, reason: "interrupted" }), false, "not the start's fault");
  assert.equal(emptyBranchRun({ mined: 0, reason: "time budget spent" }), false);
});

test("a new entrance is never a dirt islet in a pond", () => {
  // 2026-12-09 12:31: the start at 6,63,-58 had water on most sides a step down.
  const w = world();
  const from = new Vec3(0, 64, 0);
  // Open air above y=63 over stone, one water cell beside the east start.
  for (let x = -40; x <= 40; x++) for (let z = -40; z <= 40; z++) for (let y = 64; y <= 74; y++) w.names.set(new Vec3(x, y, z).toString(), "air");
  w.names.set(new Vec3(15, 63, 0).toString(), "water");
  const entrance = pickMineEntrance(w.blockAt, from);
  assert.ok(entrance !== null);
  assert.ok(!(entrance.x === 16 && entrance.z === 0), `picked ${entrance}`);
});

test("failed stair starts go to the durable store when one is set, so a restart remembers them", () => {
  // 2026-12-09: after each deploy the bot retried 86,72,21, a start that had already failed.
  const saved: Vec3[] = [];
  setFailedStairStore({ list: () => saved, add: (_bot, at) => { saved.push(at.clone()); } });
  try {
    const bot = {};
    noteFailedStair(bot, new Vec3(86, 72, 21));
    assert.equal(saved.length, 1);
    assert.equal(nearFailedStair({}, new Vec3(88, 72, 23)), true, "another bot object (a new session) sees it too");
  } finally {
    setFailedStairStore(null);
  }
});

test("a new entrance is never on a field", () => {
  // 2026-12-11 04:59: a start on the bot's own field stopped at once, "farmland in the way".
  const blockAt = (p: Vec3) => {
    const field = p.x >= 10 && p.x <= 20 && Math.abs(p.z) <= 4 && p.y === 63;
    const name = p.y < 64 ? (field ? "farmland" : "stone") : "air";
    return { name, boundingBox: p.y < 64 ? "block" : "empty" };
  };
  const entrance = pickMineEntrance(blockAt, new Vec3(0, 64, 0));
  assert.ok(entrance !== null);
  assert.ok(!(entrance.x >= 8 && entrance.x <= 22 && Math.abs(entrance.z) <= 6), `picked ${entrance}`);
});

test("with the compass points spent, the outer rings still offer starts between them", () => {
  // 2026-12-11 19:30: failed stairs ruled out 48 candidates and no start was
  // found, though fresh rock lay between the points 19-25 blocks apart.
  const blockAt = (p: Vec3) => ({ name: p.y < 64 ? "stone" : "air", boundingBox: p.y < 64 ? "block" : "empty" });
  const spent: Vec3[] = [];
  for (const ring of [16, 24, 32, 48, 64]) {
    for (let k = 0; k < 16; k++) {
      const angle = (k * Math.PI) / 8;
      spent.push(new Vec3(Math.round(ring * Math.cos(angle)), 64, Math.round(ring * Math.sin(angle))));
      spent.push(new Vec3(Math.round(ring * Math.SQRT2 * Math.cos(angle)), 64, Math.round(ring * Math.SQRT2 * Math.sin(angle))));
    }
  }
  const avoid = (p: Vec3) => spent.some((s) => Math.hypot(s.x - p.x, s.z - p.z) <= 6);
  const entrance = pickMineEntrance(blockAt, new Vec3(0, 64, 0), avoid);
  assert.ok(entrance !== null, "a start between the spent points");
  assert.equal(avoid(entrance), false);
  assert.ok(Math.hypot(entrance.x, entrance.z) <= 65, `within the 64-block ring: ${entrance}`);
});

test("ore the carried pickaxe cannot harvest ends the run instead of wasting digs", async () => {
  // 2026-12-16 04:19-04:22: the iron pickaxe wore out at y=-55; each diamond
  // after it took 23 s to come to nothing while the run tunnelled on.
  const m = miner(new Vec3(0, -55, 0), { "(2, -55, 1)": "deepslate_diamond_ore" });
  const plain = m.bot.blockAt.bind(m.bot);
  (m.bot as unknown as { blockAt: typeof plain }).blockAt = (p) => {
    const block = plain(p);
    if (block?.name === "deepslate_diamond_ore") (block as unknown as { harvestTools: Record<string, boolean> }).harvestTools = { 999: true };
    return block;
  };
  let collected = 0;
  const result = await branchMine({
    bot: m.bot, logger: pino({ level: "silent" }), isOre: (b) => b.name === "deepslate_diamond_ore", drop: "diamond", target: 1, targetY: -55, tunnelLength: 16,
    deadline: Date.now() + 10_000, actions: { ...m.actions, collect: async () => { collected += 1; } },
  });
  assert.match(result.reason, /no pickaxe carried can harvest deepslate_diamond_ore/);
  assert.equal(collected, 0, "no dig at ore it cannot harvest");
});

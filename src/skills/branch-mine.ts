import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import { cellTouchesLiquid, equipDigTool, travelAndWait } from "../minecraft/movement.js";
import { collectBlocks, hasAirNeighbor } from "../minecraft/world.js";
import { countItem, findItem } from "../minecraft/inventory.js";
import { digBlock, equipItem, placeBlock, shedJunk } from "../minecraft/primitives.js";
import { isNaturalBlock } from "../minecraft/natural-blocks.js";

/**
 * Branch mining: a staircase down to ore depth, then a straight 1x2 tunnel,
 * mining every ore its walls expose. Cave ore is the only ore the collector
 * could see, and cave trips kept ending in drowned, zombie and skeleton
 * fights (2026-10-22: two deaths and nine interrupted iron runs in an hour).
 * A tunnel the bot digs itself is enclosed, lit as it goes, and never opened
 * into water or lava.
 */

/** Best depth to tunnel for each ore (1.18+ distributions, kept above deepslate where possible). */
export const BRANCH_MINE_DEPTH: Readonly<Record<string, number>> = {
  iron_ore: 16,
  coal_ore: 48,
  copper_ore: 48,
  gold_ore: -16,
  redstone_ore: -32,
  lapis_lazuli_ore: 0,
  diamond_ore: -54,
  // Stone comes from a short stair dug where the bot stands (targetY is
  // capped at 8 below it), not from the walls of the nearest cave: a stone
  // run walked 20 blocks down into the mob cave under home and died there
  // (death 553, 2026-12-11).
  stone: 320,
};

const DIRECTIONS: readonly (readonly [number, number])[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];
/** Steps between torches in the tunnel. */
const TORCH_EVERY = 8;
/** Ore this close to the eyes is mined from where the bot stands. */
const ORE_REACH = 4.5;
const STEP_TIMEOUT_MS = 6_000;
const COLLECT_TIMEOUT_MS = 30_000;
/** Below this health the miner stops and lets the caller head home. */
const MIN_HEALTH = 10;
/**
 * Blocks the miner may lay where a step has no floor: filler first, then the
 * cobblestone the stair itself yields. The ground under home was hollowed by
 * old stairs and levelling cuts, and 143 runs in a day stopped on the first
 * step with "no floor" and mined nothing (2026-10-27).
 */
const FLOOR_ITEMS = ["dirt", "coarse_dirt", "andesite", "diorite", "granite", "tuff", "cobbled_deepslate", "cobblestone"];
/**
 * A stair blocked this close above its target depth tunnels from where it
 * stands: one stopped by a cave at y=33 on its way to 16, already in iron
 * country, and climbed 44 steps home with nothing (2026-10-28 17:47).
 */
const STAIR_SETTLE_RANGE = 24;
/**
 * Open cells (of the 26 around a missing floor) past which the gap is a cave,
 * not a hole: bridging down through the cavern under home took the bot into
 * a skeleton and two zombies, unarmored (2026-10-28 19:41).
 */
const CAVE_OPEN_CELLS = 8;
/**
 * Steps walked through already-open tunnel before the miner branches off
 * into fresh rock. Every iron run from 2026-12-08 18:29 on took the same
 * stair to the same tunnel at y=21, walked 200 cells of it to the walk cap
 * and came home with nothing: 1 iron in 28 runs, with thousands of ore
 * within 100 blocks of home.
 */
const OLD_TUNNEL_STEPS = 24;
/** A branch leaves this much rock on each side, so its walls are fresh. */
const BRANCH_SPACING = 2;
/** Cells along a new branch that must be untouched rock. */
const BRANCH_FRESH_DEPTH = 3;
/**
 * A tunnel blocked on every side (a cave) backs up this far along its own
 * trail looking for fresh rock to branch into. The ground under home is
 * cave on cave: four of ten iron runs on 2026-12-09 met one and came home
 * empty after a few steps.
 */
const REROUTE_BACK = 8;
/** Reroutes per run before the cave wins. */
const MAX_REROUTES = 3;
/**
 * A stair blocked far above its depth detours: back up to fresh rock, dig
 * this many cells sideways, and go on down from there. Every stair from
 * under home met a cave long before diamond depth (y=-54) and the first
 * diamond run came home empty (2026-12-09 12:43).
 */
const STAIR_DETOUR_STEPS = 4;
const MAX_STAIR_DETOURS = 3;
/** Blocks that fall into the opening when the cell under them is dug. */
const FALLING = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;
/** Faces to place a floor block against, the one below first. */
const FLOOR_FACES = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)];

/** World actions the miner drives; injectable for tests. */
export interface BranchMineActions {
  dig: (bot: Bot, block: Block, signal?: AbortSignal) => Promise<void>;
  travel: (bot: Bot, to: Vec3, signal?: AbortSignal) => Promise<boolean>;
  collect: (bot: Bot, targets: Block[], drop: string, target: number, signal?: AbortSignal, logger?: Logger) => Promise<void>;
  torch: (bot: Bot, floor: Block, at: Vec3, signal?: AbortSignal) => Promise<void>;
  /** Drop surplus junk (see `shedJunk`) so tunnel stone never crowds out the ore. */
  shed: (bot: Bot, protect: readonly string[], signal?: AbortSignal) => Promise<number>;
  /** Lay a block at `at` (an open cell under a step); false when there is nothing to lay or lean it on. */
  floor: (bot: Bot, at: Vec3, signal?: AbortSignal) => Promise<boolean>;
}

const DEFAULT_ACTIONS: BranchMineActions = {
  dig: async (bot, block, signal) => {
    await equipDigTool(bot, block, signal);
    await digBlock(bot, block, signal);
  },
  travel: async (bot, to, signal) => {
    const travel = await travelAndWait(bot, to, { range: 0.6, timeoutMs: STEP_TIMEOUT_MS, signal });
    return travel.status === "arrived" || travel.status === "already_there";
  },
  collect: async (bot, targets, drop, target, signal, logger) => {
    // Skips were silent: 26 ores seen in tunnel walls over 12 hours on
    // 2026-12-11 came to 5 raw iron, with nothing logged about the rest.
    const gained = await collectBlocks(bot, targets, () => countItem(bot, drop), target, () => {}, COLLECT_TIMEOUT_MS,
      (block, err) => logger?.warn({ ore: block.name, at: block.position, err: String(err).slice(0, 160) }, "branch mine: ore skipped"), signal);
    logger?.info({ seen: targets.length, gained, drop }, "branch mine: ore collected");
  },
  torch: async (bot, floor, at, signal) => {
    const torch = findItem(bot, "torch");
    if (torch === null) return;
    await equipItem(bot, torch, signal);
    await placeBlock(bot, floor, new Vec3(0, 1, 0), signal, at, "torch");
  },
  shed: (bot, protect, signal) => shedJunk(bot, protect, signal),
  floor: async (bot, at, signal) => {
    const item = FLOOR_ITEMS.map((name) => findItem(bot, name)).find((found) => found !== null) ?? null;
    if (item === null) return false;
    for (const face of FLOOR_FACES) {
      const reference = bot.blockAt(at.plus(face));
      if (reference === null || reference.boundingBox !== "block") continue;
      await equipItem(bot, item, signal);
      await placeBlock(bot, reference, face.scaled(-1), signal, at, item.name);
      return true;
    }
    return false;
  },
};

export interface BranchMineOptions {
  bot: Bot;
  actions?: Partial<BranchMineActions>;
  logger: Logger;
  /** Matches the ore block (and its deepslate variant). */
  isOre: (block: Block) => boolean;
  /** Item the ore drops ("raw_iron"). */
  drop: string;
  /** Total `drop` count to stop at. */
  target: number;
  targetY: number;
  tunnelLength: number;
  deadline: number;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  /** Where the stair began; set by branchMine itself. */
  startY?: number;
  /** Called with an ore's name when no carried tool can harvest it. */
  onUnharvestable?: (name: string) => void;
}

/**
 * Cobblestone this far below the stair's top is the bot's own patchwork
 * from earlier climbs, not a build: a stair stopped 32 cells down on it and
 * the iron run came back empty (2026-10-22 20:08).
 */
const OWN_COBBLE_DEPTH = 8;

export interface BranchMineResult {
  mined: number;
  reason: string;
}

/** How far a new stair moves when the ground under the last one is hollow. */
const ENTRANCE_SHIFT = 16;
/** Solid cells under a mine entrance before it counts as rock, not a cave roof. */
const ENTRANCE_SOLID_DEPTH = 6;
/**
 * Rock this deep is looked for first. The caves under home lie 10-30
 * blocks down: six solid cells passed over them, and 9 of 10 iron runs
 * after 18:33 on 2026-12-09 broke into one ("stair blocked: no floor").
 */
const ENTRANCE_DEEP_ROCK = 16;
/** Feet heights searched around the start for the entrance's ground. */
const ENTRANCE_SEARCH_DY = 16;

/**
 * Rings searched for a new entrance, nearest first, and the directions tried
 * on each: the eight compass points, then the eight between them. Eight
 * points on four rings ran out around home within two days (failed stairs,
 * fields, water channels): every iron run from 03:00 on 2026-12-11 ended
 * "No iron within 256 blocks" without digging at all. Sixteen directions on
 * rings to 64 give 80 starts; an 80-block ring (113 out on the diagonals)
 * walked the bot through far forests to its death three times in three
 * hours (deaths 549-551, 2026-12-11).
 */
const ENTRANCE_RINGS = [ENTRANCE_SHIFT, ENTRANCE_SHIFT * 1.5, ENTRANCE_SHIFT * 2, ENTRANCE_SHIFT * 3, ENTRANCE_SHIFT * 4];
const ENTRANCE_DIRECTIONS: readonly (readonly [number, number])[] = [
  ...([[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]] as const).map(([x, z]) => [x / Math.hypot(x, z), z / Math.hypot(x, z)] as const),
  ...[1, 3, 5, 7, 9, 11, 13, 15].map((k) => [Math.cos((k * Math.PI) / 8), Math.sin((k * Math.PI) / 8)] as const),
];
/**
 * Directions tried on a ring: the sixteen compass points near home, and on
 * the outer rings one about every ENTRANCE_ARC blocks around the circle.
 * Sixteen points on the 48- and 64-block rings sat 19-25 blocks apart; with
 * failed stairs ruling out 48 candidates the search found no start at all
 * while fresh rock lay between them (2026-12-11 19:30).
 */
const ENTRANCE_ARC = 8;
function directionsForRing(shift: number): readonly (readonly [number, number])[] {
  const count = Math.round((2 * Math.PI * shift) / ENTRANCE_ARC);
  if (count <= ENTRANCE_DIRECTIONS.length) return ENTRANCE_DIRECTIONS;
  return Array.from({ length: count }, (_, k) => [Math.cos((2 * Math.PI * k) / count), Math.sin((2 * Math.PI * k) / count)] as const);
}

/** A stair start this close to one that failed meets the same cave or base. */
const FAILED_STAIR_RADIUS = 6;
/** Failed stair starts remembered per bot. */
const FAILED_STAIR_LIMIT = 32;

/**
 * Stair starts that came back blocked, per bot. Every iron run on
 * 2026-12-01 started at home on the crafting table or over the cave, moved
 * 16 blocks to an entrance that also failed, and the next run did the same:
 * 46 failed equipment upgrades in a day, each through the same three starts.
 */
const failedStairs = new WeakMap<object, Vec3[]>();

/** Durable failed starts, surviving restarts; the in-memory list when unset. */
export interface FailedStairStore {
  list(bot: object): Vec3[];
  add(bot: object, at: Vec3): void;
}
let failedStairStore: FailedStairStore | null = null;

export function setFailedStairStore(store: FailedStairStore | null): void {
  failedStairStore = store;
}

export function noteFailedStair(bot: object, at: Vec3): void {
  if (failedStairStore !== null) {
    try { failedStairStore.add(bot, at); return; } catch { /* fall back to memory */ }
  }
  let starts = failedStairs.get(bot);
  if (starts === undefined) { starts = []; failedStairs.set(bot, starts); }
  if (starts.some((s) => s.equals(at))) return;
  starts.push(at.clone());
  if (starts.length > FAILED_STAIR_LIMIT) starts.shift();
}

/**
 * A run that found nothing where it dug: its stair start is spent. Only a
 * blocked stair used to count, so the stair at 23,59,-27 led run after run
 * to the same caved-in pocket at 24,37,-20 and back empty (2026-12-09).
 */
export function emptyBranchRun(result: BranchMineResult): boolean {
  // A run paused at dusk is not a spent stair: counted as one, every day's
  // diamond run began a new stair at the surface, reached y=17 at best, and
  // was paused again (2026-12-16 03:46-04:12, "dig failed: AbortError:
  // task paused"). Left open, the next run walks the same stair back down.
  if (/AbortError|task paused|interrupted/.test(result.reason)) return false;
  return result.mined === 0 && /^(stair blocked|tunnel blocked|tunnel finished|water or lava on every side)/.test(result.reason);
}

/** True when a stair from `at` would start beside one that already failed. */
export function nearFailedStair(bot: object, at: Vec3): boolean {
  let starts = failedStairs.get(bot) ?? [];
  if (failedStairStore !== null) {
    try { starts = failedStairStore.list(bot); } catch { /* memory only */ }
  }
  return starts.some((s) => Math.hypot(s.x - at.x, s.z - at.z) <= FAILED_STAIR_RADIUS);
}

/**
 * A spot about 16 blocks out (32 when nothing nearer qualifies) with solid
 * rock under it, to start a stair where the last one met a cave: home sits
 * on a cavern, and every stair from it either stopped at once or bridged
 * down into mobs (2026-10-28). `avoid` rejects starts known to fail.
 */
export function pickMineEntrance(
  blockAt: (p: Vec3) => { name: string; boundingBox: string } | null,
  from: Vec3,
  avoid: (p: Vec3) => boolean = () => false,
  rejected?: Record<string, number>,
): Vec3 | null {
  const reject = (why: string): void => { if (rejected !== undefined) rejected[why] = (rejected[why] ?? 0) + 1; };
  const solid = (p: Vec3): boolean => {
    const block = blockAt(p);
    return block !== null && block.boundingBox === "block" && !/water|lava|_leaves$|_log$/.test(block.name);
  };
  const open = (p: Vec3): boolean => {
    const block = blockAt(p);
    return block !== null && block.boundingBox !== "block" && !/water|lava/.test(block.name);
  };
  const wetAround = (feet: Vec3): boolean => {
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) for (const dy of [-1, -2]) {
      if (/water|lava/.test(blockAt(feet.offset(dx, dy, dz))?.name ?? "")) return true;
    }
    return false;
  };
  // The stair never digs farmland: a start picked on a field of the bot's
  // own stopped at the first step (2026-12-11 04:59, "farmland in the way").
  const nearField = (feet: Vec3): boolean => {
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (const dy of [-1, 0]) {
      if (/^(farmland|wheat|carrots|potatoes|beetroots)$/.test(blockAt(feet.offset(dx, dy, dz))?.name ?? "")) return true;
    }
    return false;
  };
  // Deep rock anywhere in the rings first; the old shallow test after.
  for (const depth of [ENTRANCE_DEEP_ROCK, ENTRANCE_SOLID_DEPTH]) for (const shift of ENTRANCE_RINGS) {
    if (depth === ENTRANCE_SOLID_DEPTH && shift > ENTRANCE_SHIFT * 2) continue;
    for (const [dx, dz] of directionsForRing(shift)) {
      // Diagonals keep the old corner points (16,16 on the first ring).
      const scale = Math.abs(dx) > 0.01 && Math.abs(dz) > 0.01 && Math.abs(Math.abs(dx) - Math.abs(dz)) < 0.01 ? shift * Math.SQRT2 : shift;
      const x = from.x + Math.round(dx * scale);
      const z = from.z + Math.round(dz * scale);
      if (avoid(new Vec3(x, from.y, z))) { reject("avoided"); continue; }
      let ground = false;
      for (let y = from.y + ENTRANCE_SEARCH_DY; y >= from.y - ENTRANCE_SEARCH_DY; y--) {
        const feet = new Vec3(x, y, z);
        if (!open(feet) || !open(feet.offset(0, 1, 0)) || !solid(feet.offset(0, -1, 0))) continue;
        ground = true;
        let rock = true;
        for (let d = 2; d <= depth + 1 && rock; d++) rock = solid(feet.offset(0, -d, 0));
        // The first steps go down beside the start: a dirt islet in a pond
        // passed the rock test and every way down was water (2026-12-09 12:31).
        // The first step lands beside the start, one down: rock under the
        // start alone left every way down open at a cave mouth, and runs
        // stopped on the first step (2026-12-09 19:47).
        const firstStep = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).some(([sx, sz]) => solid(feet.offset(sx, -2, sz)));
        if (rock && firstStep && !wetAround(feet) && !nearField(feet)) return feet;
        reject(!rock ? `hollow_below_${depth}` : !firstStep ? "no_first_step" : wetAround(feet) ? "wet" : "field");
        break;
      }
      if (!ground) reject("no_ground");
    }
  }
  return null;
}

/** Cells a step from `feet` toward `dir` must open: the landing cell, head room, and one above while stepping down. */
export function stepCells(feet: { x: number; y: number; z: number }, dir: readonly [number, number], down: boolean): Vec3[] {
  const x = feet.x + dir[0];
  const z = feet.z + dir[1];
  const y = down ? feet.y - 1 : feet.y;
  const cells = [new Vec3(x, y, z), new Vec3(x, y + 1, z)];
  if (down) cells.push(new Vec3(x, y + 2, z));
  return cells;
}

export async function branchMine(o: BranchMineOptions): Promise<BranchMineResult> {
  const { bot, logger } = o;
  const startCount = countItem(bot, o.drop);
  const mined = (): number => countItem(bot, o.drop) - startCount;
  // Every cell stood in, so the way back is the way in: a pathfinder search
  // up from 50 blocks down timed out ("Took too long to decide path").
  const trail: Vec3[] = [];
  // Ore seen in the walls that no carried tool can harvest: the iron pickaxe
  // wore out on a diamond run at y=-55 and every diamond after it took 23 s
  // to come to nothing ("ore collected", gained 0) while the run tunnelled
  // on (2026-12-16 04:19-04:22).
  const unharvestable = new Set<string>();
  o = { ...o, onUnharvestable: (name: string) => unharvestable.add(name) };
  const done = async (reason: string): Promise<BranchMineResult> => {
    const back = await retrace(o, trail);
    logger.info({ drop: o.drop, mined: mined(), reason, retraced: back }, "branch mine finished");
    return { mined: mined(), reason };
  };
  const stopNow = (): string | null => {
    if (o.signal?.aborted === true || o.shouldStop?.() === true) return "interrupted";
    if (Date.now() > o.deadline) return "time budget spent";
    if (bot.health < MIN_HEALTH) return `health ${bot.health} too low to keep mining`;
    if (countItem(bot, o.drop) >= o.target) return "target reached";
    if (unharvestable.size > 0) return `no pickaxe carried can harvest ${[...unharvestable].join(", ")}`;
    return null;
  };
  if (!bot.inventory.items().some((item) => item.name.endsWith("_pickaxe"))) return { mined: 0, reason: "no pickaxe" };

  const feet0 = bot.entity?.position.floored();
  if (feet0 === undefined) return { mined: 0, reason: "not spawned" };
  trail.push(feet0);
  o = { ...o, startY: feet0.y };
  // Start down whichever way the first steps stay clear of water and lava,
  // preferring one that already has a floor to land on.
  const dry = DIRECTIONS.filter((d) => stepCells(feet0, d, true).every((cell) => !cellTouchesLiquid(bot, cell) && !isLiquid(bot, cell)));
  let dir = dry.find((d) => bot.blockAt(stepCells(feet0, d, true)[0]!.offset(0, -1, 0))?.boundingBox === "block") ?? dry[0] ?? null;
  if (dir === null) return { mined: 0, reason: "water or lava on every side" };
  logger.info({ from: feet0, dir, targetY: o.targetY, drop: o.drop }, "branch mine: digging down");

  // Staircase down.
  let detours = 0;
  while ((bot.entity?.position.y ?? o.targetY) > o.targetY + 0.5) {
    const stop = stopNow();
    if (stop !== null) return done(stop);
    const stepped = await step(o, dir, true);
    if (stepped !== null) {
      const turned = await turn(o, dir, true);
      if (turned === null) {
        const far = (bot.entity?.position.y ?? Infinity) > o.targetY + STAIR_SETTLE_RANGE;
        // Near depth a detour is tried only from where the bot stands: the
        // stair at 16,21,-41 settled five above iron depth and tunnelled past
        // ore lying three below it (2026-12-09 19:51). Backing up there
        // would only start the tunnel higher.
        const here = bot.entity?.position.floored();
        const side: readonly [number, number] | null = detours >= MAX_STAIR_DETOURS ? null
          : far ? await backUpToFreshRock(o, trail, dir)
          : here === undefined ? null : freshSide(bot, here, dir);
        if (side === null && far) return done(`stair blocked: ${stepped}`);
        if (side !== null) {
          detours += 1;
          logger.info({ at: bot.entity?.position.floored(), dir: side, why: stepped }, "branch mine: stair blocked; detouring through fresh rock");
          for (let k = 0; k < STAIR_DETOUR_STEPS; k++) {
            const stop = stopNow();
            if (stop !== null) return done(stop);
            if (await step(o, side, false) !== null) break;
            trail.push(bot.entity!.position.floored());
          }
          dir = side;
          continue;
        }
        logger.info({ at: bot.entity?.position.floored(), why: stepped }, "branch mine: stair blocked near depth; tunnelling here");
        break;
      }
      dir = turned;
    }
    trail.push(bot.entity!.position.floored());
    await mineVisibleOre(o);
  }

  // Tunnel.
  // Only steps that dig count toward the length. Each run starts from the
  // same spot and heading, so every repeat walked the last run's tunnel and
  // found nothing: 0 iron twice in a row (2026-10-22 19:25-19:28). Counting
  // fresh rock extends the old tunnel instead; the walk is capped in case
  // it wanders through open cave.
  logger.info({ at: bot.entity?.position.floored(), dir }, "branch mine: tunnelling");
  let digs = 0;
  let open = 0;
  let reroutes = 0;
  const counting: BranchMineOptions = { ...o, actions: { ...act(o), dig: async (b, block, signal) => { digs += 1; await act(o).dig(b, block, signal); } } };
  for (let n = 0, walked = 0; n < o.tunnelLength && walked < o.tunnelLength * 4; walked++) {
    const stop = stopNow();
    if (stop !== null) return done(stop);
    const before = digs;
    const stepped = await step(counting, dir, false);
    if (stepped !== null) {
      const turned = await turn(counting, dir, false);
      if (turned === null) {
        const side: readonly [number, number] | null = reroutes < MAX_REROUTES ? await backUpToFreshRock(o, trail, dir) : null;
        if (side === null) return done(`tunnel blocked: ${stepped}`);
        reroutes += 1;
        open = 0;
        logger.info({ at: bot.entity?.position.floored(), dir: side, why: stepped }, "branch mine: tunnel blocked; branching off behind");
        dir = side;
        continue;
      }
      dir = turned;
    }
    trail.push(bot.entity!.position.floored());
    if (digs === before) {
      // Deep in an old tunnel: turn off it into rock no run has opened.
      const here = bot.entity!.position.floored();
      const side: readonly [number, number] | null = ++open >= OLD_TUNNEL_STEPS ? freshSide(bot, here, dir) : null;
      if (side !== null) {
        logger.info({ at: here, dir: side, walked: open }, "branch mine: old tunnel; branching into fresh rock");
        dir = side;
        open = 0;
      }
      continue;
    }
    open = 0;
    n += 1;
    await mineVisibleOre(o);
    if (n % TORCH_EVERY === 0) await placeTorch(o, dir);
    await act(o).shed(bot, [o.drop], o.signal).catch((err) => {
      if (o.signal?.aborted === true) throw err;
      o.logger.warn({ err: String(err) }, "branch mine: could not shed junk");
    });
  }
  return done("tunnel finished");
}

/**
 * Walk the trail back to its start, one cell at a time. Ore pickups can pull
 * the bot a step aside, so each leg is a short trip. Returns cells walked.
 */
async function retrace(o: BranchMineOptions, trail: readonly Vec3[]): Promise<number> {
  // Ore pickups pull the bot off the trail, so join it at the nearest cell
  // and skip one cell that will not take a step. Stalling on the first leg
  // left the bot digging a new stair up from y=15 (2026-10-22 19:41).
  const here = o.bot.entity?.position;
  let start = trail.length - 2;
  if (here !== undefined) {
    let best = Infinity;
    for (let i = 0; i < trail.length; i++) {
      const d = trail[i]!.offset(0.5, 0, 0.5).distanceTo(here);
      if (d <= best) { best = d; start = i; }
    }
    if (start === trail.length - 1 && best < 1) start -= 1;
  }
  let walked = 0;
  let misses = 0;
  for (let i = start; i >= 0; i--) {
    if (o.signal?.aborted === true) break;
    const cell = trail[i]!;
    if (!await act(o).travel(o.bot, new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5), o.signal)) {
      if (++misses < 2) continue;
      o.logger.warn({ at: cell, walked }, "branch mine: retrace stalled; leaving the rest to the trip home");
      break;
    }
    misses = 0;
    walked += 1;
  }
  return walked;
}

/**
 * Walk back along the trail until a cell has fresh rock to one side; the
 * trail is cut back to that cell, so the way home stays the way in.
 */
async function backUpToFreshRock(o: BranchMineOptions, trail: Vec3[], dir: readonly [number, number]): Promise<readonly [number, number] | null> {
  for (let back = 0; back < REROUTE_BACK && trail.length > 1; back++) {
    if (o.signal?.aborted === true || o.shouldStop?.() === true) return null;
    trail.pop();
    const cell = trail[trail.length - 1]!;
    if (!await act(o).travel(o.bot, new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5), o.signal)) return null;
    const side = freshSide(o.bot, cell, dir);
    if (side !== null) return side;
  }
  return null;
}

/**
 * A side of `feet` (perpendicular to `dir`) whose next few cells, and the
 * spacing beside them, are all untouched natural rock; null when neither is.
 * The preferred side alternates along the tunnel so branches fan both ways.
 */
export function freshSide(bot: Pick<Bot, "blockAt">, feet: Vec3, dir: readonly [number, number]): readonly [number, number] | null {
  // `+ 0` turns -0 into 0, so a heading compares equal to DIRECTIONS.
  const sides = [[dir[1] + 0, -dir[0] + 0], [-dir[1] + 0, dir[0] + 0]] as const;
  const order = (feet.x + feet.z) % 2 === 0 ? sides : [sides[1], sides[0]] as const;
  const rock = (p: Vec3): boolean => {
    const block = bot.blockAt(p);
    return block !== null && block.boundingBox === "block" && isNaturalBlock(block.name) && !/water|lava/.test(block.name) && !FALLING.test(block.name);
  };
  return order.find((side) => {
    for (let k = 1; k <= BRANCH_FRESH_DEPTH; k++) {
      for (let l = -BRANCH_SPACING; l <= BRANCH_SPACING; l++) {
        const cell = feet.offset(side[0] * k + dir[0] * l, 0, side[1] * k + dir[1] * l);
        if (!rock(cell) || !rock(cell.offset(0, 1, 0))) return false;
      }
    }
    return true;
  }) ?? null;
}

function act(o: BranchMineOptions): BranchMineActions {
  return { ...DEFAULT_ACTIONS, ...o.actions };
}

function isLiquid(bot: Bot, cell: Vec3): boolean {
  return /water|lava/.test(bot.blockAt(cell)?.name ?? "");
}

/** Try the side directions when the way ahead is unsafe. */
async function turn(o: BranchMineOptions, dir: readonly [number, number], down: boolean): Promise<readonly [number, number] | null> {
  for (const side of [[dir[1], -dir[0]], [-dir[1], dir[0]]] as const) {
    if (await step(o, side, down) === null) return side;
  }
  return null;
}

/** Open the step's cells and walk into it. Null on success, else why not. */
async function step(o: BranchMineOptions, dir: readonly [number, number], down: boolean): Promise<string | null> {
  const { bot } = o;
  const feet = bot.entity?.position.floored();
  if (feet === undefined) return "not spawned";
  const cells = stepCells(feet, dir, down);
  const floor = cells[0]!.offset(0, -1, 0);
  if (bot.blockAt(floor)?.boundingBox !== "block" && !await layFloor(o, floor)) return "no floor (a cave or drop)";
  // Gravel over the opening pours into the bot's head cell: a tunnel through
  // a gravel seam at y=15 buried and suffocated it in full kit (2026-10-28 18:40).
  if (FALLING.test(bot.blockAt(cells[cells.length - 1]!.offset(0, 1, 0))?.name ?? "")) return "loose gravel or sand overhead";
  for (const cell of cells) {
    if (isLiquid(bot, cell) || cellTouchesLiquid(bot, cell)) return "water or lava beside the way";
    const block = bot.blockAt(cell);
    if (block === null) return "unloaded";
    if (block.boundingBox !== "block") continue;
    const ownCobble = /^cobble(stone|d_deepslate)$/.test(block.name) && o.startY !== undefined && cell.y <= o.startY - OWN_COBBLE_DEPTH;
    if ((!isNaturalBlock(block.name) && !ownCobble) || block.name === "bedrock") return `${block.name} in the way`;
    try {
      await act(o).dig(bot, block, o.signal);
    } catch (err) {
      return `dig failed: ${String(err)}`;
    }
  }
  const target = cells[0]!;
  if (!await act(o).travel(bot, new Vec3(target.x + 0.5, target.y, target.z + 0.5), o.signal)) return "could not step";
  return null;
}

/** Close an open cell under a step with a carried block. */
async function layFloor(o: BranchMineOptions, at: Vec3): Promise<boolean> {
  const block = o.bot.blockAt(at);
  if (block === null || isLiquid(o.bot, at)) return false;
  if (openCellsAround(o.bot, at) > CAVE_OPEN_CELLS) return false;
  try {
    if (!await act(o).floor(o.bot, at, o.signal)) return false;
  } catch (err) {
    if (o.signal?.aborted === true) throw err;
    o.logger.warn({ at, err: String(err) }, "branch mine: could not lay a floor");
    return false;
  }
  const laid = o.bot.blockAt(at)?.boundingBox === "block";
  if (laid) o.logger.info({ at }, "branch mine: laid a floor over a gap");
  return laid;
}

/** Non-solid cells among the 26 around `at` (unloaded counts as open). */
function openCellsAround(bot: Bot, at: Vec3): number {
  let open = 0;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    if (dx === 0 && dy === 0 && dz === 0) continue;
    if (bot.blockAt(at.offset(dx, dy, dz))?.boundingBox !== "block") open += 1;
  }
  return open;
}

/** Mine exposed ore within reach, skipping any that would open water or lava. */
async function mineVisibleOre(o: BranchMineOptions): Promise<void> {
  const { bot } = o;
  const eyes = bot.entity?.position.offset(0, 1.62, 0);
  if (eyes === undefined) return;
  const positions = bot.findBlocks({ matching: (block: Block) => o.isOre(block), maxDistance: Math.ceil(ORE_REACH), count: 16 });
  const targets = positions
    // Not under gravel or sand: an ore at 404,15,349 opened a gap under a
    // gravel seam, the gravel fell into the bot's head and it suffocated
    // (death 687, 2026-12-15 01:16).
    .filter((position) => position.offset(0.5, 0.5, 0.5).distanceTo(eyes) <= ORE_REACH && hasAirNeighbor(bot, position) && !cellTouchesLiquid(bot, position)
      && !FALLING.test(bot.blockAt(position.offset(0, 1, 0))?.name ?? ""))
    .map((position) => bot.blockAt(position))
    .filter((block): block is Block => block !== null)
    .filter((block) => {
      if (canHarvest(bot, block)) return true;
      o.onUnharvestable?.(block.name);
      return false;
    });
  if (targets.length === 0) return;
  o.logger.info({ ores: targets.length, at: bot.entity?.position.floored() }, "branch mine: ore in the walls");
  await act(o).collect(bot, targets, o.drop, o.target, o.signal, o.logger).catch((err) => {
    if (o.signal?.aborted === true) throw err;
    o.logger.warn({ err: String(err) }, "branch mine: ore collection failed");
  });
}

/** True when a carried item can harvest `block` (or it needs no particular tool). */
function canHarvest(bot: Bot, block: Block): boolean {
  const harvest = (block as { harvestTools?: Record<string, boolean> }).harvestTools;
  if (harvest === undefined || harvest === null) return true;
  return bot.inventory.items().some((item) => harvest[String(item.type)] === true);
}

/** Light the tunnel: a torch on the floor one step back, best effort. */
async function placeTorch(o: BranchMineOptions, dir: readonly [number, number]): Promise<void> {
  const { bot } = o;
  const feet = bot.entity?.position.floored();
  if (feet === undefined) return;
  const behind = feet.offset(-dir[0], 0, -dir[1]);
  const floor = bot.blockAt(behind.offset(0, -1, 0));
  if (floor === null || floor.boundingBox !== "block" || bot.blockAt(behind)?.name !== "air") return;
  try {
    await act(o).torch(bot, floor, behind, o.signal);
  } catch (err) {
    if (o.signal?.aborted === true) throw err;
    o.logger.warn({ err: String(err) }, "branch mine: torch placement failed");
  }
}

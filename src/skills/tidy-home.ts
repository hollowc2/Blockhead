import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import { throwIfAborted } from "../agent/world-actions.js";
import type { PlacedBlocksRepository } from "../memory/placed-blocks.js";
import { travelAndWait, travelHomeAndWait, walkIntoReach } from "../minecraft/movement.js";
import { isNaturalBlock } from "../minecraft/natural-blocks.js";
import { digBlock, digSpareStation, equipToolForBlock } from "../minecraft/primitives.js";
import { normalizeDimension } from "../minecraft/protection.js";
import { findBlocksNearPoint, pickUpDropsNear } from "../minecraft/world.js";
import { isDroppedItemEntity } from "../policy/combat.js";
import { BASE_INTERIOR_RADIUS, baseLayoutFor, placeFillBlock } from "./base.js";
import type { SkillResult } from "./skill-library.js";
import { withTravel } from "./reasons.js";

/**
 * Pick up the spare crafting tables around home. Every craft that missed
 * the home table set down another one beside home: 44 of them by
 * 2026-12-08, roofing a hut, walling cells and boxing the bot into a pocket
 * it could not leave. The table nearest the home anchor stays.
 */

/** How far around home tables count as home's. */
const TIDY_RADIUS = 16;
/** Tables taken per run; the background re-checks between runs. */
const MAX_PER_RUN = 8;
/** A table that could not be reached or broken is left alone this long. */
const RETRY_MS = 60 * 60_000;
const TRAVEL_TIMEOUT_MS = 60_000;
/**
 * Item drops this close to home are home's: a creeper blast scattered both
 * home chests' contents on 2026-12-13 and nothing picked them up before
 * they despawned. Only drops the bot can see (loaded entities) count.
 */
const SPILL_RADIUS = 12;
/** Drop piles walked to per run, and the time each walk may take. */
const MAX_DROPS_PER_RUN = 32;
const DROP_WALK_TIMEOUT_MS = 6_000;
/** An unreachable pile (on a roof, in a pit) is left this long; drops despawn in five minutes. */
const DROP_RETRY_MS = 5 * 60_000;

export interface TidyHomeData { spare: number; taken: number; failed: number; drops?: number; cleared?: number; grounded?: number }

export interface TidyHomeOptions {
  bot: Bot;
  state: AgentState;
  logger: Logger;
  placedBlocks?: PlacedBlocksRepository;
}

/**
 * Around the house, its own blocks above the floor that are not the base
 * are clutter: a second plank shell built one block off before 21b15e9,
 * cobblestone perch pillars and night-shelter seals. On 2026-12-19 the bot
 * sealed itself into the gap between the two shells for 34 hours.
 */
const CLUTTER_RADIUS = 6;
const CLUTTER_HEIGHT = 6;
const CLUTTER_BLOCK = /^(?:[a-z_]+_planks|[a-z_]+_log|cobblestone|cobbled_deepslate|dirt|coarse_dirt|granite|diorite|andesite|stone|gravel|sand|[a-z_]+_door)$/;
const MAX_CLUTTER_PER_RUN = 24;

/**
 * Put the ground back around the house: open cells up to its ground level
 * (one under the floor), lowest first so each lands on solid. By 2026-12-20
 * stairs dug from home had left a crater five deep around the house, and
 * trips home stalled climbing out of it. A little per run, every quarter
 * hour, so progression keeps its turn.
 */
// Out to the crater rim: 8 stopped four blocks short of the cliff east of home,
// where every trip home stalled climbing out (2026-12-20 12:44, 14:29).
const GROUND_RADIUS = 12;
const GROUND_MAX_DEPTH = 8;
const GROUND_PER_RUN = 48;
const GROUND_INTERVAL_MS = 15 * 60_000;
/** Cobblestone kept back for shelters and pillars. */
const GROUND_RESERVE = 16;
const GROUND_FILL = ["dirt", "cobblestone", "cobbled_deepslate"] as const;

const PROTECTED_HOME_BLOCKS = /(?:chest|furnace|smoker|blast_furnace|barrel|shulker|_bed$|_door$|crafting_table|torch|spawner|obsidian|nether_portal)$/;
const OBSTRUCTION_REACH = 4.2;

export class TidyHomeRunner {
  /** Cells that failed, keyed by position, with the time they may be tried again. */
  private readonly deferred = new Map<string, number>();

  constructor(private readonly opts: TidyHomeOptions) {}

  /** Earliest time the next ground pass may run. */
  private groundDueAt = 0;

  /**
   * Open cells around the house at or under its ground level with solid
   * below, lowest first, then nearest the bot. Never the house footprint
   * (build_base floors it), never over farmland, crops, leaves or logs, and
   * never beside water or lava.
   */
  groundCells(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    if (home === null || self === undefined || self === null) return [];
    if (Math.hypot(self.x - home.x, self.z - home.z) > TIDY_RADIUS * 2) return [];
    const top = Math.floor(home.y) - 1;
    const cx = Math.floor(home.x), cz = Math.floor(home.z);
    const now = Date.now();
    const cells: Vec3[] = [];
    for (let dx = -GROUND_RADIUS; dx <= GROUND_RADIUS; dx++) for (let dz = -GROUND_RADIUS; dz <= GROUND_RADIUS; dz++) {
      if (Math.abs(dx) <= BASE_INTERIOR_RADIUS + 1 && Math.abs(dz) <= BASE_INTERIOR_RADIUS + 1) continue;
      for (let y = top - GROUND_MAX_DEPTH; y <= top; y++) {
        const cell = new Vec3(cx + dx, y, cz + dz);
        if (!/^(air|cave_air)$/.test(bot.blockAt(cell)?.name ?? "")) continue;
        const below = bot.blockAt(cell.offset(0, -1, 0));
        if (below === null || below.boundingBox !== "block" || /farmland|_leaves$|_log$|_bed$|chest|torch/.test(below.name)) continue;
        if ((this.deferred.get(`ground:${cell.toString()}`) ?? 0) > now) continue;
        const wet = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].some(([ox, oy, oz]) => /water|lava/.test(bot.blockAt(cell.offset(ox!, oy!, oz!))?.name ?? ""));
        if (!wet) cells.push(cell);
      }
    }
    return cells.sort((a, b) => a.y - b.y || a.distanceTo(self) - b.distanceTo(self));
  }

  /** Fill blocks carried beyond the reserve. */
  private groundMaterial(): number {
    let total = 0;
    for (const item of this.opts.bot.inventory?.items?.() ?? []) {
      if ((GROUND_FILL as readonly string[]).includes(item.name.replace(/^minecraft:/, ""))) total += item.count;
    }
    return Math.max(0, total - GROUND_RESERVE);
  }

  /** Ground cells a pass would fill now: none until the pass is due and fill is carried. */
  groundWork(): number {
    if (Date.now() < this.groundDueAt || this.groundMaterial() < 8) return 0;
    return Math.min(GROUND_PER_RUN, this.groundCells().length);
  }

  private fillItem(top: boolean): import("prismarine-item").Item | null {
    const items = this.opts.bot.inventory.items();
    const order = top ? GROUND_FILL : ["cobblestone", "cobbled_deepslate", "dirt"];
    for (const name of order) {
      const item = items.find((carried) => carried.name.replace(/^minecraft:/, "") === name);
      if (item !== undefined) return item;
    }
    return null;
  }

  private async restoreGround(data: TidyHomeData, signals: TaskSignals | undefined): Promise<boolean> {
    const home = this.opts.state.home;
    if (home === null || Date.now() < this.groundDueAt) return false;
    this.groundDueAt = Date.now() + GROUND_INTERVAL_MS;
    const top = Math.floor(home.y) - 1;
    for (let placed = 0, tries = 0; placed < GROUND_PER_RUN && tries < GROUND_PER_RUN * 2 && this.groundMaterial() > 0; tries++) {
      if (signals?.checkpoint() === false) return true;
      const cell = this.groundCells()[0];
      if (cell === undefined) break;
      const item = this.fillItem(cell.y === top);
      if (item === null) break;
      let ok = false;
      try {
        ok = await placeFillBlock(this.opts.bot, item, cell, this.opts.logger, signals?.signal);
      } catch (error) {
        throwIfAborted(signals?.signal);
        if (signals?.checkpoint() === false) return true;
      }
      if (ok) { placed += 1; data.grounded = (data.grounded ?? 0) + 1; }
      else this.deferred.set(`ground:${cell.toString()}`, Date.now() + RETRY_MS);
    }
    if ((data.grounded ?? 0) > 0) this.opts.logger.info({ grounded: data.grounded, left: this.groundCells().length }, "tidy home: put back ground around the house");
    return false;
  }

  /** Spare tables near home, nearest first; empty while home's chunks are unloaded. */
  spareTables(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    if (home === null || self === undefined || self === null || typeof bot.findBlocks !== "function") return [];
    if (Math.hypot(self.x - home.x, self.z - home.z) > TIDY_RADIUS * 2) return [];
    const anchor = new Vec3(home.x, home.y, home.z);
    const tables = findBlocksNearPoint(bot, anchor, block => block.name === "crafting_table", TIDY_RADIUS, 256)
      .sort((a, b) => a.distanceTo(anchor) - b.distanceTo(anchor));
    const now = Date.now();
    // Keep the station: the table nearest the home anchor.
    return tables.slice(1).filter(cell => (this.deferred.get(cell.toString()) ?? 0) <= now && !holdsSomethingUp(bot, cell));
  }

  /** Clearable obstructions blocking the doorway corridor into home. */
  entranceObstructions(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    if (home === null || self === undefined || self === null) return [];
    if (Math.hypot(self.x - home.x, self.z - home.z) > TIDY_RADIUS * 2) return [];
    const cx = Math.floor(home.x);
    const layout = baseLayoutFor(home);
    const floorY = layout.floorY;
    const doorZ = layout.doorCells[0]!.z;
    const candidates = [
      new Vec3(cx, floorY + 2, doorZ + 2),
      new Vec3(cx, floorY + 1, doorZ + 2),
      new Vec3(cx, floorY, doorZ + 2),
      new Vec3(cx, floorY + 1, doorZ + 1),
      new Vec3(cx, floorY, doorZ + 1),
      ...layout.doorCells.slice().reverse(),
    ];
    return candidates.filter((cell) => this.canClearObstruction(cell, bot.blockAt(cell)));
  }

  /** Clearable headroom obstructions at eye height inside the starter base. */
  interiorObstructions(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    if (home === null || self === undefined || self === null) return [];
    if (Math.hypot(self.x - home.x, self.z - home.z) > TIDY_RADIUS * 2) return [];
    const cx = Math.floor(home.x);
    const cz = Math.floor(home.z);
    const y = Math.floor(home.y) + 1;
    const cells: Vec3[] = [];
    for (let dz = BASE_INTERIOR_RADIUS; dz >= -BASE_INTERIOR_RADIUS; dz--) {
      const dxs: number[] = [];
      for (let dx = -BASE_INTERIOR_RADIUS; dx <= BASE_INTERIOR_RADIUS; dx++) dxs.push(dx);
      dxs.sort((a, b) => Math.abs(a) - Math.abs(b));
      for (const dx of dxs) {
        const cell = new Vec3(cx + dx, y, cz + dz);
        if (this.canClearObstruction(cell, bot.blockAt(cell))) cells.push(cell);
      }
    }
    return cells;
  }

  /** The bot's own building blocks around the house that are not the house, top down. */
  strayClutter(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    const worldId = this.opts.state.worldId;
    if (home === null || self === undefined || self === null || this.opts.placedBlocks === undefined || worldId === null) return [];
    if (Math.hypot(self.x - home.x, self.z - home.z) > TIDY_RADIUS * 2) return [];
    const layout = baseLayoutFor(home);
    const k = (c: { x: number; y: number; z: number }): string => `${c.x},${c.y},${c.z}`;
    const base = new Set([...layout.wallCells, ...layout.roofCells, ...layout.doorCells, ...layout.floorCells, ...layout.chestSlots, layout.tableSlot, layout.furnaceSlot].map(k));
    const dimension = normalizeDimension(home.dimension);
    const now = Date.now();
    const cx = Math.floor(home.x), cz = Math.floor(home.z);
    const cells: Vec3[] = [];
    for (let y = layout.floorY + CLUTTER_HEIGHT; y >= layout.floorY; y--) {
      for (let dx = -CLUTTER_RADIUS; dx <= CLUTTER_RADIUS; dx++) for (let dz = -CLUTTER_RADIUS; dz <= CLUTTER_RADIUS; dz++) {
        const cell = new Vec3(cx + dx, y, cz + dz);
        if (base.has(k(cell)) || (this.deferred.get(`obs:${cell.toString()}`) ?? 0) > now) continue;
        const block = bot.blockAt(cell);
        if (block === null) continue;
        const bare = block.name.replace(/^minecraft:/, "");
        if (block.boundingBox !== "block" && !bare.endsWith("_door")) continue;
        if (!CLUTTER_BLOCK.test(bare) || bare.endsWith("trapdoor")) continue;
        // A door's own upper half is not something it holds up.
        if (holdsSomethingUp(bot, cell) && !(bare.endsWith("_door") && bot.blockAt(cell.offset(0, 1, 0))?.name === block.name)) continue;
        if (this.opts.placedBlocks.placedHere(worldId, dimension, cell, bare)) cells.push(cell);
      }
    }
    return cells;
  }

  private canClearObstruction(cell: Vec3, block: Block | null, clutter = false): boolean {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    if (home === null || block === null) return false;
    const bare = block.name.replace(/^minecraft:/, "");
    // A stray door of the bot's own (not the base's) is clutter like its frame.
    const strayDoor = clutter && bare.endsWith("_door") && !bare.endsWith("trapdoor");
    if (block.boundingBox !== "block" && !strayDoor) return false;
    if (strayDoor) {
      if ((this.deferred.get(`obs:${cell.toString()}`) ?? 0) > Date.now()) return false;
      const worldId = this.opts.state.worldId;
      return this.opts.placedBlocks !== undefined && worldId !== null && this.opts.placedBlocks.placedHere(worldId, normalizeDimension(home.dimension), cell, bare);
    }
    if (PROTECTED_HOME_BLOCKS.test(bare) || holdsSomethingUp(bot, cell)) return false;
    if ((this.deferred.get(`obs:${cell.toString()}`) ?? 0) > Date.now()) return false;
    if (isNaturalBlock(bare)) return true;
    const worldId = this.opts.state.worldId;
    if (this.opts.placedBlocks === undefined || worldId === null) return false;
    return this.opts.placedBlocks.placedHere(worldId, normalizeDimension(home.dimension), cell, bare);
  }

  private async clearObstructionCells(cells: readonly Vec3[], exterior: boolean, data: TidyHomeData, signals: TaskSignals | undefined, limit = MAX_PER_RUN, clutter = false): Promise<boolean> {
    const bot = this.opts.bot;
    const signal = signals?.signal;
    for (const cell of cells.slice(0, limit)) {
      if (signals?.checkpoint() === false) return true;
      const block = bot.blockAt(cell);
      if (!this.canClearObstruction(cell, block, clutter) || block === null) continue;
      try {
        const dist = bot.entity?.position?.distanceTo(cell.offset(0.5, 0.5, 0.5)) ?? Infinity;
        if (dist > OBSTRUCTION_REACH) {
          if (exterior) {
            await travelAndWait(bot, cell, { range: 3.5, timeoutMs: 25_000, signal, shouldAbort: () => signals?.checkpoint() === false });
            if (signals?.checkpoint() === false) return true;
          }
          const afterDist = bot.entity?.position?.distanceTo(cell.offset(0.5, 0.5, 0.5)) ?? Infinity;
          if (afterDist > OBSTRUCTION_REACH && !(await walkIntoReach(bot, block, signal))) {
            throw new Error("out of reach");
          }
        }
        await equipToolForBlock(bot, block, signal).catch(() => undefined);
        await digBlock(bot, block, signal);
        await pickUpDropsNear(bot, cell, signal);
        data.cleared = (data.cleared ?? 0) + 1;
      } catch (error) {
        throwIfAborted(signal);
        if (signals?.checkpoint() === false) return true;
        data.failed += 1;
        this.deferred.set(`obs:${cell.toString()}`, Date.now() + RETRY_MS);
        this.opts.logger.info({ at: cell, block: block.name, error: String(error) }, "tidy home: left an obstruction");
      }
    }
    return false;
  }

  /** Dropped items near home the bot can see, nearest home first, skipping deferred piles. */
  homeDrops(): Vec3[] {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    if (home === null || bot.entities === undefined) return [];
    const anchor = new Vec3(home.x, home.y, home.z);
    const now = Date.now();
    return Object.values(bot.entities)
      .filter((entity) => isDroppedItemEntity(entity) && entity.position.distanceTo(anchor) <= SPILL_RADIUS
        && (this.deferred.get(`drop:${entity.position.floored().toString()}`) ?? 0) <= now)
      .map((entity) => entity.position.clone())
      .sort((a, b) => a.distanceTo(anchor) - b.distanceTo(anchor));
  }

  /** Walk over the drops lying around home; returns the piles reached. */
  private async gatherDrops(signals: TaskSignals | undefined): Promise<number> {
    const bot = this.opts.bot;
    let reached = 0;
    for (let walked = 0; walked < MAX_DROPS_PER_RUN; walked += 1) {
      if (signals?.checkpoint() === false) return reached;
      const self = bot.entity?.position;
      const next = this.homeDrops().sort((a, b) => (self === undefined ? 0 : a.distanceTo(self) - b.distanceTo(self)))[0];
      if (next === undefined) return reached;
      const trip = await travelAndWait(bot, next, { range: 1, timeoutMs: DROP_WALK_TIMEOUT_MS, signal: signals?.signal });
      if (trip.status === "aborted" || trip.status === "not_ready" || trip.status === "wrong_dimension") return reached;
      if (trip.status === "arrived" || trip.status === "already_there") {
        reached += 1;
        // Give the server a moment to hand the pile over before re-reading.
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      } else {
        this.deferred.set(`drop:${next.floored().toString()}`, Date.now() + DROP_RETRY_MS);
      }
    }
    return reached;
  }

  async run(options: { signals?: TaskSignals } = {}): Promise<SkillResult<TidyHomeData>> {
    const bot = this.opts.bot;
    const signals = options.signals;
    const signal = signals?.signal;
    const home = this.opts.state.home;
    const data: TidyHomeData = { spare: 0, taken: 0, failed: 0, cleared: 0 };
    if (home === null) return { ok: false, status: "failed", errorCode: "NOT_READY", message: "no home to tidy", retryable: false, data };
    const interrupted = (): SkillResult<TidyHomeData> => ({ ok: false, status: "interrupted", message: "interrupted", data });

    const entrance = this.entranceObstructions();
    if (entrance.length > 0 && await this.clearObstructionCells(entrance, true, data, signals)) return interrupted();

    // Clutter first, from outside: a stray shell's door and bed walled the
    // bot in beside the house, and every trip home failed before it got
    // the chance (2026-12-20 13:00).
    const clutter = this.strayClutter();
    if (clutter.length > 0) {
      this.opts.logger.info({ clutter: clutter.length }, "tidy home: taking down stray blocks around the house");
      if (await this.clearObstructionCells(clutter, true, data, signals, MAX_CLUTTER_PER_RUN, true)) return interrupted();
    }

    // The ground too, from wherever the bot is: the crater it fills is what
    // keeps the trip home from arriving (2026-12-20 14:45).
    if (await this.restoreGround(data, signals)) return interrupted();

    const travel = await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS * 2, signal, shouldAbort: () => signals?.checkpoint() === false });
    if (signals?.checkpoint() === false) return interrupted();
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      if ((data.cleared ?? 0) > 0 || (data.grounded ?? 0) > 0) {
        return { ok: true, status: "completed", message: `Tidied home: cleared ${data.cleared ?? 0} obstructions and stray blocks, put back ${data.grounded ?? 0} blocks of ground.`, data };
      }
      return withTravel({ ok: false, status: "failed", errorCode: "PATH_UNREACHABLE", message: `could not reach home: ${travel.status}`, retryable: true, data }, travel);
    }

    const interior = this.interiorObstructions();
    if (interior.length > 0 && await this.clearObstructionCells(interior, false, data, signals)) return interrupted();

    data.drops = await this.gatherDrops(signals);
    if (signals?.checkpoint() === false) return interrupted();

    const spare = this.spareTables();
    data.spare = spare.length;
    for (const cell of spare.slice(0, MAX_PER_RUN)) {
      if (signals?.checkpoint() === false) return interrupted();
      const block = bot.blockAt(cell);
      if (block?.name !== "crafting_table") continue;
      try {
        if (!(await walkIntoReach(bot, block, signal))) throw new Error("out of reach");
        await equipToolForBlock(bot, block, signal).catch(() => undefined);
        await digSpareStation(bot, block, signal);
        await pickUpDropsNear(bot, cell, signal);
        data.taken += 1;
      } catch (error) {
        throwIfAborted(signal);
        if (signals?.checkpoint() === false) return interrupted();
        data.failed += 1;
        this.deferred.set(cell.toString(), Date.now() + RETRY_MS);
        this.opts.logger.info({ at: cell, error: String(error) }, "tidy home: left a spare table");
      }
    }
    const left = this.spareTables().length;
    this.opts.logger.info({ ...data, left }, "tidy home: complete");
    if (data.taken === 0 && (data.cleared ?? 0) === 0 && (data.grounded ?? 0) === 0 && (data.spare > 0 || entrance.length > 0 || interior.length > 0 || clutter.length > 0)) {
      return { ok: false, status: "failed", errorCode: "PATH_UNREACHABLE", message: "could not clear home obstructions or spare crafting tables", retryable: true, data };
    }
    const parts: string[] = [];
    if ((data.cleared ?? 0) > 0) parts.push(`cleared ${data.cleared} obstructions`);
    if (data.taken > 0) parts.push(`picked up ${data.taken} spare crafting tables`);
    if ((data.grounded ?? 0) > 0) parts.push(`put back ${data.grounded} blocks of ground`);
    return { ok: true, status: "completed", message: parts.length > 0 ? `Tidied home: ${parts.join(", ")}.` : "Home is tidy.", data };
  }
}

/** A door, bed or torch standing on the table would come down with it. */
function holdsSomethingUp(bot: Bot, cell: Vec3): boolean {
  const above = bot.blockAt(cell.offset(0, 1, 0));
  return above !== null && /_door$|_bed$|torch$|_sign$|_carpet$|rail$|flower_pot$/.test(above.name);
}

import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { TaskSignals } from "../agent/scheduler.js";
import { asEscapeMove, throwIfAborted } from "../agent/world-actions.js";
import { bareName } from "../minecraft/inventory.js";
import { travelAndWait } from "../minecraft/movement.js";
import { cancelEating, digBlock, eatFood, equipItem, equipToolForBlock, placeBlock } from "../minecraft/primitives.js";
import { FOOD_ITEM_NAMES } from "./gather-food.js";
import { HOSTILE_MOB_NAMES, isMobEntity } from "../policy/combat.js";
import { TOOL_FAMILIES } from "./expedition.js";
import { sleep as waitMs, withTimeout, type SkillResult } from "./skill-library.js";
import { withTravel } from "./reasons.js";

/**
 * Emergency night shelter: with no bed to sleep in, CobbleBob stood in the
 * open all night and spiders and skeletons killed him three times on a fresh
 * world's first night. This digs a small sealed pocket and waits for day:
 *
 *   surface  y-1   S  .        S = the shaft he digs straight down (4 deep)
 *            y-2   S  .        P = a side pocket at the shaft's bottom,
 *            y-3   S  P          one block over, two tall; he steps in and
 *            y-4   S  P          refills the shaft from below
 *
 * Every mob on the surface then stands at least 4 blocks above his feet with
 * two blocks of untouched ground over his head, and the shaft is solid again.
 * In the morning the pathfinder digs and towers him back out.
 */

/** Longest one meal may take in the shelter, and the wait after a failed one. */
const SHELTER_EAT_TIMEOUT_MS = 10_000;
const SHELTER_EAT_RETRY_MS = 30_000;

/** Ticks (time of day) from which the bot heads underground: before mobs spawn at ~13000. */
export const SHELTER_START_TICK = 12_500;
/**
 * From this tick the bot starts no new errand and sleeps at home: bedtime
 * (12541) is under a minute away, inside the sleep skill's wait for it.
 */
export const EVENING_TICK = 11_400;
/** The earliest a long trip home starts; farther than this allows, the bot shelters where it is. */
export const DUSK_RETURN_EARLIEST_TICK = 9_000;
/** Overland pace assumed for the trip home, blocks per second, with detours. */
const HOMEWARD_PACE = 2;
/** Spare time on arrival before the shelter tick. */
const HOMEWARD_MARGIN_S = 30;

/**
 * The tick by which a trip home `distance` blocks long must start to beat
 * the shelter tick, or null when it would have to start before the earliest
 * dusk return. Two nights on 2026-12-09 caught the bot 50-110 blocks out;
 * the shelter there failed 25 times in a day and the night mobs killed it.
 */
export function duskReturnTick(distance: number): number | null {
  const tick = SHELTER_START_TICK - Math.ceil((distance / HOMEWARD_PACE + HOMEWARD_MARGIN_S) * 20);
  return tick < DUSK_RETURN_EARLIEST_TICK ? null : tick;
}

/** How far around the bot to look for a diggable spot. */
const SPOT_SEARCH_RADIUS = 6;
/**
 * The second, wider search when nothing near qualifies. Home's plank roof and
 * cobblestone floors left no spot within 6 blocks; ground 8-10 blocks out
 * would have done (2026-11-30, 30 failed shelters in one night).
 */
const WIDE_SPOT_SEARCH_RADIUS = 12;
/** The last hut search, past home's floors and pits to open ground. */
const FAR_SPOT_SEARCH_RADIUS = 24;
/** How far above/below the bot's feet the surface of a candidate column may be. */
const SPOT_SEARCH_HEIGHT = 2;
/** Shaft depth below the surface feet level. */
const SHAFT_DEPTH = 4;
/** Hunger at and above which health regenerates. */
const REGEN_FOOD = 18;
/** Poll cadence while waiting for morning. */
const WAIT_POLL_MS = 2_000;
/** Max wait for a fall to settle after digging the block underfoot. */
const FALL_SETTLE_MS = 3_000;
const STEP_TIMEOUT_MS = 15_000;
const BREAKOUT_TIMEOUT_MS = 60_000;
/** Budget and tolerance for sneaking to the middle of the hut cell before walling in. */
const CENTER_TIMEOUT_MS = 2_000;
const CENTER_TOLERANCE = 0.15;
/** How long a shelter claimed before login waits for the bot to spawn. */
const SPAWN_WAIT_MS = 30_000;

const AIR = new Set(["air", "cave_air", "void_air"]);
const FLUIDS = new Set(["water", "flowing_water", "lava", "flowing_lava", "bubble_column"]);
/** Plants and snow layers the bot can stand in; they do not block the shaft. */
const STANDABLE_PLANTS = /^(?:short_grass|grass|tall_grass|fern|large_fern|dead_bush|snow|[a-z_]+_tulip|dandelion|poppy|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|lily_of_the_valley|sunflower|lilac|rose_bush|peony|[a-z_]+_mushroom|sweet_berry_bush)$/;
/** Soil: diggable quickly by hand, never falls, never melts. */
const SOIL = new Set(["dirt", "coarse_dirt", "rooted_dirt", "grass_block", "podzol", "mycelium", "mud", "clay", "snow_block", "moss_block"]);
/** Stone that needs a pickaxe to dig in reasonable time (and to drop anything). */
const STONE = new Set(["stone", "deepslate", "tuff", "calcite", "andesite", "diorite", "granite", "sandstone", "red_sandstone", "terracotta", "netherrack", "blackstone", "basalt", "smooth_basalt", "dripstone_block"]);
/** Full blocks worth spending on refilling the shaft, best first. */
const FILL_PREFERENCE = ["dirt", "coarse_dirt", "cobblestone", "cobbled_deepslate", "netherrack", "andesite", "diorite", "granite", "tuff", "stone", "deepslate", "sandstone", "mud", "clay", "moss_block", "rooted_dirt", "podzol", "mycelium", "grass_block"];

export interface Cell { x: number; y: number; z: number }

/** A block lookup by integer coordinates: the block's bare name, or null when the chunk is not loaded. */
export type CellLookup = (x: number, y: number, z: number) => string | null;

export interface ShelterSpot {
  /** Surface feet cell of the shaft column (the bot stands here to start). */
  shaft: Cell;
  /** Horizontal direction from the shaft to the side pocket. */
  dir: { dx: number; dz: number };
}

const DIRS = [{ dx: 1, dz: 0 }, { dx: -1, dz: 0 }, { dx: 0, dz: 1 }, { dx: 0, dz: -1 }] as const;

export function isShelterNight(timeOfDay: number): boolean {
  return timeOfDay >= SHELTER_START_TICK;
}

/**
 * A thunderstorm darkens the sky enough for hostiles, phantoms included, to
 * spawn at noon: at frozen noon a storm brought phantoms and zombies down on
 * home and killed the bot twice (2026-10-05 13:09 fall, 13:17 creeper).
 */
export function isThundering(bot: { thunderState?: number; isRaining?: boolean }): boolean {
  // A storm needs rain too (the server's bed rule, mirrored by mineflayer):
  // a thunder level left over after the rain stopped had the bot trying to
  // sleep at frozen noon every few seconds (2026-10-21).
  return bot.isRaining === true && (bot.thunderState ?? 0) > 0;
}

/**
 * Leaving at tick 0 walked into the night's zombies and spiders before the
 * sun had burned them (13:20, down to 1 HP from full). Wait for full morning,
 * and for the area to clear, but not past mid-morning: a mob in shade can
 * linger all day.
 */
const LEAVE_AFTER_TICK = 1_500;
const LEAVE_ANYWAY_TICK = 4_000;
/** Hostiles this close to the pocket keep the bot sealed in. */
const EXIT_THREAT_RADIUS = 16;
/** Vertical limit for exit threat checks: mobs farther above/below are in another cave layer. */
export const EXIT_THREAT_VERTICAL = 8;

/** True when a mob is close enough both horizontally/3D and vertically to threaten a shelter exit. */
export function mobThreatensExit(
  self: { x: number; y: number; z: number },
  mob: { x: number; y: number; z: number },
  radius: number,
  maxDy = EXIT_THREAT_VERTICAL,
): boolean {
  return Math.abs(mob.y - self.y) <= maxDy && Math.hypot(mob.x - self.x, mob.y - self.y, mob.z - self.z) <= radius;
}

/**
 * Mobs the sun does not burn: "leave anyway by mid-morning" assumed undead.
 * Sealed at 11 health among three pillagers, the bot healed to full, broke
 * out at mid-morning into the same three and was shot from 20 to 2 in six
 * seconds (death 633, 2026-12-13). Crossbows outrange 16, so they are
 * looked for farther out.
 */
export const DAYLIGHT_PROOF_MOBS: ReadonlySet<string> = new Set(["pillager", "vindicator", "evoker", "illusioner", "ravager", "witch", "creeper"]);
export const DAYLIGHT_PROOF_RADIUS = 24;
/**
 * Longest the sun-proof hold keeps a shelter shut. Beside the pillager
 * outpost the pillagers never leave: sealed at 3 health with nothing to eat,
 * the bot sat 45 minutes unable to heal or go for food (2026-12-13 20:12).
 */
const DAYLIGHT_PROOF_MAX_HOLD_MS = 10 * 60_000;
/** Health below which a shelter that can heal stays shut, day or not. */
const SHELTER_EXIT_MIN_HEALTH = 12;
/** Wait after finding the bot already sealed, for nearby entities to load. */
const SEALED_SETTLE_MS = 3_000;

export function shelterCanLeave(timeOfDay: number, hostileNearby: boolean, daylightProofNearby = false): boolean {
  if (isShelterNight(timeOfDay) || timeOfDay < LEAVE_AFTER_TICK) return false;
  if (daylightProofNearby) return false;
  return !hostileNearby || timeOfDay >= LEAVE_ANYWAY_TICK;
}

function passable(name: string | null): boolean {
  return name !== null && (AIR.has(name) || STANDABLE_PLANTS.test(name));
}

function fluid(name: string | null): boolean {
  return name !== null && FLUIDS.has(name);
}

/** A block the shelter may dig out: soil always, stone only with a pickaxe. */
export function diggableShelterBlock(name: string | null, hasPickaxe: boolean): boolean {
  if (name === null) return false;
  return SOIL.has(name) || (hasPickaxe && (STONE.has(name) || /(?:^|_)ore$/.test(name)));
}

/** Solid, stable ground for a roof or a floor (never falls, never melts). */
function solidGround(name: string | null): boolean {
  return diggableShelterBlock(name, true) || name === "cobblestone" || name === "cobbled_deepslate" || name === "bedrock";
}

/** Pause auto-eat around sealing placements so bread is never swapped into the hand. */
async function withAutoEatPaused<T>(bot: Bot, fn: () => Promise<T>): Promise<T> {
  const autoEat = (bot as unknown as { autoEat?: { disableAuto?: () => void; enableAuto?: () => void; cancelEat?: () => Promise<void> | void } }).autoEat;
  autoEat?.disableAuto?.();
  try {
    await Promise.resolve(autoEat?.cancelEat?.()).catch(() => undefined);
    return await fn();
  } finally {
    autoEat?.enableAuto?.();
  }
}

/** The cells the shelter digs out for a spot. */
export function shelterDigCells(spot: ShelterSpot): { shaft: Cell[]; pocket: Cell[] } {
  const { shaft: s, dir } = spot;
  const shaft = Array.from({ length: SHAFT_DEPTH }, (_, i) => ({ x: s.x, y: s.y - 1 - i, z: s.z }));
  const px = s.x + dir.dx;
  const pz = s.z + dir.dz;
  const bottom = s.y - SHAFT_DEPTH;
  return { shaft, pocket: [{ x: px, y: bottom, z: pz }, { x: px, y: bottom + 1, z: pz }] };
}

/** The pocket's feet cell, where the bot spends the night. */
export function shelterPocketFeet(spot: ShelterSpot): Cell {
  return { x: spot.shaft.x + spot.dir.dx, y: spot.shaft.y - SHAFT_DEPTH, z: spot.shaft.z + spot.dir.dz };
}

/** True when `spot` can be dug and sealed safely (see the module comment). */
export function validShelterSpot(cell: CellLookup, spot: ShelterSpot, hasPickaxe: boolean): boolean {
  const { shaft: s } = spot;
  // He must be able to stand on the surface cell to start.
  if (!passable(cell(s.x, s.y, s.z)) || !passable(cell(s.x, s.y + 1, s.z))) return false;
  const { shaft, pocket } = shelterDigCells(spot);
  const dug = [...shaft, ...pocket];
  if (!dug.every((c) => diggableShelterBlock(cell(c.x, c.y, c.z), hasPickaxe))) return false;
  const bottom = s.y - SHAFT_DEPTH;
  const p = pocket[0]!;
  // Floors under the shaft (the refill's first reference) and the pocket.
  if (!solidGround(cell(s.x, bottom - 1, s.z)) || !solidGround(cell(p.x, bottom - 1, p.z))) return false;
  // Two blocks of stable roof over the pocket: nothing falls in, and a mob
  // on the surface stays 4 blocks above his feet.
  if (!solidGround(cell(p.x, bottom + 2, p.z)) || !solidGround(cell(p.x, bottom + 3, p.z))) return false;
  // No fluid may touch any dug cell, or it floods the pocket.
  const dugKeys = new Set(dug.map((c) => `${c.x},${c.y},${c.z}`));
  for (const c of dug) {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const n = { x: c.x + dx, y: c.y + dy, z: c.z + dz };
      if (dugKeys.has(`${n.x},${n.y},${n.z}`)) continue;
      const name = cell(n.x, n.y, n.z);
      if (name === null || fluid(name)) return false;
    }
  }
  // The pocket's walls (other than the shaft side) must be solid so it is sealed.
  for (const c of pocket) {
    for (const d of DIRS) {
      const n = { x: c.x + d.dx, y: c.y, z: c.z + d.dz };
      if (n.x === s.x && n.z === s.z) continue;
      if (!solidGround(cell(n.x, n.y, n.z))) return false;
    }
  }
  return true;
}

/**
 * The nearest valid shelter spot around `origin` (the bot's feet cell), or
 * null. Columns are searched outward; within one column the surface may sit
 * a couple of blocks above or below the bot.
 */
export function findShelterSpot(cell: CellLookup, origin: Cell, hasPickaxe: boolean, radius = SPOT_SEARCH_RADIUS): ShelterSpot | null {
  const columns: Array<{ x: number; z: number; d: number }> = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      const d = Math.hypot(dx, dz);
      if (d <= radius) columns.push({ x: origin.x + dx, z: origin.z + dz, d });
    }
  }
  columns.sort((a, b) => a.d - b.d);
  for (const column of columns) {
    for (let dy = 0; dy <= SPOT_SEARCH_HEIGHT; dy++) {
      for (const y of dy === 0 ? [origin.y] : [origin.y + dy, origin.y - dy]) {
        for (const dir of DIRS) {
          const spot: ShelterSpot = { shaft: { x: column.x, y, z: column.z }, dir: { dx: dir.dx, dz: dir.dz } };
          if (validShelterSpot(cell, spot, hasPickaxe)) return spot;
        }
      }
    }
  }
  return null;
}

/**
 * True when the cell at `feet` is a sealed pocket: solid on all four sides at
 * feet and head height and above the head. A resumed shelter task (paused by
 * a reflex, or a restart) that finds the bot already sealed simply waits.
 */
export function isSealedPocket(cell: CellLookup, feet: Cell): boolean {
  const solid = (x: number, y: number, z: number): boolean => {
    const name = cell(x, y, z);
    return name !== null && !passable(name) && !fluid(name);
  };
  if (!solid(feet.x, feet.y + 2, feet.z)) return false;
  for (const d of DIRS) {
    if (!solid(feet.x + d.dx, feet.y, feet.z + d.dz) || !solid(feet.x + d.dx, feet.y + 1, feet.z + d.dz)) return false;
  }
  return true;
}

/**
 * One block the surface hut places: `cell` against a face of `reference`
 * (a block that is solid by then: natural ground or an earlier placement).
 */
export interface HutPlacement { cell: Cell; reference: Cell }

/**
 * The fallback when there is no ground to dig into (sand, gravel and water
 * everywhere: ~234 production failures gave up with cobblestone in the
 * bag). The bot stands still and walls itself in on the surface: four walls
 * at feet and head height and a roof, the same cells `isSealedPocket`
 * checks. Placements come in order, each against a block that is solid by
 * then: feet walls on the ground, head walls on the feet walls, and the roof
 * against a block beside it at roof height (a cap on one head wall when
 * nothing is there yet). Falling ground is fine to stand and build on;
 * nothing is dug. Null when the site cannot be sealed this way: fluid at the
 * feet, a wall cell or the roof, unsupported wall cells, or an unloaded cell.
 */
export function hutPlacements(cell: CellLookup, feet: Cell): HutPlacement[] | null {
  const solid = (name: string | null): boolean => name !== null && !passable(name) && !fluid(name);
  const { x, y, z } = feet;
  if (!passable(cell(x, y, z)) || !passable(cell(x, y + 1, z)) || !solid(cell(x, y - 1, z))) return null;
  const walls: HutPlacement[] = [];
  const heads: HutPlacement[] = [];
  for (const d of DIRS) {
    const low = { x: x + d.dx, y, z: z + d.dz };
    const high = { x: low.x, y: y + 1, z: low.z };
    const lowName = cell(low.x, low.y, low.z);
    if (passable(lowName)) {
      if (!solid(cell(low.x, y - 1, low.z))) return null;
      walls.push({ cell: low, reference: { x: low.x, y: y - 1, z: low.z } });
    } else if (!solid(lowName)) return null;
    const highName = cell(high.x, high.y, high.z);
    if (passable(highName)) heads.push({ cell: high, reference: low });
    else if (!solid(highName)) return null;
  }
  const roof = { x, y: y + 2, z };
  const roofName = cell(roof.x, roof.y, roof.z);
  if (solid(roofName)) return [...walls, ...heads];
  if (!passable(roofName)) return null;
  const beside = DIRS.map((d) => ({ x: x + d.dx, y: y + 2, z: z + d.dz }));
  const anchor = beside.find((c) => solid(cell(c.x, c.y, c.z)));
  if (anchor !== undefined) return [...walls, ...heads, { cell: roof, reference: anchor }];
  const cap = beside.find((c) => passable(cell(c.x, c.y, c.z)));
  if (cap === undefined) return null;
  return [...walls, ...heads, { cell: cap, reference: { x: cap.x, y: y + 1, z: cap.z } }, { cell: roof, reference: cap }];
}

/**
 * The nearest surface hut site around `origin` that `blocks` placeable
 * blocks can seal, searched like `findShelterSpot`. Null when none.
 */
export function findHutSite(cell: CellLookup, origin: Cell, blocks: number, radius = SPOT_SEARCH_RADIUS): { feet: Cell; placements: HutPlacement[] } | null {
  const columns: Array<{ x: number; z: number; d: number }> = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      const d = Math.hypot(dx, dz);
      if (d <= radius) columns.push({ x: origin.x + dx, z: origin.z + dz, d });
    }
  }
  columns.sort((a, b) => a.d - b.d);
  for (const column of columns) {
    for (let dy = 0; dy <= SPOT_SEARCH_HEIGHT; dy++) {
      for (const y of dy === 0 ? [origin.y] : [origin.y + dy, origin.y - dy]) {
        const feet = { x: column.x, y, z: column.z };
        const placements = hutPlacements(cell, feet);
        if (placements !== null && placements.length <= blocks) return { feet, placements };
      }
    }
  }
  return null;
}

/** True when the bot at `feet` sits in a surface hut (open air over its roof) rather than a dug pocket. */
export function inSurfaceHut(cell: CellLookup, feet: Cell): boolean {
  return passable(cell(feet.x, feet.y + 3, feet.z));
}

export interface NightShelterOptions {
  bot: Bot;
  logger: Logger;
  /** Owner work waiting: give up the shelter so the owner is not kept waiting until morning. */
  ownerWorkPending?: () => boolean;
}

export interface NightShelterData {
  sheltered: boolean;
  spot: ShelterSpot | null;
  interruptions: number;
  /** Blocks this run placed for a surface hut, taken down again on the way out. */
  hutCells?: Cell[];
}

/** Deterministic runner for the `night_shelter` task. One run at a time. */
export class NightShelterRunner {
  private running = false;
  private signals: TaskSignals | null = null;
  private stopRequested = false;
  /** When a failed meal may be tried again (epoch ms). */
  private eatRetryAt = 0;
  private interruptions = 0;

  constructor(private readonly opts: NightShelterOptions) {}

  get isRunning(): boolean {
    return this.running;
  }

  async run(options: { signals?: TaskSignals; resumeState?: { interruptions?: number }; healUntilHealth?: number } = {}): Promise<SkillResult<NightShelterData>> {
    if (this.running) return { ok: false, status: "blocked", errorCode: "ALREADY_RUNNING", message: "already sheltering" };
    this.running = true;
    this.signals = options.signals ?? null;
    this.stopRequested = false;
    this.interruptions = typeof options.resumeState?.interruptions === "number" ? options.resumeState.interruptions : 0;
    const data: NightShelterData = { sheltered: false, spot: null, interruptions: this.interruptions };
    try {
      return await this.execute(data, options.healUntilHealth ?? 0);
    } finally {
      this.running = false;
      this.signals = null;
    }
  }

  private async execute(data: NightShelterData, requestedHeal = 0): Promise<SkillResult<NightShelterData>> {
    // Never step out badly hurt while healing is possible: resumed after a
    // restart at 3 health with no heal target, the shelter broke out "at
    // day" into the pillagers that had put it there (2026-12-13 20:11).
    const healUntilHealth = Math.max(requestedHeal, this.canHeal() ? SHELTER_EXIT_MIN_HEALTH : 0);
    this.daylightHoldSince = null;
    const bot = this.opts.bot;
    // A shelter queued before a restart is claimed as soon as anything pokes
    // the scheduler, which can be before login: wait for the world briefly
    // instead of failing a non-retryable shelter at dusk.
    if (!(await this.spawned())) return this.fail(data, "NOT_READY", "bot is not spawned");
    const cell = this.lookup();

    if (!isSealedPocket(cell, this.feet())) {
      if (bot.health >= healUntilHealth && !isShelterNight(bot.time.timeOfDay) && !isThundering(bot)) return { ok: true, status: "completed", data, message: "It is day; no shelter needed." };
      const dug = await asEscapeMove(() => this.digIn(data, cell));
      if (dug !== null) return dug;
    } else {
      this.opts.logger.info({ at: this.feet() }, "night shelter: already sealed in; waiting for day");
      // Fresh from a login the entity list is still filling: judged at once,
      // the pillagers outside were not there yet and the bot walked out.
      await waitMs(SEALED_SETTLE_MS);
    }
    data.sheltered = true;

    // Wait out the night, sealed in.
    let lastHoldReason: string | null = null;
    while (bot.health < healUntilHealth || isThundering(bot) || !shelterCanLeave(bot.time.timeOfDay, this.hostileNearby(), this.daylightHold())) {
      this.checkInterrupt();
      if (this.stopRequested) return this.interrupted(data);
      const reason = this.holdReason(healUntilHealth);
      if (reason !== null && reason !== lastHoldReason) {
        lastHoldReason = reason;
        this.opts.logger.info({ reason, timeOfDay: bot.time.timeOfDay, health: bot.health }, "night shelter: holding");
      }
      if (bot.health >= healUntilHealth && this.opts.ownerWorkPending?.() === true) {
        this.opts.logger.info("night shelter: owner work is waiting; leaving the shelter early");
        break;
      }
      // Health only comes back at 18 hunger: eat what is carried, in place.
      // At 5.9 health and 17 food with 4 bread, the bot dug out of a sealed
      // pocket at y=3 "to find food" and 4 cave zombies killed it in the gap
      // (death 538, 2026-12-11).
      if (Number.isFinite(bot.food) && bot.food < REGEN_FOOD && Date.now() >= this.eatRetryAt) {
        const food = (bot.inventory?.items?.() ?? []).find((item) => FOOD_ITEM_NAMES[bareName(item.name)] === true);
        if (food !== undefined) {
          this.opts.logger.info({ health: bot.health, food: bot.food, eating: food.name }, "night shelter: eating to heal");
          try {
            await withTimeout(SHELTER_EAT_TIMEOUT_MS, eatFood(bot, food.name, this.signals?.signal), () => cancelEating(bot, this.signals?.signal), this.signals?.signal);
          } catch (err) {
            if (this.signals?.signal.aborted === true) return this.interrupted(data);
            this.opts.logger.warn({ err: String(err) }, "night shelter: could not eat");
            this.eatRetryAt = Date.now() + SHELTER_EAT_RETRY_MS;
          }
          continue;
        }
      }
      // Hungry with nothing to eat, the
      // bot sat sealed at 5 health from 13:36 into the next day waiting for
      // a heal that could not come (2026-12-09); by day with no mob about,
      // it goes for food instead.
      if (healUntilHealth > 0 && bot.health < healUntilHealth && Number.isFinite(bot.food) && bot.food < REGEN_FOOD
        && !isThundering(bot) && shelterCanLeave(bot.time.timeOfDay, this.hostileNearby(), this.daylightHold())) {
        this.opts.logger.info({ health: bot.health, food: bot.food }, "night shelter: too hungry to heal; leaving to find food");
        const out = await this.breakOut(data);
        if (out !== null) return out;
        return { ok: true, status: "completed", data, message: "Too hungry to heal; out of the shelter to find food." };
      }
      await waitMs(WAIT_POLL_MS);
    }

    this.opts.logger.info({ at: this.feet() }, "night shelter: day, breaking out");
    const out = await this.breakOut(data);
    if (out !== null) return out;
    return { ok: true, status: "completed", data, message: healUntilHealth > 0 ? "Health recovered. Out of the shelter." : "Morning. Out of the shelter." };
  }

  /** Dig the shaft and pocket, step in, refill the shaft. Null on success. */
  private async digIn(data: NightShelterData, cell: CellLookup): Promise<SkillResult<NightShelterData> | null> {
    const bot = this.opts.bot;
    const signal = this.signals?.signal;
    const hasPickaxe = TOOL_FAMILIES.pickaxe.some((name) => bot.inventory.items().some((item) => bareName(item.name) === name));
    const origin = this.feet();
    const blocks = this.fillCount();
    let spot = findShelterSpot(cell, origin, hasPickaxe);
    const nearHut = spot === null ? findHutSite(cell, origin, blocks) : null;
    if (spot === null && nearHut === null) spot = findShelterSpot(cell, origin, hasPickaxe, WIDE_SPOT_SEARCH_RADIUS);
    if (spot === null) {
      // Home's floors, pits and walls fill the wide ring too: a bedless night
      // there failed to shelter every minute (2026-12-09 15:46-15:56).
      const hut = nearHut ?? findHutSite(cell, origin, blocks, WIDE_SPOT_SEARCH_RADIUS) ?? findHutSite(cell, origin, blocks, FAR_SPOT_SEARCH_RADIUS);
      if (hut === null) return { ...this.fail(data, "RESOURCE_NOT_FOUND", "no safe ground to dig a night shelter in nearby"), reason: "world.no_safe_ground" };
      return this.buildHut(data, hut.feet);
    }
    data.spot = spot;
    this.opts.logger.info({ spot, hasPickaxe }, "night shelter: digging in");

    // Stand exactly on the shaft column. Digging is allowed on the way: a bot
    // perched on an old scaffold pillar in a canopy (4+ blocks up, more than
    // the pathfinder's 3-block drop) could never get down to dig in.
    const start = await travelAndWait(bot, spot.shaft, { range: 0, timeoutMs: STEP_TIMEOUT_MS, allowDig: true, shouldAbort: this.travelAbort, signal });
    if (this.stopRequested) return this.interrupted(data);
    if (start.status !== "arrived" && start.status !== "already_there") {
      if (start.status !== "aborted") {
        const hut = findHutSite(this.lookup(), this.feet(), this.fillCount());
        if (hut !== null) {
          this.opts.logger.warn({ spot: spot.shaft, status: start.status, hut: hut.feet }, "night shelter: could not reach dig spot; falling back to surface hut");
          return this.buildHut(data, hut.feet);
        }
      }
      return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not reach the shelter spot: ${start.status}`), start);
    }

    // Dig straight down, dropping one block at a time.
    const { shaft, pocket } = shelterDigCells(spot);
    for (const c of shaft) {
      const failure = await this.dig(data, c);
      if (failure !== null) return failure;
      await this.settleAt(c.y);
    }
    // Dig the side pocket (feet then head) and step in.
    for (const c of pocket) {
      const failure = await this.dig(data, c);
      if (failure !== null) return failure;
    }
    const feet = shelterPocketFeet(spot);
    const step = await travelAndWait(bot, feet, { range: 0, timeoutMs: STEP_TIMEOUT_MS, allowDig: false, shouldAbort: this.travelAbort, signal });
    if (this.stopRequested) return this.interrupted(data);
    if (step.status !== "arrived" && step.status !== "already_there") return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not step into the shelter pocket: ${step.status}`), step);

    // Refill the shaft bottom-up; the first two blocks seal the pocket.
    const bottomUp = [...shaft].reverse();
    let placed = 0;
    const interruptedResult = await withAutoEatPaused(bot, async (): Promise<SkillResult<NightShelterData> | null> => {
      for (const c of bottomUp) {
        this.checkInterrupt();
        if (this.stopRequested) return this.interrupted(data);
        const item = this.fillItem();
        if (item === null) break;
        const reference = bot.blockAt(new Vec3(c.x, c.y - 1, c.z));
        if (reference === null) break;
        try {
          throwIfAborted(signal);
          await equipItem(bot, item, signal);
          await placeBlock(bot, reference, new Vec3(0, 1, 0), signal, c, bareName(item.name));
          placed += 1;
        } catch (err) {
          if (signal?.aborted === true) return this.interrupted(data);
          this.opts.logger.warn({ at: c, err: String(err) }, "night shelter: could not refill the shaft");
          break;
        }
      }
      return null;
    });
    if (interruptedResult !== null) return interruptedResult;
    if (placed < 2 && !isSealedPocket(this.lookup(), this.feet())) {
      return this.fail(data, "INSUFFICIENT_MATERIALS", "could not seal the night shelter");
    }
    this.opts.logger.info({ at: this.feet(), refilled: placed }, "night shelter: dug in");
    return null;
  }

  /** Wall the bot in on the surface (see `hutPlacements`). Null on success. */
  private async buildHut(data: NightShelterData, site: Cell): Promise<SkillResult<NightShelterData> | null> {
    const bot = this.opts.bot;
    const signal = this.signals?.signal;
    this.opts.logger.info({ site }, "night shelter: no ground to dig into; walling in on the surface");
    const start = await travelAndWait(bot, site, { range: 0, timeoutMs: STEP_TIMEOUT_MS, allowDig: false, shouldAbort: this.travelAbort, signal });
    if (this.stopRequested) return this.interrupted(data);
    if (start.status !== "arrived" && start.status !== "already_there") return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not reach the shelter spot: ${start.status}`), start);
    // Plan from where the bot actually stands: arrival may be a cell off.
    const feet = this.feet();
    const placements = hutPlacements(this.lookup(), feet);
    if (placements === null) return { ...this.fail(data, "RESOURCE_NOT_FOUND", "no safe ground to dig a night shelter in nearby"), reason: "world.no_safe_ground" };
    await this.centerOn(feet);
    const interruptedResult = await withAutoEatPaused(bot, async (): Promise<SkillResult<NightShelterData> | null> => {
      for (const { cell: c, reference: r } of placements) {
        this.checkInterrupt();
        if (this.stopRequested) return this.interrupted(data);
        const target = bot.blockAt(new Vec3(c.x, c.y, c.z));
        if (target !== null && !passable(bareName(target.name))) continue;
        const item = this.fillItem();
        const reference = bot.blockAt(new Vec3(r.x, r.y, r.z));
        if (item === null || reference === null) break;
        try {
          throwIfAborted(signal);
          await equipItem(bot, item, signal);
          await placeBlock(bot, reference, new Vec3(c.x - r.x, c.y - r.y, c.z - r.z), signal, c, bareName(item.name));
          (data.hutCells ??= []).push(c);
        } catch (err) {
          if (signal?.aborted === true) return this.interrupted(data);
          this.opts.logger.warn({ at: c, err: String(err) }, "night shelter: could not place a hut block");
          break;
        }
      }
      return null;
    });
    if (interruptedResult !== null) return interruptedResult;
    if (!isSealedPocket(this.lookup(), this.feet())) return this.fail(data, "INSUFFICIENT_MATERIALS", "could not seal the night shelter");
    this.opts.logger.info({ at: this.feet(), placed: placements.length }, "night shelter: walled in");
    return null;
  }

  /**
   * Sneak to the middle of `feet`'s cell: pathfinder arrival can leave the
   * body overlapping a wall cell, and the server refuses a block there.
   */
  private async centerOn(feet: Cell): Promise<void> {
    const bot = this.opts.bot;
    const target = new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5);
    const deadline = Date.now() + CENTER_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        const p = bot.entity.position;
        if (Math.abs(p.x - target.x) <= CENTER_TOLERANCE && Math.abs(p.z - target.z) <= CENTER_TOLERANCE) return;
        await bot.lookAt(new Vec3(target.x, p.y + 1.62, target.z), true);
        bot.setControlState("sneak", true);
        bot.setControlState("forward", true);
        await waitMs(50);
        bot.setControlState("forward", false);
      }
    } finally {
      bot.setControlState("forward", false);
      bot.setControlState("sneak", false);
    }
  }

  /** Back outside: the pathfinder digs natural ground and towers up, or out through a hut wall. */
  private async breakOut(data: NightShelterData): Promise<SkillResult<NightShelterData> | null> {
    const bot = this.opts.bot;
    const self = bot.entity?.position;
    if (self === undefined || self === null) return null;
    if (inSurfaceHut(this.lookup(), this.feet())) return this.leaveHut(data);
    const surfaceY = Math.floor(self.y) + SHAFT_DEPTH;
    const out = await travelAndWait(bot, { x: Math.floor(self.x), y: surfaceY, z: Math.floor(self.z) }, {
      range: 2,
      timeoutMs: BREAKOUT_TIMEOUT_MS,
      allowDig: true,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return this.interrupted(data);
    if (out.status !== "arrived" && out.status !== "already_there") {
      // Not fatal: the next trip anywhere digs out the same way.
      this.opts.logger.warn({ travel: out }, "night shelter: break-out trip did not reach the surface");
    }
    return null;
  }

  /** Out of a surface hut: walk two cells out, digging through the wall, onto open ground if there is some. */
  private async leaveHut(data: NightShelterData): Promise<SkillResult<NightShelterData> | null> {
    // Take the hut down: its walls left at home walled the home cell off and
    // every trip home failed beside it (2026-11-30). Walls before the roof,
    // so nothing is left hanging; a block that will not break stays.
    for (const c of [...(data.hutCells ?? [])].sort((a, b) => a.y - b.y)) {
      const failure = await this.dig(data, c);
      if (failure?.status === "interrupted") return failure;
      if (failure !== null) this.opts.logger.warn({ at: c, reason: failure.message }, "night shelter: could not take down a hut block");
    }
    data.hutCells = [];
    const cell = this.lookup();
    const feet = this.feet();
    const isClearOutside = (c: Cell): boolean => passable(cell(c.x, c.y, c.z)) && passable(cell(c.x, c.y + 1, c.z)) && !passable(cell(c.x, c.y - 1, c.z)) && !fluid(cell(c.x, c.y - 1, c.z));
    const orderedDirs = [...DIRS].sort((a, b) => {
      const aClear = isClearOutside({ x: feet.x + 2 * a.dx, y: feet.y, z: feet.z + 2 * a.dz });
      const bClear = isClearOutside({ x: feet.x + 2 * b.dx, y: feet.y, z: feet.z + 2 * b.dz });
      return Number(bClear) - Number(aClear);
    });
    const outside = orderedDirs.map((d) => ({ x: feet.x + 2 * d.dx, y: feet.y, z: feet.z + 2 * d.dz }));
    let target = outside.find(isClearOutside) ?? outside[0]!;
    // Resumed/reconnected inside a surface hut (or walled in by defense),
    // hutCells is empty: explicitly dig a 2-high doorway out before walking.
    if (isSealedPocket(this.lookup(), feet)) {
      for (const d of orderedDirs) {
        const wallFeet = { x: feet.x + d.dx, y: feet.y, z: feet.z + d.dz };
        const wallHead = { x: feet.x + d.dx, y: feet.y + 1, z: feet.z + d.dz };
        const feetName = cell(wallFeet.x, wallFeet.y, wallFeet.z);
        const headName = cell(wallHead.x, wallHead.y, wallHead.z);
        if (feetName === null || headName === null || fluid(feetName) || fluid(headName) || feetName === "bedrock" || headName === "bedrock") continue;
        const feetDig = await this.dig(data, wallFeet);
        if (feetDig?.status === "interrupted") return feetDig;
        const headDig = await this.dig(data, wallHead);
        if (headDig?.status === "interrupted") return headDig;
        if (passable(this.lookup()(wallFeet.x, wallFeet.y, wallFeet.z)) && passable(this.lookup()(wallHead.x, wallHead.y, wallHead.z))) {
          target = { x: feet.x + 2 * d.dx, y: feet.y, z: feet.z + 2 * d.dz };
          break;
        }
      }
    }
    const out = await travelAndWait(this.opts.bot, target, { range: 1, timeoutMs: BREAKOUT_TIMEOUT_MS, allowDig: true, shouldAbort: this.travelAbort, signal: this.signals?.signal });
    if (this.stopRequested) return this.interrupted(data);
    if (out.status !== "arrived" && out.status !== "already_there") {
      this.opts.logger.warn({ travel: out }, "night shelter: could not walk out of the hut");
    }
    return null;
  }

  private async dig(data: NightShelterData, c: Cell): Promise<SkillResult<NightShelterData> | null> {
    const bot = this.opts.bot;
    const signal = this.signals?.signal;
    this.checkInterrupt();
    if (this.stopRequested) return this.interrupted(data);
    const block = bot.blockAt(new Vec3(c.x, c.y, c.z));
    if (block === null) return this.fail(data, "NOT_READY", "shelter block is not loaded");
    if (passable(bareName(block.name))) return null;
    try {
      throwIfAborted(signal);
      await equipToolForBlock(bot, block, signal);
      await digBlock(bot, block, signal);
    } catch (err) {
      if (signal?.aborted === true) return this.interrupted(data);
      return this.fail(data, "NOT_READY", `could not dig the shelter: ${String(err)}`);
    }
    return null;
  }

  /** Wait until the bot has dropped onto the floor at `floorY + 0`'s cell (feet at `y`). */
  private async settleAt(y: number): Promise<void> {
    const deadline = Date.now() + FALL_SETTLE_MS;
    while (Date.now() < deadline) {
      const entity = this.opts.bot.entity;
      if (entity !== null && entity !== undefined && entity.onGround && Math.floor(entity.position.y + 0.01) <= y) return;
      await waitMs(100);
    }
  }

  private fillItem(): ReturnType<Bot["inventory"]["items"]>[number] | null {
    const items = this.opts.bot.inventory.items();
    for (const name of FILL_PREFERENCE) {
      const item = items.find((candidate) => bareName(candidate.name) === name);
      if (item !== undefined) return item;
    }
    return null;
  }

  /** True once the bot has an entity, waiting up to `SPAWN_WAIT_MS` for it. */
  private async spawned(): Promise<boolean> {
    const deadline = Date.now() + SPAWN_WAIT_MS;
    while (this.opts.bot.entity === null || this.opts.bot.entity === undefined) {
      if (Date.now() >= deadline || this.signals?.signal.aborted === true) return false;
      await waitMs(200);
    }
    return true;
  }

  /** Placeable blocks carried (everything `fillItem` may pick). */
  private fillCount(): number {
    return this.opts.bot.inventory.items().filter((item) => FILL_PREFERENCE.includes(bareName(item.name))).reduce((sum, item) => sum + item.count, 0);
  }

  private feet(): Cell {
    const p = this.opts.bot.entity.position;
    return { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) };
  }

  private lookup(): CellLookup {
    const bot = this.opts.bot;
    return (x, y, z) => {
      const block = bot.blockAt(new Vec3(x, y, z));
      return block === null ? null : bareName(block.name);
    };
  }

  /** A hostile mob within reach of the shelter exit. */
  /** Health can come back here: hunger high enough to regenerate, or food carried to eat. */
  private canHeal(): boolean {
    const bot = this.opts.bot;
    if (Number.isFinite(bot.food) && bot.food >= REGEN_FOOD) return true;
    return (bot.inventory?.items?.() ?? []).some((item) => FOOD_ITEM_NAMES[bareName(item.name)] === true);
  }

  /** When this run started holding for sun-proof mobs (see `DAYLIGHT_PROOF_MAX_HOLD_MS`). */
  private daylightHoldSince: number | null = null;
  /** The hold's limit; a field so tests can shorten it. */
  private daylightHoldMs = DAYLIGHT_PROOF_MAX_HOLD_MS;

  /** True while sun-proof mobs outside should keep the shelter shut: they are near, and the hold has not run out. */
  private daylightHold(): boolean {
    if (!this.daylightProofNearby()) return false;
    const now = Date.now();
    this.daylightHoldSince ??= now;
    return now - this.daylightHoldSince < this.daylightHoldMs;
  }

  /** Short label explaining why the shelter is staying shut, or null when clear to leave. */
  private holdReason(healUntilHealth: number): string | null {
    const bot = this.opts.bot;
    if (bot.health < healUntilHealth) return "healing";
    if (isThundering(bot)) return "thunder";
    if (isShelterNight(bot.time.timeOfDay) || bot.time.timeOfDay < LEAVE_AFTER_TICK) return "night";
    if (this.daylightHold()) return "daylight_proof";
    if (this.hostileNearby() && bot.time.timeOfDay < LEAVE_ANYWAY_TICK) return "hostiles";
    return null;
  }

  /** A hostile the sun will not burn (see `DAYLIGHT_PROOF_MOBS`) near the pocket. */
  private daylightProofNearby(): boolean {
    const self = this.opts.bot.entity?.position;
    if (self === undefined || self === null) return false;
    return Object.values(this.opts.bot.entities).some((entity) => isMobEntity(entity) && DAYLIGHT_PROOF_MOBS.has(entity.name ?? "")
      && entity.position !== undefined && mobThreatensExit(self, entity.position, DAYLIGHT_PROOF_RADIUS));
  }

  private hostileNearby(): boolean {
    const self = this.opts.bot.entity?.position;
    if (self === undefined || self === null) return false;
    return Object.values(this.opts.bot.entities).some((entity) => isMobEntity(entity) && HOSTILE_MOB_NAMES.has(entity.name ?? "")
      && entity.position !== undefined && mobThreatensExit(self, entity.position, EXIT_THREAT_RADIUS));
  }

  private checkInterrupt(): void {
    if (this.stopRequested || this.signals === null) return;
    if (!this.signals.checkpoint({ interruptions: this.interruptions + 1 })) {
      this.stopRequested = true;
      this.interruptions += 1;
    }
  }

  private travelAbort = (): boolean => {
    this.checkInterrupt();
    return this.stopRequested;
  };

  private interrupted(data: NightShelterData): SkillResult<NightShelterData> {
    data.interruptions = this.interruptions;
    this.opts.logger.info("night shelter interrupted");
    return { ok: false, status: "interrupted", retryable: true, data, message: "interrupted" };
  }

  private fail(data: NightShelterData, errorCode: string, reason: string): SkillResult<NightShelterData> {
    this.opts.logger.warn({ errorCode, reason }, "night shelter failed");
    // Not retryable: a requeued shelter re-ran instantly (four times while the
    // bot lay dead) and was parked BLOCKED. The night watch retries after its
    // own cooldown, from wherever the bot is by then.
    return { ok: false, status: "failed", errorCode, message: reason, retryable: false, data };
  }
}

import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import type { Logger } from "pino";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import type { StorageRepository } from "../memory/storage.js";
import type { SkillsRepository } from "../memory/skills.js";
import { Vec3 } from "vec3";
import { armorUp } from "./armor.js";
import type { DeathEventsRepository } from "../memory/deaths.js";
import { deliverCarriedItems, withdrawFromHomeChest } from "../minecraft/containers.js";
import { bareName, countItem, findItem, itemsSummary } from "../minecraft/inventory.js";
import { smeltItems } from "../minecraft/smelting.js";
import { travelHomeAndWait, travelAndWait } from "../minecraft/movement.js";
import { findBlockNear, findBlocksNear } from "../minecraft/world.js";
import { cancelCollection, collectBlockOperation, equipItem, pvpAttack, pvpStop, shedJunk } from "../minecraft/primitives.js";
import { farmGrowing, tendFarm } from "./farm.js";
import { ANIMAL_MOB_NAMES, attackTargetAllowed, canonicalMobName, combatOutcomeObserved, HOSTILE_MOB_NAMES, isDroppedItemEntity, isHumanTarget, isLiveMob, isMobEntity } from "../policy/combat.js";
import { belowHealthRetreat, CRISIS_HUNGER, HEALTH_RETREAT_THRESHOLD } from "../policy/safety.js";
import { ChatThrottle, gameChatBudgetAllows, HUNT_MIN_HEALTH, recoverLowHealth, withTimeout, type SkillResult } from "./skill-library.js";
import { withTravel } from "./reasons.js";

/**
 * Phase 7: `gather_food` skill (spec 29 — background food stockpile; spec 11
 * hunt rules). Deterministically hunts passive animals (cow, pig, sheep,
 * chicken) and forages plant food (mature crops, berry bushes, mushrooms,
 * melons, and food dropped on the ground) until `quantity` food items are
 * carried, walks home, and deposits every food item into the home chest.
 * The hunt mirrors the bootstrap FOOD stage: auto-eat is enabled, searches
 * radiate from a base radius, nights cap the search near home (spec 9.2),
 * and the hunt breaks off when health runs low. Foraging is safe at any
 * health — crops cannot fight back — so an empty animal radius falls back
 * to it before the hunt health gate blocks the run. The LLM never steers
 * the mechanics; the background stockpile manager invokes this runner
 * directly.
 */

// --- deterministic policy constants ---

/** Wall-clock budget for one home trip. */
// Home returns may include an underground-to-surface transit leg before the
// final approach to a buried storage room.
const TRAVEL_TIMEOUT_MS = 300_000;
/** Passive mobs the hunt targets (spec 11: cow, pig, sheep, chicken). */
export const HUNT_MOB_NAMES: Record<string, true> = {
  cow: true,
  pig: true,
  sheep: true,
  chicken: true,
};

/** Inventory items counted as food; cooked variants cover smelting output. */
/** Food taken from the home chest when the bot carries none, best first. */
const LARDER_ORDER = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "bread", "baked_potato", "apple", "carrot", "melon_slice", "sweet_berries"];
const LARDER_MEAL = 6;

export const FOOD_ITEM_NAMES: Record<string, true> = {
  // Meat (raw + cooked).
  beef: true,
  porkchop: true,
  mutton: true,
  chicken: true,
  cooked_beef: true,
  cooked_porkchop: true,
  cooked_mutton: true,
  cooked_chicken: true,
  // Farmed crops and forage. Wheat itself is not edible: the farm bakes it
  // into bread, and counting it let a starving bot believe it had food.
  bread: true,
  carrot: true,
  potato: true,
  baked_potato: true,
  beetroot: true,
  sweet_berries: true,
  melon_slice: true,
  apple: true,
  brown_mushroom: true,
  red_mushroom: true,
  mushroom_stew: true,
};

/**
 * Farmed/forage blocks `gather_food` harvests. Crops with an `age`
 * property are only harvested when mature (their final age); melon and the
 * mushrooms are always ripe.
 */
export const FORAGE_BLOCK_NAMES: Record<string, true> = {
  wheat: true,
  carrots: true,
  potatoes: true,
  beetroots: true,
  sweet_berry_bush: true,
  melon: true,
  brown_mushroom: true,
  red_mushroom: true,
};

/** The maturity `age` block property of each farmed crop (final growth stage). */
const FORAGE_MATURE_AGE: Record<string, number> = {
  wheat: 7,
  carrots: 7,
  potatoes: 7,
  beetroots: 3,
  sweet_berry_bush: 3,
};

/** Raw food -> what the home furnace turns it into. */
export const COOKED_BY_RAW: Readonly<Record<string, string>> = {
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  mutton: "cooked_mutton",
  chicken: "cooked_chicken",
  potato: "baked_potato",
};

/** Most raw items cooked per run (~10 s each), so cooking cannot stall the queue. */
export const MAX_COOK_PER_RUN = 16;
/** Items one coal or charcoal cooks. */
const ITEMS_PER_FUEL = 8;
/** Scan radius for the home furnace. */
const FURNACE_SCAN_RADIUS = 12;

/**
 * Which carried raw food to cook, capped at `max` items. Raw meat restores
 * 2-3 hunger, cooked 6-8: eating the haul raw (138 of 169 porkchops picked up
 * on 2026-10-04 were eaten raw) kept food below its floor no matter how many
 * animals were hunted.
 */
export function cookPlan(items: readonly { name: string; count: number }[], max: number = MAX_COOK_PER_RUN): { raw: string; cooked: string; count: number }[] {
  const totals: Record<string, number> = {};
  for (const item of items) {
    const name = bareName(item.name);
    if (COOKED_BY_RAW[name] !== undefined) totals[name] = (totals[name] ?? 0) + item.count;
  }
  const plan: { raw: string; cooked: string; count: number }[] = [];
  let left = max;
  for (const [raw, count] of Object.entries(totals)) {
    const take = Math.min(count, left);
    if (take <= 0) break;
    plan.push({ raw, cooked: COOKED_BY_RAW[raw]!, count: take });
    left -= take;
  }
  return plan;
}

/** Coal/charcoal needed to cook `items` items. */
export function fuelForCooking(items: number): number {
  return Math.ceil(items / ITEMS_PER_FUEL);
}

/**
 * Owner-facing result of one hunt. A drop that auto-eat consumed the moment
 * it was picked up is food, not "no food dropped".
 */
export function huntOutcomeMessage(mob: string, gained: number, eaten: number): string | null {
  if (gained > 0) return null;
  if (eaten > 0) return `Hunted ${mob}; ate ${eaten} on the spot.`;
  return `Hunted ${mob}; no food dropped.`;
}

/**
 * Whether a failed trip home should fall through to a local hunt: only when
 * the bot is hungry enough to be in crisis and carries nothing edible.
 * Aborts and wrong-dimension results are not an unreachable home.
 */
export function huntBeforeHome(travelStatus: string, hunger: number, foodCarried: number): boolean {
  if (travelStatus === "aborted" || travelStatus === "wrong_dimension" || travelStatus === "not_ready") return false;
  return foodCarried === 0 && Number.isFinite(hunger) && hunger <= CRISIS_HUNGER;
}

/** Count food auto-eat finishes until `stop` is called. */
export function watchEaten(bot: Bot): { count: () => number; stop: () => void } {
  let eaten = 0;
  const emitter = bot.autoEat as unknown as { on?: (event: string, fn: (opts: { food?: { name?: string } }) => void) => void; off?: (event: string, fn: (opts: { food?: { name?: string } }) => void) => void } | undefined;
  const onFinish = (opts: { food?: { name?: string } }): void => {
    const name = opts?.food?.name;
    if (name === undefined || FOOD_ITEM_NAMES[bareName(name)] === true) eaten += 1;
  };
  emitter?.on?.("eatFinish", onFinish);
  return { count: () => eaten, stop: () => emitter?.off?.("eatFinish", onFinish) };
}

/** Candidate forage blocks returned per search radius. */
const FORAGE_CANDIDATES = 12;

/**
 * Widest forage block scan. `findBlocks` is synchronous: at the hunt's
 * 192-block ring it blocked the event loop ~5 s, no movement packets went
 * out, and the server kicked the bot "for floating too long" (11:58, 12:07
 * and 13:45 on 2026-10-04, each right after "Expanding search" to 192).
 * Crops beyond this are also too far for the pathfinder to plan to.
 */
export const FORAGE_SCAN_MAX_RADIUS = 64;

/** Block-scan radius for a hunt ring of `radius`. */
export function forageScanRadius(radius: number): number {
  return Math.min(radius, FORAGE_SCAN_MAX_RADIUS);
}

/** Drops swept up after a kill: meat plus leather, wool, feathers, and eggs,
 *  plus common hostile drops (bones, arrows, gunpowder, string, ...). */
export const LOOT_ITEM_NAMES: Record<string, true> = {
  ...FOOD_ITEM_NAMES,
  leather: true,
  feather: true,
  egg: true,
  rotten_flesh: true,
  bone: true,
  arrow: true,
  gunpowder: true,
  string: true,
  spider_eye: true,
  ender_pearl: true,
};

/** Radius around the kill site that dropped items are swept for. */
const LOOT_RADIUS = 24;
/**
 * How long the post-kill sweep waits for drops to appear. The server spawns
 * loot on death, but its spawn packet can land after the client already saw
 * the kill, so a single immediate scan misses the meat.
 */
const LOOT_SETTLE_MS = 1_500;
const LOOT_POLL_MS = 100;
/** Wall-clock budget for one kill: approach, fight, and drop sweep. */
const KILL_TIMEOUT_MS = 90_000;
/** Wall-clock budget for one drop-collection pass. */
const COLLECT_TIMEOUT_MS = 240_000;
/** Furthest radius the hunt expands to when the config omits `bootstrap.hunt_max_radius`. */
const DEFAULT_HUNT_MAX_RADIUS = 1024;
/** Food items the bot keeps carried when depositing a hunt. */
export const FOOD_CARRY_RESERVE = 16;
/** Failed kills of passive animals tolerated in one hunt run. */
const MAX_KILL_FAILURES = 3;
/** Remembered animal sightings (bounded) and how long one stays useful. */
const MAX_SIGHTINGS = 64;
const SIGHTING_TTL_MS = 30 * 60_000;
/** A sighting this close to where the bot recently died is not walked to. */
const DEATH_AVOID_RADIUS = 24;
const DEATH_AVOID_TTL_MS = 30 * 60_000;
/** Wheat plants growing that make bread the staple (one plot's worth). */
const FARM_FED_WHEAT = 24;
/** A sighting this far below home is in a cave or under a lake. */
const SIGHTING_MAX_DROP = 16;

export interface Sighting { x: number; y: number; z: number; at: number }

/**
 * True when bread from the growing farm is the staple and a hunt stays near
 * home: at least a plot's worth of wheat growing and a bot that is not hungry.
 */
export function isFarmFed(growingWheat: number, hunger: number): boolean {
  return growingWheat >= FARM_FED_WHEAT && hunger >= CRISIS_HUNGER;
}

/**
 * The most recent live sighting within `maxRadius` of home, skipping any near
 * a recent death. A chicken seen in a mob-filled pit (30,71,134) drew every
 * food-crisis run back into it: three deaths in eight minutes (2026-10-04).
 */
export function pickSighting(
  sightings: Iterable<Sighting>,
  home: { x: number; y?: number; z: number },
  maxRadius: number,
  deaths: readonly { x: number; y: number; z: number; at: number }[],
  now: number,
): Sighting | null {
  let best: Sighting | null = null;
  for (const seen of sightings) {
    if (seen.at < now - SIGHTING_TTL_MS) continue;
    if (Math.hypot(seen.x - home.x, seen.z - home.z) > maxRadius) continue;
    // Far below home is a cave or a lake floor: 23:16 a sighting at y=44
    // under the west lake (surface 62) led the bot into the drowned.
    if (home.y !== undefined && seen.y < home.y - SIGHTING_MAX_DROP) continue;
    if (deaths.some((death) => death.at >= now - DEATH_AVOID_TTL_MS && Math.hypot(seen.x - death.x, seen.y - death.y, seen.z - death.z) <= DEATH_AVOID_RADIUS)) continue;
    if (best === null || seen.at > best.at) best = seen;
  }
  return best;
}
/** Wall-clock budget for one outward patrol trip between hunt radii. */
const PATROL_TRIP_TIMEOUT_MS = 60_000;
/**
 * Sweep headings per retry: 8 compass directions radiate the full circle as
 * repeated hunts rotate, so the bot searches new ground instead of
 * re-scanning the same wedge every restore attempt.
 */
const SWEEP_HEADINGS = 8;

export interface GatherFoodOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  bus: EventBus;
  /** Home storage registration (spec 22): the chest hunts land in. */
  storage: StorageRepository;
  /** Skill success records (spec 20.2). */
  skills: SkillsRepository;
  logger: Logger;
  /** Recorded deaths: sightings near recent ones are skipped across restarts. */
  deaths?: Pick<DeathEventsRepository, "list">;
}

export interface GatherFoodData {
  /** Food items the run was asked to deliver. */
  quantity: number;
  /** Carried food when the run started. */
  carriedAtStart: number;
  /** Net food gained this run: carried at return minus carriedAtStart. */
  gathered: number;
  /** Amount deposited into the home chest. */
  delivered: number;
  kills: number;
  /** Times this task was cooperatively interrupted (Phase 8, persisted across resumes). */
  interruptions: number;
}

/** Progress persisted as the task's resume state (Phase 8). */
export interface GatherFoodResumeState {
  quantity: number;
  interruptions: number;
}

export interface GatherFoodRunOptions {
  /** Cooperative signals from the owning scheduler task; null for unbound runs. */
  signals?: TaskSignals;
  /** Resume state from a paused run of the same task. */
  resumeState?: GatherFoodResumeState;
  /**
   * Below-floor food crises (stockpile under the survival minimum) may expand
   * the night search past the near-home cap. The bot is starving either way;
   * the wider sweep is the only chance to find an animal before death, so
   * the ordinary night safety rule (spec 9.2) yields to survival.
   */
  expandAtNight?: boolean;
  /**
   * Hunt target filter: a specific mob name ("cow", "zombie"), the literal
   * "hostile" (any hostile mob), or undefined (any passive animal). The
   * combat policy refuses human targets at every layer (schema, validator,
   * and the kill-time guard).
   */
  targetMob?: string;
}

/** Total carried food items (raw or cooked meat). */
export function countFoodItems(bot: Bot): number {
  let total = 0;
  for (const item of bot.inventory.items()) {
    if (FOOD_ITEM_NAMES[bareName(item.name)] === true) total += item.count;
  }
  return total;
}

/**
 * True when the spot is in water. A sheep by the lake east of home drew a
 * hunt (and its drop sweep) into the water, where drowned killed the bot
 * (death 73, 21:58, 104,62,2).
 */
export function inWater(bot: Bot, position: { x: number; y: number; z: number }): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const at = bot.blockAt(new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)));
  return at !== null && /water|kelp|seagrass|bubble_column/.test(at.name);
}

/** Nearest matching mob within `maxDistance` of the bot, or null. Mobs in water are not chased. */
export function nearestMatchingMob(bot: Bot, maxDistance: number, matches: (name: string) => boolean, skip: (entity: Entity) => boolean = () => false): Entity | null {
  const self = bot.entity;
  if (self === null) return null;
  let best: Entity | null = null;
  let bestDistance = Infinity;
  for (const entity of Object.values(bot.entities)) {
    const name = canonicalMobName(entity);
    if (!isLiveMob(entity) || !matches(name) || inWater(bot, entity.position) || skip(entity)) continue;
    const distance = self.position.distanceTo(entity.position);
    if (distance <= maxDistance && distance < bestDistance) {
      best = entity;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The hunt-target predicate for `targetMob`: a specific mob name, the
 * literal "hostile" (any hostile mob), or the default passive animals
 * (spec 11: cow, pig, sheep, chicken).
 */
export function huntTargetPredicate(targetMob: string | null | undefined): (name: string) => boolean {
  if (targetMob === "hostile") return (name) => HOSTILE_MOB_NAMES.has(name);
  if (targetMob !== null && targetMob !== undefined && targetMob !== "") return (name) => name === targetMob;
  return (name) => HUNT_MOB_NAMES[name] === true;
}

/**
 * True when a block is harvestable food: a mature crop (final `age` stage),
 * a ripe sweet-berry bush, or an always-ripe melon/mushroom. Immature crops
 * stay in the ground — pulling them wastes the plant and yields no food.
 */
export function isForageFoodBlock(block: Block): boolean {
  const name = bareName(block.name);
  if (name === "melon" || name === "brown_mushroom" || name === "red_mushroom") return true;
  const matureAt = FORAGE_MATURE_AGE[name];
  if (matureAt === undefined) return false;
  const age = Number(block.getProperties()?.age);
  return Number.isFinite(age) && age >= matureAt;
}

/**
 * The next hunt radius: doubling, but always landing on `maxRadius` itself
 * before stopping. Doubling straight to `maxRadius + 1` skipped the final
 * ring (48 -> 96 -> done with a 128 cap), where the only herd near home was.
 */
export function nextHuntRadius(radius: number, maxRadius: number): number {
  if (radius >= maxRadius) return maxRadius + 1;
  return Math.min(radius * 2, maxRadius);
}

/**
 * Compass heading in degrees for sweep step `step`. Wraps modulo
 * `SWEEP_HEADINGS` (and handles negatives) so any counter fans out around
 * home: 0 = along +z, 45 = +x/+z, ... 315 = -x/+z.
 */
export function patrolHeadingDeg(step: number): number {
  return ((step % SWEEP_HEADINGS) + SWEEP_HEADINGS) % SWEEP_HEADINGS * 45;
}

/**
 * Ring-edge waypoint `distance` blocks from home along `headingDeg`, rounded
 * to whole blocks (the pathfinder's GoalNear tolerance absorbs sub-block
 * offsets). Horizontal only: travel keeps the bot's standing altitude.
 */
export function patrolWaypoint(
  homeX: number,
  homeZ: number,
  distance: number,
  headingDeg: number,
): { x: number; z: number } {
  const rad = (headingDeg * Math.PI) / 180;
  return {
    x: Math.round(homeX + distance * Math.sin(rad)),
    z: Math.round(homeZ + distance * Math.cos(rad)),
  };
}

/** True when a dropped-item entity carries loot worth sweeping up. */
function isLootDropItem(drop: Entity): boolean {
  const item = drop.getDroppedItem();
  if (item === null) return false;
  const name = bareName(item.name);
  // Sheep drop colored wool ("white_wool", "brown_wool", ...).
  return LOOT_ITEM_NAMES[name] === true || name.endsWith("_wool");
}

/** Dropped-item entities within `radius` of the bot that carry loot. */
/**
 * Re-run `scan` every `intervalMs` until it finds something or `settleMs`
 * elapses; returns the last scan. Lets a post-kill sweep catch drops whose
 * spawn packets arrive a few ticks after the death.
 */
export async function waitForDrops<T>(
  scan: () => T[],
  settleMs: number,
  intervalMs: number,
  signal?: AbortSignal,
  ready: (found: T[]) => boolean = (found) => found.length > 0,
): Promise<T[]> {
  const deadline = Date.now() + settleMs;
  let found = scan();
  while (!ready(found) && Date.now() < deadline && signal?.aborted !== true) {
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
    found = scan();
  }
  return found;
}

function isFoodDrop(drop: Entity): boolean {
  const item = drop.getDroppedItem();
  return item !== null && FOOD_ITEM_NAMES[bareName(item.name)] === true;
}

function lootDropsNear(bot: Bot, radius: number): Entity[] {
  const self = bot.entity;
  if (self === null) return [];
  const drops: Entity[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!isDroppedItemEntity(entity)) continue;
    // A drop floating in a lake is not worth a swim among drowned.
    if (self.position.distanceTo(entity.position) <= radius && isLootDropItem(entity) && !inWater(bot, entity.position)) {
      drops.push(entity);
    }
  }
  drops.sort(
    (a, b) => self.position.distanceTo(a.position) - self.position.distanceTo(b.position),
  );
  return drops;
}

/** Dropped food items within `radius` of the bot (forage: apples, berries, bread, meat, ...). */
function foodDropsNear(bot: Bot, radius: number): Entity[] {
  const self = bot.entity;
  if (self === null) return [];
  const drops: Entity[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!isDroppedItemEntity(entity)) continue;
    const item = entity.getDroppedItem();
    if (item === null) continue;
    if (FOOD_ITEM_NAMES[bareName(item.name)] !== true) continue;
    if (self.position.distanceTo(entity.position) <= radius) {
      drops.push(entity);
    }
  }
  drops.sort(
    (a, b) => self.position.distanceTo(a.position) - self.position.distanceTo(b.position),
  );
  return drops;
}

/**
 * Deterministic `gather_food` skill. One run at a time; the stockpile manager
 * serializes maintenance, so a second run returns ALREADY_RUNNING.
 */
/** An animal no route reaches is passed over this long. */
const UNREACHABLE_MOB_MS = 10 * 60_000;

export class GatherFoodRunner {
  private running = false;
  /**
   * Animals the bot could not approach, by entity id, until when. The same
   * sheep across the crater beside home was the nearest every run: 72 food
   * runs failed "could not approach the sheep" by 2026-12-20.
   */
  private readonly unreachableMobs = new Map<number, number>();

  /** Cooperative signals for the current run; null when unbound. */
  private signals: TaskSignals | null = null;
  /** True once a pause/cancel was observed; the hunt stops at the next boundary. */
  private stopRequested = false;
  /** Accumulated interrupts across pause/resume cycles of this task. */
  private interruptions = 0;
  private currentQuantity = 0;

  /** Identical game-chat lines repeat at most once per window (spam-kick guard). */
  private readonly chatThrottle: ChatThrottle;

  /** Set per run: true when a below-floor crisis may search past the night cap. */
  private expandAtNight = false;
  /** Set per run: true once the farm pass ran (it owns the wheat; forage skips it). */
  private farmTended = false;
  /** Set per run: hunt target filter (specific mob, "hostile", or null for passives). */
  private targetMob: string | null = null;

  /**
   * Where huntable animals were last seen, by entity id. The client only
   * tracks mobs near the bot, so a herd passed on an errand is invisible
   * from home; remembering it beats sweeping blind compass headings.
   */
  private readonly sightings = new Map<number, Sighting>();
  /** Where the bot died lately; sightings near them are not revisited. */
  private readonly deaths: { x: number; y: number; z: number; at: number }[] = [];

  constructor(private readonly opts: GatherFoodOptions) {
    const throttleSeconds = opts.config.background?.announce_throttle_seconds ?? 30;
    this.chatThrottle = new ChatThrottle(throttleSeconds * 1000);
    const remember = (entity: Entity): void => {
      // Mineflayer invalidates an entity before emitting entityGone, so
      // liveness here is only "not killed", not isValid.
      if (!isMobEntity(entity) || HUNT_MOB_NAMES[canonicalMobName(entity)] !== true) return;
      if (typeof entity.health === "number" && entity.health <= 0) return;
      // An animal in a lake is not worth swimming to among drowned.
      if (inWater(opts.bot, entity.position)) return;
      this.sightings.set(entity.id, { x: entity.position.x, y: entity.position.y, z: entity.position.z, at: Date.now() });
      if (this.sightings.size > MAX_SIGHTINGS) this.sightings.delete(this.sightings.keys().next().value!);
    };
    // Spawn = came into view; gone = left view (its last position is where
    // the herd is now) or died (a killed animal is pruned on use).
    opts.bot.on?.("entitySpawn", remember);
    opts.bot.on?.("entityGone", remember);
    opts.bot.on?.("death", () => {
      const at = opts.bot.entity?.position;
      if (at === undefined || at === null) return;
      this.deaths.push({ x: at.x, y: at.y, z: at.z, at: Date.now() });
      if (this.deaths.length > 8) this.deaths.shift();
    });
  }

  /**
   * Take the most recent usable sighting within `maxRadius` of home. Taking
   * consumes it: one that led nowhere (or into a fight) was offered again on
   * every run.
   */
  private takeSighting(home: { x: number; y: number; z: number }, maxRadius: number): Sighting | null {
    const now = Date.now();
    for (const [id, seen] of this.sightings) if (seen.at < now - SIGHTING_TTL_MS) this.sightings.delete(id);
    const best = pickSighting(this.sightings.values(), home, maxRadius, this.recentDeaths(), now);
    if (best === null) return null;
    for (const [id, seen] of this.sightings) if (seen === best) this.sightings.delete(id);
    return best;
  }

  /**
   * Where the bot died lately: the death log (it survives restarts; the
   * in-memory list was empty after every deploy) plus any death this
   * process saw that is not written yet.
   */
  private recentDeaths(): { x: number; y: number; z: number; at: number }[] {
    const worldId = this.opts.state.worldId;
    const logged = worldId === null || this.opts.deaths === undefined
      ? []
      : this.opts.deaths.list(worldId, 16).map((death) => ({ x: death.x, y: death.y, z: death.z, at: Date.parse(death.createdAt) }));
    return [...logged, ...this.deaths];
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Chest withdrawal; a field so tests can stand in for the home chest. */
  private withdraw: typeof withdrawFromHomeChest = withdrawFromHomeChest;

  /** Withdraw up to `LARDER_MEAL` food items from the home chest, best food first; returns the count taken. */
  private async takeFromLarder(): Promise<number> {
    let taken = 0;
    for (const name of LARDER_ORDER) {
      if (taken >= LARDER_MEAL || this.stopped()) break;
      try {
        const { withdrawn } = await this.withdraw(this.opts.bot, this.opts.state, this.opts.storage, name, LARDER_MEAL - taken, this.opts.logger, this.signals?.signal);
        taken += withdrawn;
      } catch (err) {
        if (this.signals?.signal.aborted === true) break;
        this.opts.logger.warn({ item: name, err: String(err) }, "gather_food: could not take food from the larder");
      }
    }
    if (taken > 0) this.opts.logger.info({ taken }, "gather_food: took a meal from the home chest");
    return taken;
  }

  /** Hunt, return home, and deliver `quantity` food items to the home chest. */
  async run(quantity: number, options: GatherFoodRunOptions = {}): Promise<SkillResult<GatherFoodData>> {
    if (this.running) {
      return {
        ok: false,
        status: "blocked",
        errorCode: "ALREADY_RUNNING",
        message: "already hunting for food",
      };
    }
    this.running = true;
    this.signals = options.signals ?? null;
    this.expandAtNight = options.expandAtNight === true;
    this.targetMob = options.targetMob ?? null;
    this.interruptions = options.resumeState?.interruptions ?? 0;
    this.currentQuantity = quantity;
    this.stopRequested = false;
    try {
      return await this.execute(quantity);
    } finally {
      this.running = false;
      this.signals = null;
      this.expandAtNight = false;
      this.targetMob = null;
    }
  }

  /**
   * Cook carried raw food in the home furnace before it is stored or eaten,
   * fetching coal/charcoal from the home chest when none is carried. Best
   * effort: no furnace or no fuel leaves the food raw.
   */
  private async cookCarried(): Promise<number> {
    const bot = this.opts.bot;
    const plan = cookPlan(bot.inventory.items());
    if (plan.length === 0) return 0;
    const furnace = findBlockNear(bot, "furnace", FURNACE_SCAN_RADIUS);
    if (furnace === null) {
      this.opts.logger.info("gather_food: no furnace at home; keeping food raw");
      return 0;
    }
    const total = plan.reduce((sum, step) => sum + step.count, 0);
    try {
      const fuel = (): number => countItem(bot, "charcoal") + countItem(bot, "coal");
      const needed = fuelForCooking(total);
      for (const name of ["charcoal", "coal"]) {
        if (fuel() >= needed) break;
        await withdrawFromHomeChest(bot, this.opts.state, this.opts.storage, name, needed - fuel(), this.opts.logger, this.signals?.signal);
      }
      if (fuel() === 0) {
        this.opts.logger.info({ raw: total }, "gather_food: no fuel to cook; keeping food raw");
        return 0;
      }
      let cooked = 0;
      for (const step of plan) {
        // Auto-eat may have eaten some of it on the way home.
        const times = Math.min(step.count, countItem(bot, step.raw), fuel() * ITEMS_PER_FUEL);
        if (times <= 0) continue;
        const result = await smeltItems(bot, furnace, {
          inputName: step.raw,
          fuelName: ["charcoal", "coal"],
          outputName: step.cooked,
          times,
          signal: this.signals?.signal,
        });
        if (!result.ok) {
          this.opts.logger.warn({ item: step.raw, reason: result.reason }, "gather_food: cooking stopped");
          break;
        }
        cooked += result.smelted;
      }
      this.opts.logger.info({ cooked }, "gather_food cooked food");
      if (cooked > 0) this.announce(`Cooked ${cooked} food.`);
      return cooked;
    } catch (err) {
      if (this.signals?.signal.aborted === true) throw err;
      this.opts.logger.warn({ err: String(err) }, "gather_food: cooking failed");
      return 0;
    }
  }

  /** Turn hunt leather into armor at the home table (best effort). */
  private async armorUp(): Promise<void> {
    try {
      await armorUp(this.opts.bot, this.opts.logger, this.signals?.signal);
    } catch (err) {
      if (this.signals?.signal.aborted === true) throw err;
      this.opts.logger.warn({ err: String(err) }, "gather_food: armor failed");
    }
  }

  /** Drop junk when nearly full, so drops and harvests have room. */
  private async makeRoom(): Promise<void> {
    try {
      const dropped = await shedJunk(this.opts.bot, [], this.signals?.signal);
      if (dropped > 0) this.opts.logger.info({ dropped }, "gather_food: dropped junk to make inventory room");
    } catch (err) {
      if (this.signals?.signal.aborted === true) throw err;
      this.opts.logger.warn({ err: String(err) }, "gather_food: dropping junk failed");
    }
  }

  private async execute(quantity: number): Promise<SkillResult<GatherFoodData>> {
    const bot = this.opts.bot;
    const startedAt = Date.now();
    const baseline = itemsSummary(bot);
    const data: GatherFoodData = {
      quantity,
      carriedAtStart: countFoodItems(bot),
      gathered: 0,
      delivered: 0,
      kills: 0,
      interruptions: this.interruptions,
    };

    if (bot.entity === null) {
      return this.fail(data, "NOT_READY", "bot is not spawned");
    }
    // Eat as soon as anything edible exists (plugin call is idempotent).
    bot.autoEat.enableAuto();
    await this.makeRoom();

    const home = this.opts.state.home;
    if (home === null) {
      return this.fail(data, "STORAGE_NOT_FOUND", "no home coordinate configured");
    }
    const travel = await travelHomeAndWait(bot, home, {
      dimension: home.dimension,
      timeoutMs: TRAVEL_TIMEOUT_MS,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopped()) return this.interrupted(data);
    let homeReached = true;
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      // The larder at home is the first stop, but a starving bot with nothing
      // to eat cannot let an unreachable home end the run: 2026-11-08 it
      // sat at hunger 0 for a week, failing here every ten minutes, while
      // animals grazed nearby. Hunt where it stands instead.
      if (!huntBeforeHome(travel.status, bot.food, countFoodItems(bot))) {
        return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not return home: ${travel.status}`), travel);
      }
      homeReached = false;
      this.opts.logger.warn({ status: travel.status, hunger: bot.food, health: bot.health }, "gather_food: home unreachable and starving; hunting nearby");
    }

    // The larder first: carrying nothing, take a meal from the home chest so
    // the bot eats now. At hunger 5 and 3 health, with cooked pork and mutton
    // in the chest beside it, the bot tended an empty farm and walked out to
    // hunt past a pillager, again and again (2026-12-13 19:20).
    if (homeReached && countFoodItems(bot) === 0) await this.takeFromLarder();
    if (this.stopped()) return this.interrupted(data);

    // The farm first: ripe wheat and bread at home beat a long hunt, and
    // the animals near home do not come back once eaten.
    let farmFed = false;
    let growing = 0;
    this.farmTended = false;
    if (this.targetMob === null && homeReached) {
      this.farmTended = true;
      try {
        const farm = await tendFarm({ bot, home, logger: this.opts.logger, signal: this.signals?.signal, shouldAbort: this.travelAbort });
        this.opts.logger.info(farm, "gather_food tended farm");
        if (farm.harvested > 0 || farm.bread > 0 || farm.planted > 0) {
          this.announce(`Farm: harvested ${farm.harvested} wheat, baked ${farm.bread} bread, planted ${farm.planted}.`);
        }
      } catch (err) {
        if (this.signals?.signal.aborted === true) throw err;
        this.opts.logger.warn({ err: String(err) }, "gather_food: farm tending failed");
      }
      if (this.stopped()) return this.interrupted(data);
      // Bread is the staple once the farm is growing: no long hunts while the
      // bot is not hungry. Deaths 74 and 75 (23:55, 23:57) were hunts 100
      // blocks out; hunts went 250 blocks out earlier in the day.
      growing = farmGrowing(bot, home);
      farmFed = isFarmFed(growing, bot.food);
      if (farmFed) this.opts.logger.info({ growing, hunger: bot.food }, "gather_food: the farm is growing; hunting near home only");
    }
    // Armor on before the hunt leaves home: death 74 (23:55) was a zombie
    // fight 100 blocks out with 9 leather in the pack.
    await this.armorUp();
    if (this.stopped()) return this.interrupted(data);

    const config = this.opts.config.bootstrap;
    const baseRadius = config?.search_radius ?? 48;
    const huntMaxRadius = config?.hunt_max_radius ?? DEFAULT_HUNT_MAX_RADIUS;
    const atNight = !bot.time.isDay;
    // Nights normally cap the search near home (spec 9.2). A below-floor
    // food crisis lifts that cap: the bot is starving, so the wider sweep is
    // the difference between recovery and another death.
    const maxRadius = farmFed || (atNight && !this.expandAtNight) ? baseRadius : huntMaxRadius;

    // The hunt meter: passive/hostile-any hunts count carried food (kills
    // deliver raw meat); a specific hostile target counts kills (its drops —
    // bones, rotten flesh, ... — stay in the inventory as the "food").
    const countsFood = this.targetMob === null || ANIMAL_MOB_NAMES.has(this.targetMob);
    const meter = (): number => countsFood ? countFoodItems(bot) : data.kills;

    let have = meter();
    // Nothing huntable in view: walk to the last place animals were seen
    // before falling back to blind compass sweeps.
    if (countsFood && nearestMatchingMob(bot, baseRadius, huntTargetPredicate(this.targetMob)) === null) {
      const seen = this.takeSighting(home, maxRadius);
      if (seen !== null) {
        const walked = await travelAndWait(bot, seen, { range: 8, timeoutMs: this.patrolTimeoutMs(Math.hypot(seen.x - home.x, seen.z - home.z)), shouldAbort: this.travelAbort, signal: this.signals?.signal });
        if (this.stopped()) return this.interrupted(data);
        this.opts.logger.info({ to: [Math.round(seen.x), Math.round(seen.z)], status: walked.status }, "gather_food heading to last animal sighting");
      }
    }
    // Widen the ring only when it is empty; a kill stays at the same radius
    // (advancing on every kill capped a run at ~3 kills with a 128 cap).
    let radius = baseRadius;
    let killFailures = 0;
    let engagements = 0;
    const maxEngagements = quantity * 2 + MAX_KILL_FAILURES + 4;
    while (radius <= maxRadius && have < quantity && engagements < maxEngagements) {
      this.checkInterrupt();
      if (this.stopped()) return this.interrupted(data);
      const matches = huntTargetPredicate(this.targetMob);
      const now = Date.now();
      const mob = nearestMatchingMob(bot, radius, matches, (entity) => (this.unreachableMobs.get(entity.id) ?? 0) > now);
      if (mob === null) {
        // Farmed crops and food drops cannot fight back, so foraging is safe
        // even at the health that blocks hunting — and it is the only
        // survival path an animal-less radius leaves. Try it before the hunt
        // health gate can fail the run.
        const foraged = await this.forageNear(radius);
        if (this.stopped()) return this.interrupted(data);
        if (foraged.food > 0) {
          have = meter();
          this.announce(`Foraged ${foraged.food} food.`);
          // Starving: take the food home now instead of roaming farther.
          // Healthy: keep expanding the search toward the target.
          if (bot.health <= HUNT_MIN_HEALTH) break;
          radius = nextHuntRadius(radius, maxRadius);
          continue;
        }
        // Only when this radius offers nothing to hunt *or* forage does low
        // health block: a passive animal cannot fight back, so killing it at
        // low health is strictly better than standing still — auto-eat turns
        // the meat into regen. Without a mob there is nothing to recover
        // from, and a re-run cannot succeed until the state changes.
        // REGEN_TIMEOUT is transient and stays retryable (paced by the
        // restore cooldown).
        if (bot.health <= HUNT_MIN_HEALTH) {
          const recovered = await recoverLowHealth(bot);
          // Starving with nothing to regenerate from: waiting only ends in
          // starvation, so in daylight keep looking for animals anyway. At
          // night the roaming risk outweighs it and the bot stays put.
          const starvingInDaylight = !recovered.ok && recovered.code === "LOW_HEALTH" && !atNight;
          if (!recovered.ok && !starvingInDaylight) {
            return this.fail(data, recovered.code, recovered.reason, {
              retryable: recovered.code !== "LOW_HEALTH",
            });
          }
          if (starvingInDaylight) this.opts.logger.warn({ health: bot.health, hunger: bot.food }, "gather_food: starving and cannot regenerate; searching anyway in daylight");
        }
        // The radius scan only sees entities the client tracks around the
        // bot's current spot, so an empty radius reads like the world has no
        // animals when they may simply live out of sight. Before declaring
        // this radius empty, walk to its ring edge on this attempt's sweep
        // heading: the doubled next radius then scans new ground, and the
        // sweeping heading rotates across retries so repeated hunts fan out
        // around home in all directions. Travel failure just continues from
        // wherever the trip ended — the next scan is no worse off. The final
        // radius never patrols (nothing left to widen) and nights without a
        // crisis cap the sweep near home via `maxRadius`, per spec 9.2.
        if (radius < maxRadius) {
          const self = bot.entity;
          if (self !== null) {
            const waypoint = patrolWaypoint(home.x, home.z, radius, patrolHeadingDeg(this.sweepStep()));
            const walked = await travelAndWait(
              bot,
              { x: waypoint.x, y: Math.floor(self.position.y), z: waypoint.z },
              { timeoutMs: this.patrolTimeoutMs(radius), shouldAbort: this.travelAbort, signal: this.signals?.signal },
            );
            if (this.stopped()) return this.interrupted(data);
            this.opts.logger.info(
              { to: [waypoint.x, waypoint.z], status: walked.status },
              "gather_food patrolled",
            );
          }
        }
        this.announce(
          atNight && !this.expandAtNight
            ? "No animals or forage close to home; night hunting stays nearby."
            : radius >= maxRadius
              ? `No animals or forage within ${radius} blocks.`
              : `No animals or forage within ${radius} blocks. Expanding search.`,
        );
        radius = nextHuntRadius(radius, maxRadius);
        continue;
      }

      const before = countFoodItems(bot);
      // Spec 34 health policy: a hostile target fights back, so engaging one
      // at/below the retreat threshold is dangerous work that must retreat.
      // Passive animals stay legal at low health — they cannot fight back and
      // auto-eat turns the meat into regen.
      if (HOSTILE_MOB_NAMES.has(mob.name ?? "") && belowHealthRetreat(bot.health, HEALTH_RETREAT_THRESHOLD)) {
        return this.fail(data, "DANGER_TOO_HIGH", `health ${bot.health} is at/below the retreat threshold ${HEALTH_RETREAT_THRESHOLD}; not engaging a hostile ${mob.name ?? "mob"}`);
      }
      engagements += 1;
      const eaten = watchEaten(bot);
      let kill: Awaited<ReturnType<GatherFoodRunner["killMob"]>>;
      try {
        kill = await this.killMob(mob);
      } finally {
        eaten.stop();
      }
      if (this.stopped()) return this.interrupted(data);
      if (!kill.ok) {
        // A cow that bolts mid-fight is not a danger; try again (it or the
        // next animal) a few times. A hostile that got away still ends the run.
        killFailures += 1;
        if (/could not approach/.test(kill.reason)) this.unreachableMobs.set(mob.id, Date.now() + UNREACHABLE_MOB_MS);
        if (HOSTILE_MOB_NAMES.has(mob.name ?? "") || killFailures >= MAX_KILL_FAILURES) return this.fail(data, "DANGER_TOO_HIGH", kill.reason);
        this.opts.logger.info({ mob: mob.name, reason: kill.reason, killFailures }, "gather_food kill failed; retrying");
        continue;
      }
      data.kills += 1;
      have = meter();
      if (countsFood) {
        const gained = have - before;
        this.opts.logger.info({ mob: kill.name, gained, eaten: eaten.count(), food: bot.food }, "gather_food hunt result");
        const message = huntOutcomeMessage(kill.name, gained, eaten.count());
        if (message !== null) this.announce(message);
      }
    }

    have = meter();
    data.gathered = Math.max(0, have - data.carriedAtStart);
    if (this.stopped()) return this.interrupted(data);
    if (have < quantity) {
      if (have > 0 && countsFood) {
        // Partial kills still deliver what was gathered (spec 23), minus the
        // reserve the bot eats from.
        await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS, shouldAbort: this.travelAbort, signal: this.signals?.signal });
        if (this.stopped()) return this.interrupted(data);
        await this.cookCarried();
        await this.armorUp();
        if (this.stopped()) return this.interrupted(data);
        const partial = await deliverCarriedItems(bot, this.opts.state, this.opts.storage, Object.keys(FOOD_ITEM_NAMES), this.opts.logger, this.signals?.signal, { keep: FOOD_CARRY_RESERVE });
        data.delivered = partial.delivered;
      }
      // Farm-fed food is progress: the next restore harvests what has grown.
      if (farmFed && have > data.carriedAtStart) {
        // Store it: carried bread piled up four stacks deep (17:15).
        if (have > FOOD_CARRY_RESERVE) {
          await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS, shouldAbort: this.travelAbort, signal: this.signals?.signal });
          if (this.stopped()) return this.interrupted(data);
          const stored = await deliverCarriedItems(bot, this.opts.state, this.opts.storage, Object.keys(FOOD_ITEM_NAMES), this.opts.logger, this.signals?.signal, { keep: FOOD_CARRY_RESERVE });
          data.delivered = stored.delivered;
        }
        this.announce(`${have} food on hand and ${growing} wheat growing; no long hunt.`);
        return { ok: true, status: "completed", data, message: `farm-fed: ${have} food carried, ${growing} wheat growing` };
      }
      return this.fail(data, "RESOURCE_NOT_FOUND", `only ${have}/${quantity} ${countsFood ? "food" : "kills"} nearby`);
    }

    let complete: boolean;
    if (countsFood) {
      // Walk home before opening the chest, and keep a meal reserve on hand:
      // the bot eats from its inventory, not from the chest.
      await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS, shouldAbort: this.travelAbort, signal: this.signals?.signal });
      if (this.stopped()) return this.interrupted(data);
      await this.cookCarried();
      await this.armorUp();
      if (this.stopped()) return this.interrupted(data);
      const delivered = await deliverCarriedItems(bot, this.opts.state, this.opts.storage, Object.keys(FOOD_ITEM_NAMES), this.opts.logger, this.signals?.signal, { keep: FOOD_CARRY_RESERVE });
      data.delivered = delivered.delivered;
      // The food exists either way; a full or unreachable chest is a note.
      complete = true;
      this.announce(delivered.delivered > 0 ? `Done. ${delivered.delivered} food in the chest, the rest on me.` : `Done. ${have} food on me.`);
      this.recordSuccess(quantity, startedAt, baseline, data);
    } else {
      complete = true;
      this.announce(`Done. ${data.kills} ${this.targetMob ?? "targets"} cleared.`);
      this.recordSuccess(quantity, startedAt, baseline, data);
    }
    return {
      ok: complete,
      status: complete ? "completed" : "partial",
      data,
      errorCode: complete ? undefined : "STORAGE_NOT_FOUND",
      message: complete ? undefined : "hunted the food but could not deposit it",
      retryable: !complete,
    };
  }

  // --- Phase 8 cooperative interrupt plumbing ---

  /**
   * True once the task was paused or cancelled. Polls the signals: a travel
   * the pause cut short returns "aborted" before its own poll sees the
   * pause, and that read as a failure (20:11 "Stuck: could not reach home
   * to craft a pickaxe: aborted", then the fuel restore ran on).
   */
  private stopped(): boolean {
    this.checkInterrupt();
    return this.stopRequested;
  }

  /** Poll the task signals once and remember the result. */
  private checkInterrupt(): void {
    if (this.stopRequested || this.signals === null) return;
    const payload: GatherFoodResumeState = {
      quantity: this.currentQuantity,
      interruptions: this.interruptions + 1,
    };
    if (!this.signals.checkpoint(payload)) {
      this.stopRequested = true;
      this.interruptions += 1;
    }
  }

  /** Abort probe for travel waits: polls the signals while the bot walks. */
  private travelAbort = (): boolean => {
    this.checkInterrupt();
    return this.stopRequested;
  };

  /**
   * Sweep step for this hunt attempt. Rotates with the wall clock (roughly
   * one step per restore-retry window), so consecutive failed hunts fan out
   * around home in different rings instead of repeating the same heading.
   */
  private sweepStep(): number {
    return Math.floor(Date.now() / 60_000);
  }

  /** Terminal result for a paused/cancelled run. Partials stay carried. */
  private interrupted(data: GatherFoodData): SkillResult<GatherFoodData> {
    data.interruptions = this.interruptions;
    this.opts.logger.info({ kills: data.kills }, "gather_food interrupted");
    return { ok: false, status: "interrupted", retryable: true, data, message: "interrupted" };
  }

  /**
   * Walk to a mob, fight it to death with the best melee weapon (stone
   * sword, else wooden, else bare hands), then sweep up the drops.
   */
  private async killMob(mob: Entity): Promise<{ ok: true; name: string } | { ok: false; reason: string }> {
    const bot = this.opts.bot;
    const self = bot.entity;
    if (self === null) return { ok: false, reason: "bot is not spawned" };

    // Spec 25 / 34: never attack a human player. The schema and validators
    // already reject human targets; this is the kill-time belt-and-braces guard.
    if (!attackTargetAllowed(mob.type, this.opts.config).allowed || isHumanTarget(mob.type)) {
      return { ok: false, reason: "combat policy forbids attacking human players" };
    }

    const approach = await travelAndWait(bot, mob.position, {
      timeoutMs: KILL_TIMEOUT_MS,
      range: 3,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return { ok: false, reason: "interrupted" };
    if (approach.status !== "arrived" && approach.status !== "already_there") {
      return { ok: false, reason: `could not approach the ${mob.name ?? "animal"}` };
    }

    const weapon = findItem(bot, "stone_sword") ?? findItem(bot, "wooden_sword");
    if (weapon !== null) {
      try {
        await equipItem(bot, weapon, this.signals?.signal);
      } catch {
        // Passive mobs die to a fist; the sword is a speed bonus, not a requirement.
      }
    }

    // A hit animal bolts; one that runs into a lake is let go rather than
    // followed in among the drowned (death 73).
    let wet = false;
    const watch = setInterval(() => {
      const at = bot.entity?.position;
      if (wet || at === undefined || at === null || !inWater(bot, at)) return;
      wet = true;
      void pvpStop(bot, this.signals?.signal).catch(() => undefined);
    }, 250);
    try {
      await withTimeout(KILL_TIMEOUT_MS, pvpAttack(bot, mob, this.signals?.signal), async () => {
        await pvpStop(bot, this.signals?.signal);
      }, this.signals?.signal);
    } catch (err) {
      await pvpStop(bot, this.signals?.signal);
      if (wet) return { ok: false, reason: `the ${mob.name ?? "animal"} led into water` };
      return { ok: false, reason: `could not kill the ${mob.name ?? "animal"}: ${String(err)}` };
    } finally {
      clearInterval(watch);
      await pvpStop(bot, this.signals?.signal);
    }
    if (wet) return { ok: false, reason: `the ${mob.name ?? "animal"} led into water` };
    if (!combatOutcomeObserved(bot, mob)) {
      return { ok: false, reason: `attack settled without an observed defeat of the ${mob.name ?? "animal"}` };
    }

    const loot = await this.collectLoot(ANIMAL_MOB_NAMES.has(canonicalMobName(mob)));
    if (!loot.ok) return { ok: false, reason: loot.reason };
    return { ok: true, name: mob.name ?? "animal" };
  }

  /**
   * Pick up every loot drop within `LOOT_RADIUS` of the bot. After an animal
   * kill the wait holds out for a food drop: a feather (or the last kill's
   * leftovers) used to end it before the meat spawned, and a chicken kill
   * gained no food (2026-10-04 16:58:35). One rescan after the pickup takes
   * whatever landed meanwhile.
   */
  private async collectLoot(animal: boolean): Promise<{ ok: true; items: number } | { ok: false; reason: string }> {
    const bot = this.opts.bot;
    const ready = animal ? (found: Entity[]) => found.some(isFoodDrop) : undefined;
    let items = 0;
    for (let pass = 0; pass < 2; pass++) {
      const drops = pass === 0
        ? await waitForDrops(() => lootDropsNear(bot, LOOT_RADIUS), LOOT_SETTLE_MS, LOOT_POLL_MS, this.signals?.signal, ready)
        : lootDropsNear(bot, LOOT_RADIUS);
      if (drops.length === 0) break;
      try {
        await withTimeout(COLLECT_TIMEOUT_MS, collectBlockOperation(bot, drops, { ignoreNoPath: true }, this.signals?.signal), async () => {
          await cancelCollection(bot);
        }, this.signals?.signal);
      } catch (err) {
        if (items > 0) break;
        return { ok: false, reason: `could not collect drops: ${String(err)}` };
      }
      items += drops.length;
    }
    return { ok: true, items };
  }

  /**
   * Forage `radius` blocks around the bot: harvest mature crops/berry
   * bushes/mushrooms/melons and pick up dropped food items (apples,
   * berries, bread, meat from other kills). Runs on a best-effort basis —
   * a failed collection pass is logged, not fatal — and counts the net food
   * gained (auto-eat may consume some of it on the spot).
   */
  private async forageNear(radius: number): Promise<{ blocks: number; drops: number; food: number }> {
    const bot = this.opts.bot;
    const before = countFoodItems(bot);

    const positions = findBlocksNear(bot, isForageFoodBlock, forageScanRadius(radius), FORAGE_CANDIDATES);
    const targets = positions
      .map((v) => bot.blockAt(v))
      .filter((b): b is Block => b !== null)
      // Wheat by home is the farm's, harvested by the farm pass: foraging it
      // with the collectblock planner stalled 4 minutes on five ripe cells
      // and timed out (00:26:46).
      .filter((b) => !(this.farmTended && bareName(b.name) === "wheat"));
    let blocks = 0;
    if (targets.length > 0) {
      this.opts.logger.info({ blocks: targets.map((b) => b.name), radius }, "gather_food foraging");
      try {
        await withTimeout(COLLECT_TIMEOUT_MS, collectBlockOperation(bot, targets, { ignoreNoPath: true }, this.signals?.signal), async () => {
          await cancelCollection(bot);
        }, this.signals?.signal);
        blocks = targets.length;
      } catch (err) {
        this.opts.logger.warn({ err: String(err) }, "gather_food forage collect failed");
      }
    }

    const drops = foodDropsNear(bot, radius);
    if (drops.length > 0) {
      try {
        await withTimeout(COLLECT_TIMEOUT_MS, collectBlockOperation(bot, drops, { ignoreNoPath: true }, this.signals?.signal), async () => {
        await cancelCollection(bot);
        }, this.signals?.signal);
      } catch (err) {
        this.opts.logger.warn({ err: String(err) }, "gather_food drop pickup failed");
      }
    }

    return { blocks, drops: drops.length, food: Math.max(0, countFoodItems(bot) - before) };
  }

  /**
   * Patrol budget scaled to the ring distance: the 60s base covers the small
   * rings, the walk to a 1024-block ring edge (~4.3 blocks/s) needs minutes.
   * A `timed_out` trip leaves the bot wherever the pathfinder stopped; the
   * next radius scans from there, so the sweep still fans outward.
   */
  private patrolTimeoutMs(radius: number): number {
    return Math.max(PATROL_TRIP_TIMEOUT_MS, radius * 300);
  }

  /** Persist one SkillSuccess for a fully delivered hunt (spec 20.2). */
  private recordSuccess(
    quantity: number,
    startedAt: number,
    baseline: Record<string, number>,
    data: GatherFoodData,
  ): void {
    const worldId = this.opts.state.worldId;
    if (worldId === null) return;
    const home = this.opts.state.home;
    const self = this.opts.bot.entity;
    const delta: Record<string, number> = {};
    for (const [name, count] of Object.entries(itemsSummary(this.opts.bot))) {
      const before = baseline[name] ?? 0;
      if (count !== before) delta[name] = count - before;
    }
    const distance =
      self !== null && home !== null
        ? Math.round(Math.hypot(self.position.x - home.x, self.position.y - home.y, self.position.z - home.z))
        : -1;
    this.opts.skills.record({
      skillName: "gather_food",
      parameters: { quantity },
      startingConditions: {
        inventorySummary: baseline,
        homeDistance: distance,
        timeOfDay: this.opts.bot.time && this.opts.bot.time.isDay ? "day" : "night",
      },
      outcome: {
        durationMs: Math.max(0, Date.now() - startedAt),
        interruptions: data.interruptions,
        finalInventoryDelta: delta,
      },
      description: `Hunted ${data.kills} animals and delivered ${data.delivered} food items to the home chest.`,
    });
  }

  private fail(
    data: GatherFoodData,
    errorCode: string,
    reason: string,
    options: { retryable?: boolean } = {},
  ): SkillResult<GatherFoodData> {
    this.announce(`Stuck: ${reason}.`);
    return {
      ok: false,
      status: "failed",
      errorCode,
      message: reason,
      retryable: options.retryable ?? true,
      data,
    };
  }

  private announce(message: string): void {
    this.opts.logger.info({ message }, "gather_food status");
    if (this.opts.bot.entity === null) return;
    if (!this.chatThrottle.allow(message)) return;
    if (!gameChatBudgetAllows()) return;
    try {
      this.opts.bot.chat(message);
    } catch (err) {
      this.opts.logger.warn({ err: String(err) }, "gather_food chat failed");
    }
  }
}

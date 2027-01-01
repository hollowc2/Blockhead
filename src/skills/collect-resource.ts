import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import type { StorageRepository } from "../memory/storage.js";
import type { ResourceSitesRepository } from "../memory/resource-sites.js";
import type { SkillsRepository } from "../memory/skills.js";
import type { DeathEventsRepository } from "../memory/deaths.js";
import { bareName, countItem, countLogs, countPlanks, countSticks, isRawLogItemName, itemsSummary } from "../minecraft/inventory.js";
import { craftItem, craftPlanks, craftSticks, syncInventory } from "../minecraft/crafting.js";
import { countStoredItems, deliverCarried, describeDeliveryFailure, withdrawFromHomeChest, type DeliveryFailure } from "../minecraft/containers.js";
import { shedJunk } from "../minecraft/primitives.js";
import { craftPickaxeInField } from "./field-craft.js";
import { travelHomeAndWait, travelAndWait } from "../minecraft/movement.js";
import { branchMine, BRANCH_MINE_DEPTH, emptyBranchRun, nearFailedStair, noteFailedStair, pickMineEntrance } from "./branch-mine.js";
import { dangerZones } from "../minecraft/danger-zones.js";
import { collectBlocks, findBlockNear, findBlocksNear, findBlocksNearPointRefined, findBlocksNearRefined, hasAirNeighbor, isRawLog, isHarvestableLog } from "../minecraft/world.js";
import { normalizeDimension, regionContains } from "../minecraft/protection.js";
import { checkLavaEntry, digsNearHome, isStraightDownTarget, lavaAvoidanceRadius } from "../policy/safety.js";
import { classifyBlock } from "../policy/protection.js";
import { isCreativeMode, provideCreativeItem } from "../minecraft/mode.js";
import {
  ChatThrottle,
  expansionMessage,
  gameChatBudgetAllows,
  resourceLabel,
  resourceStem,
  SEARCH_RADIUS_SEQUENCE,
  withTimeout,
  type SkillErrorCode,
  type SkillResult,
} from "./skill-library.js";
import {
  distanceFromHome,
  expeditionThreshold,
  ExpeditionTracker,
  tierForDistance,
  TOOL_FAMILIES,
  toolFamilyFor,
} from "./expedition.js";

/**
 * Phase 6: resource gathering (spec sections 12.2, 23, 27).
 *
 * `collect_resource(resource, quantity)` deterministically finds, gathers,
 * and delivers `quantity` of a resource to the home chest, speaking only on
 * task acceptance (reply), search expansion (spec 12.2 contract), tool
 * replacement, and completion. The LLM never steers the mechanics; it only
 * invokes the registered `collect_resource` tool.
 *
 * Internal stages (spec 27):
 *   1. quantity already carried -> remaining target
 *   3. known resource sites (spec 21.8), then
 *   4-7. expanding search around the run's start position with the uniform
 *        radius contract, selecting reachable candidates
 *   6. equipment ensured before the first pass (tool replacement mid-run)
 *   7-9. travel, gather (mineflayer-collectblock + mineflayer-tool), recalc
 *   10-12. full inventory / equipment failure / danger aborts
 *   13. loop until the target is met or every radius is exhausted
 *   then: return home, deposit into the home chest (spec 23), announce
 *         completion, return a structured SkillResult, and on full success
 *         record a SkillSuccess (spec 20.2).
 */

/** A site candidate not yet tried and outside the home keep-clear radius. */
/** A site this close to a recent death is not gathered from. */
const DEATH_AVOID_RADIUS = 24;
/** How long a death keeps its surroundings off the gathering map. */
const DEATH_AVOID_TTL_MS = 24 * 60 * 60_000;

/**
 * Whether `position` is within DEATH_AVOID_RADIUS of a death in the last
 * DEATH_AVOID_TTL_MS. Iron under a lake (64,60,125) killed the bot twice
 * (2026-10-06 02:50, 02:54) and, once the goal's 6-hour pause ran out, a
 * third time (08:58): nothing told the gatherer the place was deadly.
 */
export function nearRecentDeath(position: { x: number; y: number; z: number }, deaths: readonly { x: number; y: number; z: number; at: number }[], now = Date.now()): boolean {
  return deaths.some((death) => death.at >= now - DEATH_AVOID_TTL_MS && Math.hypot(position.x - death.x, position.y - death.y, position.z - death.z) <= DEATH_AVOID_RADIUS);
}

/**
 * Stair starts keep this far (horizontally) from a recent death in a cave
 * below. Branch mines started near home tunnelled into the mob cave under it
 * again and again: deaths 553, 555 and 557 there in eight hours, the last
 * with a full iron kit (2026-12-11).
 */
const CAVE_DEATH_RADIUS = 16;
/** A death this far below the bot's height was in a cave, not on the surface. */
const CAVE_DEATH_DEPTH = 12;
/**
 * A day and 24 blocks was too much: a day's underground deaths ruled out 91
 * candidate starts, and with 78 near failed stairs no start was left at all
 * (2026-12-11 23:40). Six hours covers a cave that is killing the bot now.
 */
const CAVE_DEATH_TTL_MS = 6 * 60 * 60_000;

/** Deaths in the last day at least CAVE_DEATH_DEPTH below `surfaceY`. */
export function undergroundDeaths<T extends { y: number; at: number }>(deaths: readonly T[], surfaceY: number | null, now: number): T[] {
  if (surfaceY === null) return [];
  return deaths.filter((death) => now - death.at <= CAVE_DEATH_TTL_MS && death.y <= surfaceY - CAVE_DEATH_DEPTH);
}

/** Deaths this close to home (horizontally) do not close the land around it for a day. */
const HOME_DEATH_EXEMPT_RADIUS = 32;

/**
 * The deaths that keep gathering away for a day: those away from home. Home
 * is where the bot lives; seven deaths there on 2026-12-10 (night caves and a
 * lockout, not the trees) closed every tree on its own farm for 24 hours and
 * it found "No oak within 256 blocks" beside three grown oaks. Danger zones
 * still keep it off a fresh death site near home for three hours.
 */
export function deathsAwayFromHome<T extends { x: number; z: number }>(deaths: readonly T[], home: { x: number; z: number } | null): T[] {
  if (home === null) return [...deaths];
  return deaths.filter((death) => Math.hypot(death.x - home.x, death.z - home.z) > HOME_DEATH_EXEMPT_RADIUS);
}

/** True when water touches any face of the block: reaching it means swimming. */
export function touchesWater(bot: Bot, position: Vec3): boolean {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
    if (/water/.test(bot.blockAt(position.offset(dx, dy, dz))?.name ?? "")) return true;
  }
  return false;
}

export function isUsefulSite(position: { x: number; y: number; z: number }, resource: string, attempted: ReadonlySet<string>, home: { x: number; z: number } | null): boolean {
  return !attempted.has(`${position.x},${position.y},${position.z}`) && !digsNearHome(position, home, resource);
}

// --- deterministic policy constants ---

/**
 * Common blocks taken only near the bot's own height: exposed stone 20
 * blocks down was the wall of the mob cave under home, and a run for three
 * cobblestone died in it (death 553, 2026-12-11). Deeper, they are dug.
 */
const SHALLOW_ONLY: ReadonlySet<string> = new Set(["stone"]);
const SHALLOW_DROP = 6;

/** True when a site of `resource` lies too far below the bot to walk down to. */
export function tooDeepToWalkTo(resource: string, siteY: number, botY: number): boolean {
  return SHALLOW_ONLY.has(resource) && siteY < botY - SHALLOW_DROP;
}

/** Wall-clock budget for one home/site trip. */
const TRAVEL_TIMEOUT_MS = 120_000;
/** Wall-clock budget for one block-collection pass. */
const COLLECT_TIMEOUT_MS = 240_000;
/** Blocks scanned around the bot when working one site. */
const GATHER_RADIUS = 48;
/**
 * Tunnel length and time budget for one branch-mining run. A stair is ~50
 * blocks down and ~50 back for 48 of tunnel, a third of the digging at ore
 * depth; seven full 48-block tunnels on 2026-12-11 (08:29-09:10) found no
 * iron and each cost a new stair. A tunnel takes ~2.5 min per 48 blocks.
 */
const BRANCH_TUNNEL_LENGTH = 96;
const BRANCH_MINE_BUDGET_MS = 8 * 60_000;
/**
 * Extra budget per block of stair down. The stair to diamond depth (y=-54)
 * is ~120 steps through deepslate and would spend a flat 5 minutes before
 * the tunnel began.
 */
const BRANCH_MINE_MS_PER_DEPTH = 2_000;
/**
 * New stairs tried elsewhere per run. Two left most iron runs under the
 * cave-riddled ground around home empty (2026-12-09: 1 iron in 10 runs).
 */
const BRANCH_MINE_RELOCATIONS = 4;
/**
 * No stair starts this close to home. Every iron run began its stair where
 * the bot stood, mostly at the house: by 2026-12-20 the ground for a dozen
 * blocks around it was a crater five deep, the house floor had fallen in,
 * and every trip home was a climb out of it.
 */
const HOME_STAIR_CLEARANCE = 12;
/** Cave search radius for a branch-minable ore before digging for it instead. */
const BRANCH_FIRST_RADIUS = 32;
/** Nearest blocks handed to collectBlock in one pass. */
const GATHER_BLOCKS_PER_PASS = 12;
/** Max passes worked from one position before declaring the site exhausted. */
const MAX_PASSES_PER_SITE = 6;
/** Candidate blocks returned per search radius. */
const SITE_CANDIDATES_PER_RADIUS = 24;
/** Scan radius for the home crafting table when a tool must be crafted. */
const TABLE_SCAN_RADIUS = 12;

/**
 * Blocks whose mined drop has a different item name than the block itself.
 * Ores drop their raw material ("coal_ore" -> coal, "iron_ore" -> raw_iron)
 * and plain stone drops cobblestone; everything else drops an item of the
 * same name, so the map degrades to identity.
 */
const DROPPED_ITEM_BY_BLOCK: Record<string, string> = {
  // Plains are grass on top: the dirt a field needs comes from grass blocks.
  grass_block: "dirt",
  stone: "cobblestone",
  deepslate: "cobbled_deepslate",
  coal_ore: "coal",
  deepslate_coal_ore: "coal",
  iron_ore: "raw_iron",
  deepslate_iron_ore: "raw_iron",
  copper_ore: "raw_copper",
  deepslate_copper_ore: "raw_copper",
  gold_ore: "raw_gold",
  deepslate_gold_ore: "raw_gold",
  diamond_ore: "diamond",
  deepslate_diamond_ore: "diamond",
  emerald_ore: "emerald",
  deepslate_emerald_ore: "emerald",
  lapis_ore: "lapis_lazuli",
  deepslate_lapis_ore: "lapis_lazuli",
  redstone_ore: "redstone",
  deepslate_redstone_ore: "redstone",
};

/**
 * Drops asked for by item name whose natural source is a different block.
 * Searching the world for a `cobblestone` block finds only placed ones
 * (usually the home's own, refused as PROTECTED_REGION), never the stone
 * that every surface quarry is made of.
 */
const SOURCE_BLOCK_BY_ITEM: Record<string, string> = {
  cobblestone: "stone",
  cobbled_deepslate: "deepslate",
};

/** The block to mine for `resource`: its natural source when that differs. */
/**
 * Total logs to carry before crafting a wooden tool: 3 planks for the head
 * plus 2 for sticks when they are missing, at 4 planks per log. A total, not
 * a shortfall — gatherLogsForTool stops once this many are held, so passing
 * the shortfall returned at once with 1 log carried and the plank craft then
 * failed ("not enough logs to craft 5 planks (4 held)").
 */
export function woodenToolLogTarget(logs: number, planks: number, sticksNeeded: boolean): number {
  const planksNeeded = 3 + (sticksNeeded ? 2 : 0);
  return Math.max(logs, Math.ceil(Math.max(0, planksNeeded - planks) / 4));
}

/** True when `site` is within `radius` blocks of home (3D; always true without a home or a cap). */
export function withinRadiusOfHome(site: { x: number; y: number; z: number }, home: { x: number; y: number; z: number } | null, radius: number): boolean {
  if (home === null || !Number.isFinite(radius)) return true;
  return Math.hypot(site.x - home.x, site.y - home.y, site.z - home.z) <= radius;
}

export function sourceBlockName(resource: string): string {
  const bare = bareName(resource);
  return SOURCE_BLOCK_BY_ITEM[bare] ?? bare;
}

/**
 * The carried item a `collect_resource` run accounts for and delivers. The
 * run counts *drops* ("coal" after mining "coal_ore"), never the requested
 * block name, so the quantity math sees real progress. Exported so the
 * combine skills (ensure_item) can count the same way.
 */
export function carriedItemName(resource: string): string {
  return DROPPED_ITEM_BY_BLOCK[bareName(resource)] ?? bareName(resource);
}

/** A carried tool must harvest the target, not merely share its family. */
export function hasFamilyTool(bot: Bot, family: "axe" | "pickaxe", resource?: string): boolean {
  const harvest = resource === undefined ? undefined : bot.registry?.blocksByName[resource]?.harvestTools;
  return TOOL_FAMILIES[family].some((name) => {
    const id = bot.registry?.itemsByName[name]?.id;
    return countItem(bot, name) > 0 && (harvest === undefined || (id !== undefined && harvest[id] === true));
  });
}

function requiredToolName(bot: Bot, family: "axe" | "pickaxe", resource: string): string {
  const harvest = bot.registry?.blocksByName[resource]?.harvestTools;
  return TOOL_FAMILIES[family].find(name => {
    const id = bot.registry?.itemsByName[name]?.id;
    return harvest === undefined || (id !== undefined && harvest[id] === true);
  }) ?? `wooden_${family}`;
}

/** True when a stone pickaxe cannot harvest `resource` (iron, gold, diamond ores...). */
function needsBetterThanStone(bot: Bot, resource: string): boolean {
  const harvest = bot.registry?.blocksByName[resource]?.harvestTools;
  const stone = bot.registry?.itemsByName.stone_pickaxe?.id;
  return harvest !== undefined && harvest !== null && stone !== undefined && harvest[stone] !== true;
}

/** True when a block yields the requested resource when broken. */
function blockMatchesResource(block: Block, resource: string): boolean {
  if (block.name === resource) return true;
  // Coal/iron/copper/... ores have deepslate variants dropping the same item.
  return resource.endsWith("_ore") && block.name === `deepslate_${resource}`;
}

/** True when the requested resource is a block CobbleBob can find in the world. */
function isGatherableBlock(bot: Bot, resource: string): boolean {
  return bot.registry.blocksByName[resource] !== undefined;
}

/** Result of the equipment stage. */
interface ToolCheck {
  ok: true;
  /** Bare hands are a slow-but-working fallback for axe-family resources. */
  fallback: boolean;
}

export interface CollectResourceOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  bus: EventBus;
  /** Home storage registration (spec 22): the chest gathered items land in. */
  storage: StorageRepository;
  /** Known resource sites (spec 21.8), consulted first and recorded after gains. */
  sites: ResourceSitesRepository;
  /** Skill success records (spec 20.2). */
  skills: SkillsRepository;
  logger: Logger;
  /** Recorded deaths: sites near recent ones are not gathered from. */
  deaths?: Pick<DeathEventsRepository, "list">;
}

export interface CollectResourceData {
  resource: string;
  quantity: number;
  /** Carried when the run started (before tooling). */
  carriedAtStart: number;
  /** Net gained this run: carried at return minus carriedAtStart. */
  gathered: number;
  /** Carried of the resource when arriving home. */
  carried: number;
  /** Amount deposited into the home chest. */
  delivered: number;
  sitesVisited: number;
  expansionCount: number;
  /** True when the run operated under expedition policy (Phase 9). */
  expedition: boolean;
  /** Times this task was cooperatively interrupted (Phase 8, persisted across resumes). */
  interruptions: number;
}

/**
 * Progress persisted as the task's resume state (Phase 8, spec 5.3). A
 * paused run resumes with the same resource/quantity, skipping every site it
 * already attempted, and carrying the accumulated interruption count so the
 * final SkillSuccess record is honest.
 */
export interface CollectResumeState {
  resource: string;
  quantity: number;
  attemptedSites: string[];
  interruptions: number;
}

export interface CollectRunOptions {
  /** Cooperative signals from the owning scheduler task; null for unbound runs. */
  signals?: TaskSignals;
  /** Resume state from a paused run of the same task. */
  resumeState?: CollectResumeState;
  /**
   * True when the owner explicitly requested this gather (spec 8.2: structural
   * blocks inside the protected home region need an explicit request before
   * they may be broken). Background maintenance never passes this, so it can
   * never touch the protected region's structures.
   */
  userRequested?: boolean;
  /** Keep gathered items carried for a composing skill instead of depositing. */
  deliver?: boolean;
  /** Search no farther than this from home (default: the full radius sequence). */
  maxRadius?: number;
}

/** Abort reasons the outer loop breaks on (spec 27 stages 10, 11, and 12). */
interface Abort {
  errorCode: Extract<SkillErrorCode, "INVENTORY_FULL" | "DANGER_TOO_HIGH" | "TOOL_REQUIRED" | "EXPEDITION_BLOCKED" | "PROTECTED_REGION">;
  reason: string;
}

/**
 * Deterministic `collect_resource` skill. One run at a time; the tool handler
 * refuses to stack a second request (`isRunning`).
 */
export class CollectResourceRunner {
  private running = false;
  private startedAt: number | null = null;

  /** Cooperative signals for the current run; null when unbound. */
  private signals: TaskSignals | null = null;
  /** Sites already attempted by a paused run of this task, resumed from. */
  private resumeAttempted: readonly string[] = [];
  /** Sites attempted this run (and any paused predecessor). */
  private attempted: Set<string> = new Set();
  /** True once a pause/cancel was observed; helpers stop volunteering work. */
  private stopRequested = false;
  /** Accumulated interrupts across pause/resume cycles of this task. */
  private interruptions = 0;
  private currentResource = "";
  private currentQuantity = 0;
  /** Whether the current run was explicitly requested by the owner (policy). */
  private userRequested = false;
  private deliver = true;
  private maxRadius = Number.POSITIVE_INFINITY;

  /** Phase 9: expedition lifecycle for the current run (spec 12). */
  private readonly expedition: ExpeditionTracker;

  /** Identical game-chat lines repeat at most once per window (spam-kick guard). */
  private readonly chatThrottle: ChatThrottle;

  constructor(private readonly opts: CollectResourceOptions) {
    this.expedition = new ExpeditionTracker(opts.bus, opts.logger);
    const throttleSeconds = opts.config.background?.announce_throttle_seconds ?? 30;
    this.chatThrottle = new ChatThrottle(throttleSeconds * 1000);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Start gathering `quantity` of `resource`, resolving when the run ends. */
  async run(resource: string, quantity: number, options: CollectRunOptions = {}): Promise<SkillResult<CollectResourceData>> {
    if (this.running) {
      return {
        ok: false,
        status: "blocked",
        errorCode: "ALREADY_RUNNING",
        message: `already gathering ${resourceLabel(resource)}`,
      };
    }
    resource = sourceBlockName(resource);
    this.running = true;
    this.startedAt = Date.now();
    this.signals = options.signals ?? null;
    this.resumeAttempted = options.resumeState?.attemptedSites ?? [];
    this.interruptions = options.resumeState?.interruptions ?? 0;
    this.stopRequested = false;
    this.expedition.reset();
    this.currentResource = bareName(resource);
    this.currentQuantity = quantity;
    this.userRequested = options.userRequested === true;
    this.deliver = options.deliver !== false;
    this.maxRadius = options.maxRadius ?? Number.POSITIVE_INFINITY;
    try {
      return await this.execute(resource, quantity);
    } finally {
      this.running = false;
      this.signals = null;
      this.resumeAttempted = [];
      this.attempted = new Set();
    }
  }

  private async execute(resource: string, quantity: number): Promise<SkillResult<CollectResourceData>> {
    const bot = this.opts.bot;
    const startedAt = Date.now();
    const baseline = itemsSummary(bot);
    const bare = bareName(resource);
    const stem = resourceStem(bare);
    const label = resourceLabel(bare);
    const carriedName = carriedItemName(bare);
    const data: CollectResourceData = {
      resource: bare,
      quantity,
      carriedAtStart: countItem(bot, carriedName),
      gathered: 0,
      carried: 0,
      delivered: 0,
      sitesVisited: 0,
      expansionCount: 0,
      expedition: false,
      interruptions: this.interruptions,
    };

    if (bot.entity === null) {
      return this.fail(data, "NOT_READY", "bot is not spawned");
    }
    if (!isGatherableBlock(bot, bare)) {
      return this.fail(data, "INVALID_RESOURCE", `'${resource}' is not a mineable block`);
    }

    this.opts.bus.emit("resource.gather.started", { resource: bare, quantity });

    const self = bot.entity;
    const anchor = self.position.floored();
    let carried = countItem(bot, carriedName);
    let remaining = Math.max(0, quantity - carried);
    // Creative players do not need to search the world for a requested
    // material. Supplying the item here also prevents the old survival path
    // from announcing that logs are unavailable while building in the air.
    if (isCreativeMode(bot) && remaining > 0) {
      const supplied = await provideCreativeItem(bot, carriedName, quantity, this.signals?.signal);
      if (!supplied.ok) {
        this.opts.logger.warn({ ...supplied.diagnostics }, "creative material provisioning failed");
        return this.fail(data, "INSUFFICIENT_MATERIALS", `creative inventory provisioning failed: ${supplied.diagnostics.finalReason}`);
      }
      carried = countItem(bot, carriedName);
      remaining = Math.max(0, quantity - carried);
    }
    if (remaining === 0) {
      this.opts.logger.info({ resource: bare, quantity }, "already carrying the requested quantity; going straight to delivery");
    }

    // A nearly full inventory silently stops picking up drops mid-gather.
    if (remaining > 0) {
      try {
        const dropped = await shedJunk(bot, [carriedName, bare], this.signals?.signal);
        if (dropped > 0) this.opts.logger.info({ dropped }, "dropped junk to make inventory room");
      } catch (err) {
        if (this.signals?.signal.aborted === true) throw err;
        this.opts.logger.warn({ err: String(err) }, "dropping junk failed");
      }
    }

    // Stage 6: ensure equipment before the first gather pass.
    if (remaining > 0) {
      const tool = await this.ensureTool(bare);
      if (this.stopped()) return this.interrupted(data);
      if (!tool.ok) {
        return this.fail(data, "TOOL_REQUIRED", tool.reason);
      }
      carried = countItem(bot, carriedName);
      remaining = Math.max(0, quantity - carried);
    }

    // Stages 3-13: known sites, then the expanding search. A resumed run
    // skips every site its paused predecessor already attempted.
    let abort: Abort | null = null;
    const attempted = new Set<string>(this.resumeAttempted);
    this.attempted = attempted;

    if (remaining > 0) {
      abort = await this.gatherFromKnownSites(carriedName, bare, quantity, attempted, data);
    }
    if (this.stopped()) return this.interrupted(data);
    if (remaining > 0 && abort === null) {
      abort = await this.gatherFromSearch(anchor, carriedName, bare, quantity, attempted, data);
    }
    if (this.stopped()) return this.interrupted(data);
    // Still short of an ore: dig for it rather than hunt more caves.
    const depth = BRANCH_MINE_DEPTH[bare];
    if (depth !== undefined && abort === null && countItem(bot, carriedName) < quantity) {
      this.announce(`No more exposed ${stem} nearby; branch mining for it.`);
      const descent = Math.max(0, Math.floor(bot.entity?.position.y ?? depth) - depth);
      const deadline = Date.now() + BRANCH_MINE_BUDGET_MS + descent * BRANCH_MINE_MS_PER_DEPTH;
      // Underground deaths mark a cave below: no stair starts above one.
      const caveDeaths = undergroundDeaths(this.allRecentDeaths(), bot.entity?.position.y ?? null, Date.now());
      const overCaveDeath = (p: { x: number; z: number }): boolean => caveDeaths.some((death) => Math.hypot(death.x - p.x, death.z - p.z) <= CAVE_DEATH_RADIUS);
      const home = this.opts.state.home;
      const byHome = (p: { x: number; z: number }): boolean => home !== null
        && normalizeDimension(home.dimension) === normalizeDimension(bot.game?.dimension ?? "")
        && Math.hypot(home.x - p.x, home.z - p.z) <= HOME_STAIR_CLEARANCE;
      // Walk to fresh solid rock away from every stair start that failed.
      let noEntrance = false;
      const relocate = async (why: string): Promise<boolean> => {
        const here = bot.entity?.position.floored();
        const rejected: Record<string, number> = {};
        let failedStairs = 0, zoned = 0, caveDeathsAvoided = 0, homeGround = 0;
        const entrance = here === undefined ? null : pickMineEntrance((p) => bot.blockAt(p), here, (p) => {
          if (nearFailedStair(bot, p)) { failedStairs += 1; return true; }
          if (overCaveDeath(p)) { caveDeathsAvoided += 1; return true; }
          if (byHome(p)) { homeGround += 1; return true; }
          if (dangerZones.at(p) !== null) { zoned += 1; return true; }
          return false;
        }, rejected);
        if (entrance === null) {
          this.opts.logger.info({ from: here, why, rejected, failedStairs, zoned, caveDeaths: caveDeathsAvoided, homeGround }, "branch mine: no fresh entrance nearby");
          noEntrance = true;
          return false;
        }
        this.opts.logger.info({ from: here, entrance, why }, "branch mine: moving the stair to solid rock");
        const moved = await travelAndWait(bot, entrance.offset(0.5, 0, 0.5), { range: 1, timeoutMs: 60_000, signal: this.signals?.signal });
        if (moved.status === "arrived" || moved.status === "already_there") return true;
        // An entrance the bot could not walk to is spent like a failed stair:
        // one stalled walk across the caves by home ended the whole iron run
        // (2026-12-20 14:25), and the next run picked the same spot.
        if (moved.status !== "aborted") noteFailedStair(bot, entrance);
        return false;
      };
      for (let attempt = 0; attempt <= BRANCH_MINE_RELOCATIONS; attempt++) {
        const start = bot.entity?.position.floored();
        if (start !== undefined && (nearFailedStair(bot, start) || overCaveDeath(start) || byHome(start))) {
          const moved = await relocate(nearFailedStair(bot, start) ? "a stair from here already failed" : overCaveDeath(start) ? "a cave below here has killed the bot" : "too close to home; keeping its ground whole");
          if (this.stopped()) return this.interrupted(data);
          // Unreached, the entrance is now a failed start: the next attempt picks another.
          if (!moved) { if (noEntrance) break; continue; }
        }
        // A stone pickaxe for the tunnel, so the rock does not wear out the
        // pickaxe the ore needs: on the diamond runs for the portal the iron
        // pickaxe dug the stair and tunnel, broke after one diamond, and each
        // diamond was costing a new iron pickaxe (2026-12-16 08:46). The dig
        // already prefers a stone pickaxe for plain rock when one is carried.
        if (countItem(bot, "stone_pickaxe") === 0 && (needsBetterThanStone(bot, bare) || ["iron_pickaxe", "diamond_pickaxe", "netherite_pickaxe"].some((name) => countItem(bot, name) > 0))) {
          const spare = await craftPickaxeInField(bot, this.opts.logger, this.signals?.signal).catch(() => null);
          if (this.stopped()) return this.interrupted(data);
          if (spare !== null) this.opts.logger.info({ resource: bare }, "branch mine: took a stone pickaxe along for the tunnel");
        }
        const from = bot.entity?.position.floored();
        const branch = await branchMine({
          bot,
          logger: this.opts.logger,
          isOre: (block) => blockMatchesResource(block, bare),
          drop: carriedName,
          target: quantity,
          targetY: Math.min(depth, Math.floor(bot.entity?.position.y ?? depth) - 8),
          tunnelLength: BRANCH_TUNNEL_LENGTH,
          deadline,
          signal: this.signals?.signal,
          shouldStop: () => this.stopped(),
        });
        data.gathered += branch.mined;
        if (this.stopped()) return this.interrupted(data);
        // A stair that met a cave, or a tunnel that came back empty, starts
        // over on solid rock nearby, and the next run avoids this start.
        const empty = emptyBranchRun(branch);
        if (empty && from !== undefined) noteFailedStair(bot, from);
        if (!empty || Date.now() > deadline) break;
        const moved = await relocate(branch.reason);
        if (this.stopped()) return this.interrupted(data);
        if (!moved && noEntrance) break;
      }
    }

    carried = countItem(bot, carriedName);
    data.carried = carried;
    data.gathered = Math.max(0, carried - data.carriedAtStart);

    // Return home, then deposit (spec 23). Always attempted on every run that
    // could pick anything up, so partial results still deliver. An interrupted
    // (paused) run skips the deposit: carrying the partials lets the resume
    // finish the target and deliver once, and a cancel keeps them in inventory
    // exactly as the player asked.
    const home = this.opts.state.home;
    const sameDimension = home !== null && normalizeDimension(bot.game.dimension ?? "") === home.dimension;
    let deliveryFailure: DeliveryFailure | undefined;
    if (sameDimension && this.deliver) {
      const returned = await this.returnHome();
      if (this.stopped()) return this.interrupted(data);
      if (returned.status !== "arrived" && returned.status !== "already_there") {
        // Travel failure: log, keep items, report delivery as impossible.
        this.opts.logger.warn({ status: returned.status }, "could not return home to deliver");
        deliveryFailure = "unreachable";
      } else if (carried > 0 || data.carriedAtStart > 0) {
        const delivered = await deliverCarried(bot, this.opts.state, this.opts.storage, carriedName, this.opts.logger, this.signals?.signal);
        if (delivered.delivered > 0) data.delivered = delivered.delivered;
        deliveryFailure = delivered.failure;
      }
      // Phase 9: the run is home — end expedition mode with its status message
      // (no-op when the run never left the threshold, or when home is unreachable).
      this.expedition.leave(bot, this.opts.state.home, expeditionThreshold(this.opts.config));
    }
    if (this.stopped()) return this.interrupted(data);

    const targetMet = carried >= quantity;
    // Judge delivery by what is left, not by the pre-trip count: the walk
    // home may have spent a few blocks as pathfinder scaffolding.
    // A composing skill that asked to keep the haul carried is done as soon
    // as the target is met.
    const deliveredAll = !this.deliver || (data.delivered > 0 && countItem(bot, carriedName) === 0);
    const summary: SkillResult<CollectResourceData> = {
      ok: targetMet && deliveredAll,
      status: targetMet && deliveredAll ? "completed" : "partial",
      data,
      errorCode: undefined,
      message: undefined,
      retryable: !targetMet || !deliveredAll,
    };

    if (targetMet && deliveredAll) {
      this.announce(this.deliver ? `Done. ${carried} ${label} in the chest.` : `Done. ${carried} ${label} ready.`);
      this.recordSuccess(bare, quantity, startedAt, baseline, data);
      this.opts.bus.emit("resource.gather.complete", {
        resource: bare,
        quantity,
        gathered: data.gathered,
        delivered: data.delivered,
        status: "completed",
      });
      return summary;
    }

    // Terminal message depends on what actually went wrong.
    if (targetMet) {
      const reason = !sameDimension
        ? `home is in another dimension`
        : data.delivered === 0
          ? describeDeliveryFailure(deliveryFailure)
          : "could not deposit everything into the home chest";
      // The owner asked for the items and the bot has them: a full or
      // missing chest is worth reporting, not a reason to fail and re-run
      // the whole gather.
      summary.ok = true;
      summary.status = "completed";
      summary.retryable = false;
      summary.message = `${carried} ${label} gathered; ${reason}, so the rest stays in my inventory`;
      this.announce(`Done. ${carried} ${label} gathered, but ${reason}. Keeping the rest on me.`);
      this.recordSuccess(bare, quantity, startedAt, baseline, data);
    } else if (abort !== null) {
      summary.status = carried > 0 ? "partial" : "failed";
      summary.errorCode = abort.errorCode;
      summary.message = abort.reason;
      this.announce(carried > 0 ? `Got ${carried}/${quantity} ${label}. ${abortReason(abort, this.expedition.isActive)}` : `Stuck: ${abort.reason}.`);
    } else {
      summary.status = carried > 0 ? "partial" : "failed";
      summary.errorCode = "RESOURCE_NOT_FOUND";
      summary.message = `only ${carried}/${quantity} ${label} found nearby`;
      this.announce(
        carried > 0
          ? `Got ${carried}/${quantity} ${label}. No more ${stem} nearby.`
          : `No ${stem} within ${Math.min(this.maxRadius, SEARCH_RADIUS_SEQUENCE[SEARCH_RADIUS_SEQUENCE.length - 1] ?? 256)} blocks.`,
      );
    }

    this.opts.bus.emit(
      summary.status === "failed" ? "resource.gather.failed" : "resource.gather.complete",
      summary.status === "failed"
        ? { resource: bare, quantity, reason: summary.message ?? "unknown" }
        : { resource: bare, quantity, gathered: data.gathered, delivered: data.delivered, status: summary.status },
    );
    return summary;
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

  /**
   * Poll the task signals once and remember the result. Safe to call from
   * any loop iteration; after the first stop request every later call is a
   * no-op, so helpers bail at their next natural boundary.
   */
  private checkInterrupt(): void {
    if (this.stopRequested || this.signals === null) return;
    const payload: CollectResumeState = {
      resource: this.currentResource,
      quantity: this.currentQuantity,
      attemptedSites: [...this.attempted],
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

  /** Terminal result for a paused/cancelled run. Partials stay carried. */
  private interrupted(data: CollectResourceData): SkillResult<CollectResourceData> {
    data.carried = countItem(this.opts.bot, carriedItemName(data.resource));
    data.gathered = Math.max(0, data.carried - data.carriedAtStart);
    data.interruptions = this.interruptions;
    this.opts.logger.info({ resource: data.resource }, "collect_resource interrupted");
    this.opts.bus.emit("resource.gather.complete", {
      resource: data.resource,
      quantity: data.quantity,
      gathered: data.gathered,
      delivered: data.delivered,
      status: "interrupted",
    });
    return { ok: false, status: "interrupted", retryable: true, data, message: "interrupted" };
  }

  // --- stages 3-13: the gather loop ---

  /** Stage 3: try known, non-depleted sites before searching fresh terrain. */
  private async gatherFromKnownSites(
    carriedName: string,
    bare: string,
    quantity: number,
    attempted: Set<string>,
    data: CollectResourceData,
  ): Promise<Abort | null> {
    const worldId = this.opts.state.worldId;
    const dimension = normalizeDimension(this.opts.bot.game.dimension ?? "");
    if (worldId === null) return null;

    let carried = countItem(this.opts.bot, carriedName);
    const deaths = this.recentDeaths();
    for (const site of knownSitesInOrder(this.opts.sites.listByResource(worldId, dimension, bare), this.opts.bot.entity?.position ?? null, bare).filter((candidate) => !nearRecentDeath(candidate, deaths))) {
      this.checkInterrupt();
      if (this.stopRequested) return null;
      if (carried >= quantity) return null;
      const key = `${site.x},${site.y},${site.z}`;
      if (attempted.has(key)) continue;
      if (!withinRadiusOfHome(site, this.opts.state.home, this.maxRadius)) continue;
      if (touchesWater(this.opts.bot, new Vec3(site.x, site.y, site.z))) continue;
      // Remembered sites keep the same depth rule as fresh ones: a known stone
      // site 23 blocks down in the mob cave under home was walked to straight
      // after a respawn, and the bot died there unarmored (death 559, 2026-12-12).
      if (tooDeepToWalkTo(bare, site.y, this.opts.bot.entity?.position.y ?? site.y)) continue;
      attempted.add(key);

      // Spec 8.2: structural blocks inside the protected home region need an
      // explicit request. Background maintenance (and a director without one)
      // never gathers them there; the run logs and moves on.
      const protectedPoint = this.opts.state.protectedRegion;
      if (protectedPoint !== null && regionContains(protectedPoint, { x: site.x, y: site.y, z: site.z })) {
        if (classifyBlock(bare) !== "terrain" && !this.userRequested) {
          this.opts.logger.info({ resource: bare, site: key }, "skipping a protected-region structural site without an explicit request");
          continue;
        }
      }

      data.sitesVisited += 1;
      const visit = await this.gatherAtSite(new Vec3(site.x, site.y, site.z), bare, carriedName, quantity);
      carried = countItem(this.opts.bot, carriedName);
      if (visit.gained > 0) {
        this.recordSite(site.x, site.y, site.z, bare, dimension);
      } else if (this.stopRequested) {
        // An interrupted visit (a restart, a preemption) proves nothing about
        // the site: a deploy mid-dig marked a live iron site depleted.
        return null;
      } else {
        this.opts.sites.markDepleted(worldId, site.id);
        this.opts.logger.info({ site: site.id, resource: bare }, "known site yielded nothing; marked depleted");
      }
      if (visit.abort !== null) return visit.abort;
    }
    return null;
  }

  /**
   * Stages 4-7 + 13: expand the search through the uniform radius sequence
   * anchored at the run's start position (spec 12.2). Each radius that finds
   * nothing (or gains nothing) announces the contract's expansion message
   * exactly once.
   */
  /** Deaths recorded for this world, newest first. */
  /** Recent deaths, home's included. */
  private allRecentDeaths(): { x: number; y: number; z: number; at: number }[] {
    const worldId = this.opts.state.worldId;
    if (worldId === null || this.opts.deaths === undefined) return [];
    return this.opts.deaths.list(worldId, 32).map((death) => ({ x: death.x, y: death.y, z: death.z, at: Date.parse(death.createdAt) }));
  }

  private recentDeaths(): { x: number; y: number; z: number; at: number }[] {
    const worldId = this.opts.state.worldId;
    if (worldId === null || this.opts.deaths === undefined) return [];
    return deathsAwayFromHome(this.opts.deaths.list(worldId, 16).map((death) => ({ x: death.x, y: death.y, z: death.z, at: Date.parse(death.createdAt) })), this.opts.state.home);
  }

  private async gatherFromSearch(
    anchor: Vec3,
    carriedName: string,
    bare: string,
    quantity: number,
    attempted: Set<string>,
    data: CollectResourceData,
  ): Promise<Abort | null> {
    const bot = this.opts.bot;
    const region = this.opts.state.protectedRegion;
    const stem = resourceStem(bare);
    const deaths = this.recentDeaths();

    let carried = countItem(bot, carriedName);
    const threshold = expeditionThreshold(this.opts.config);
    const family = toolFamilyFor(bare);
    // An ore the branch miner can dig for is not chased through far caves:
    // a 64-block cave search led into the flooded cave that drowned the bot
    // three times in 13 minutes (2026-10-22). Past this, it digs instead.
    const searchLimit = BRANCH_MINE_DEPTH[bare] !== undefined ? Math.min(this.maxRadius, BRANCH_FIRST_RADIUS) : this.maxRadius;
    for (const radius of SEARCH_RADIUS_SEQUENCE) {
      if (radius > searchLimit) break;
      this.checkInterrupt();
      if (this.stopRequested) return null;
      if (carried >= quantity) return null;
      const abort = await this.checkAbort();
      if (abort !== null) return abort;

      // Phase 9 (spec 12): a radius beyond the expedition threshold first runs
      // the supply check. Refusal stops the expansion cold — the run returns
      // home with what it has instead of wandering out unprepared.
      if (radius > threshold) {
        const entered = this.expedition.enter({ bot, home: this.opts.state.home, threshold, toolFamily: family });
        if (!entered.ok) {
          this.announce(`Not traveling beyond ${threshold} blocks from home: ${entered.failures[0]}.`);
          return {
            errorCode: "EXPEDITION_BLOCKED",
            reason: `supplies insufficient to search beyond ${threshold} blocks from home: ${entered.failures[0]}`,
          };
        }
        data.expedition = true;
      }

      // Logs: ground-reachable trees and low remnants, filtered inside the scan. High canopy logs each cost
      // a 5-15 s pathfinder timeout and crowded every real trunk out of the
      // capped candidate list around a home ringed by felled acacias.
      // Every site filter runs inside the scan: filtering the capped result
      // afterwards let the nearest buried or near-home ore fill all 24 slots
      // at every radius, so "No coal within 256 blocks" came back in
      // milliseconds while exposed cave coal sat unsearched.
      // Why each matching block was passed over, for the "none found" log.
      const rejected: Record<string, number> = {};
      const reject = (why: string): false => { rejected[why] = (rejected[why] ?? 0) + 1; return false; };
      const found = findBlocksNearPointRefined(
        bot,
        anchor,
        (block) => blockMatchesResource(block, bare),
        (position) => {
          if (!isUsefulSite(position, bare, attempted, this.opts.state.home)) return reject("tried_or_home_clear");
          if (nearRecentDeath(position, deaths)) return reject("near_recent_death");
          if (dangerZones.at(position) !== null) return reject("danger_zone");
          if (touchesWater(bot, position)) return reject("water");
          if (tooDeepToWalkTo(bare, position.y, anchor.y)) return reject("too_deep");
          if (!withinRadiusOfHome(position, this.opts.state.home, this.maxRadius)) return reject("too_far_from_home");
          if (/_log$/.test(bare) ? !isHarvestableLog(bot, position) : !hasAirNeighbor(bot, position)) return reject(/_log$/.test(bare) ? "not_harvestable_log" : "buried");
          return true;
        },
        radius,
        SITE_CANDIDATES_PER_RADIUS,
      );
      // A matching block can be visible in the world scan while still being
      // completely buried. Such a position is not a useful collection site:
      // pathfinder cannot reach the block to start a dig, producing repeated
      // NoPath/Digging aborted failures. Only target exposed blocks here.
      const reachableSurface = found.filter((position) => {
        const block = bot.blockAt(position);
        return block !== null && hasAirNeighbor(bot, block.position);
      });
      const outside = region ? reachableSurface.filter((v) => !regionContains(region, { x: v.x, y: v.y, z: v.z })) : reachableSurface;
      let candidates = outside.length > 0 ? outside : reachableSurface;
      // Spec 8.2 policy: structural blocks inside the protected home region are
      // only gathered with an explicit owner request. Natural terrain (trees,
      // stone, ores) stays available to the bot's own rails.
      if (outside.length === 0 && found.length > 0 && classifyBlock(bare) !== "terrain" && !this.userRequested) {
        // The only matches are protected structures: refuse with a structured
        // veto the model sees on the next decision instead of "not found".
        this.announce(`Not touching ${resourceLabel(bare)} inside the protected home region: PROTECTED_REGION.`);
        return {
          errorCode: "PROTECTED_REGION",
          reason: `${resourceLabel(bare)} was only found inside the protected home region`,
        };
      }
      if (candidates.length === 0) {
        this.opts.logger.info({ resource: bare, radius, rejected }, "gather: matches passed over");
        this.announce(expansionMessage(stem, radius));
        data.expansionCount += 1;
        continue;
      }

      let gainedThisRadius = 0;
      for (const position of candidates) {
        this.checkInterrupt();
        if (this.stopRequested) return null;
        if (carried >= quantity) return null;
        const key = `${position.x},${position.y},${position.z}`;
        if (attempted.has(key)) continue;
        attempted.add(key);

        data.sitesVisited += 1;
        const visit = await this.gatherAtSite(position, bare, carriedName, quantity);
        gainedThisRadius += visit.gained;
        carried = countItem(bot, carriedName);
        if (visit.gained > 0) {
          const dimension = normalizeDimension(bot.game.dimension ?? "");
          this.recordSite(position.x, position.y, position.z, bare, dimension);
        }
        if (visit.abort !== null) return visit.abort;
      }

      if (carried < quantity && gainedThisRadius === 0) {
        this.announce(expansionMessage(stem, radius));
        data.expansionCount += 1;
      }
    }
    return null;
  }

  /**
   * Stage 7-9: travel to one candidate and work it until no progress.
   * A zero-gain pass with a missing pickaxe-family tool means it broke: the
   * replacement is announced (spec 3) and re-crafted before retrying.
   */
  private async gatherAtSite(
    position: Vec3,
    bare: string,
    carriedName: string,
    targetTotal: number,
  ): Promise<{ gained: number; abort: Abort | null }> {
    const bot = this.opts.bot;
    const family = toolFamilyFor(bare);

    // Spec 34: never intentionally enter known lava. A candidate standing in
    // (or right beside) lava is skipped, not worked around.
    if (!checkLavaEntry(bot, position, lavaAvoidanceRadius(this.opts.config)).allowed) {
      this.opts.logger.info(
        { at: [position.x, position.y, position.z], resource: bare },
        "skipping a candidate beside lava",
      );
      return { gained: 0, abort: null };
    }

    const travel = await travelAndWait(bot, position, {
      timeoutMs: TRAVEL_TIMEOUT_MS,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return { gained: 0, abort: null };
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      this.opts.logger.debug({ status: travel.status }, "skipping an unreachable candidate");
      return { gained: 0, abort: null };
    }

    let gained = 0;
    for (let pass = 0; pass < MAX_PASSES_PER_SITE; pass++) {
      this.checkInterrupt();
      if (this.stopRequested) return { gained, abort: null };
      if (countItem(bot, carriedName) >= targetTotal) return { gained, abort: null };
      const abort = await this.checkAbort();
      if (abort !== null) return { gained, abort };

      const self = bot.entity;
      const targets = findBlocksNearRefined(
        bot,
        (block) => blockMatchesResource(block, bare),
        (position) => !digsNearHome(position, this.opts.state.home, bare) && hasAirNeighbor(bot, position),
        GATHER_RADIUS,
        GATHER_BLOCKS_PER_PASS,
      )
        .map((v) => bot.blockAt(v))
        .filter((block) => block !== null)
        .filter((block) => hasAirNeighbor(bot, block.position))
        // Spec 34: never dig straight down blindly — a target directly beneath
        // the feet is skipped; the bot digs sideways instead.
        .filter((block) => self === null || !isStraightDownTarget(block.position, self.position))
        // Never quarry the ground under the base and farm.
        .filter((block) => !digsNearHome(block.position, this.opts.state.home, bare))
        // Logs: safe ground-reachable wood, as in the site search; high canopy logs are what
        // collectblock's sight-line goal could never reach.
        .filter((block) => !/_log$/.test(bare) || isHarvestableLog(bot, block.position));
      if (targets.length === 0) return { gained, abort: null };

      const before = countItem(bot, carriedName);
      if (family === "pickaxe" && !hasFamilyTool(bot, family, bare)) {
        const replaced = await this.replaceTool(family, bare);
        if (!replaced.ok) return { gained, abort: { errorCode: "TOOL_REQUIRED", reason: replaced.reason } };
      }
      try {
        // collectBlocks walks up to each target and digs it directly when in
        // reach; collectblock alone planned a sight line to a face and timed
        // out on forest logs (one 240 s pass, then "0/1 oak logs").
        const ordered = self === null ? targets : [...targets].sort((a, b) => a.position.distanceTo(self.position) - b.position.distanceTo(self.position));
        await collectBlocks(
          bot,
          ordered,
          () => countItem(bot, carriedName),
          // The run's carried total, not every block in the batch: a 3-stone
          // re-arm step mined 56 until its pickaxe broke (00:10-00:16).
          targetTotal,
          () => {},
          COLLECT_TIMEOUT_MS,
          (block, err) => this.opts.logger.debug({ at: block.position, err: String(err) }, "skipping an unreachable block"),
          this.signals?.signal,
        );
      } catch (err) {
        if (this.signals?.signal.aborted || this.stopRequested || (err instanceof Error && err.name === "AbortError")) {
          this.opts.logger.info({ resource: bare }, "collect pass interrupted");
          return { gained, abort: null };
        }
        this.opts.logger.warn({ err: String(err), resource: bare }, "collect pass failed");
        if (family === "pickaxe" && !hasFamilyTool(bot, family, bare)) {
          const replaced = await this.replaceTool(family, bare);
          if (!replaced.ok) return { gained, abort: { errorCode: "TOOL_REQUIRED", reason: replaced.reason } };
          continue;
        }
        return { gained, abort: null };
      }

      const after = countItem(bot, carriedName);
      const delta = Math.max(0, after - before);
      gained += delta;
      if (delta === 0) {
        // No progress: an absent pickaxe-family tool is a breakage to fix;
        // anything else means the site around us is exhausted.
        if (family === "pickaxe" && !hasFamilyTool(bot, family, bare)) {
          const replaced = await this.replaceTool(family, bare);
          if (!replaced.ok) return { gained, abort: { errorCode: "TOOL_REQUIRED", reason: replaced.reason } };
          continue;
        }
        return { gained, abort: null };
      }
    }
    return { gained, abort: null };
  }

  /**
   * Stages 10 and 12: inventory and health guards before each pass. Phase 9:
   * the floors come from the distance-aware risk tier, so the farther the bot
   * is from home, the healthier it must stay and the more inventory headroom
   * it must keep — the return trip is longer with every block.
   */
  private async checkAbort(): Promise<Abort | null> {
    const bot = this.opts.bot;
    const threshold = expeditionThreshold(this.opts.config);
    const distance = distanceFromHome(bot, this.opts.state.home);
    const tier = tierForDistance(distance, threshold);
    if (bot.health <= tier.minHealth) {
      return {
        errorCode: "DANGER_TOO_HIGH",
        reason: `health ${bot.health} is at or below the ${tier.name}-range floor ${tier.minHealth}`,
      };
    }
    if (bot.inventory.emptySlotCount() < tier.minFreeSlots) {
      return {
        errorCode: "INVENTORY_FULL",
        reason: `free slots are below the ${tier.name}-range floor (need ${tier.minFreeSlots})`,
      };
    }
    return null;
  }

  // --- stages 6 and 11: equipment ---

  /**
   * Stage 6: make sure an appropriate tool is carried before gathering.
   * Axe-family resources fall back to bare hands (slow but functional) when a
   * tool cannot be crafted; pickaxe-family resources never progress by hand,
   * so a missing pickaxe blocks with TOOL_REQUIRED.
   */
  private async ensureTool(bare: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const family = toolFamilyFor(bare);
    if (family === "pickaxe") {
      const supplies = await this.stockRepairWood();
      if (!supplies.ok) return supplies;
    }
    if (family === null || hasFamilyTool(this.opts.bot, family, bare)) return { ok: true };
    const tool = requiredToolName(this.opts.bot, family, bare);
    if (tool === "stone_pickaxe" && await craftPickaxeInField(this.opts.bot, this.opts.logger, this.signals?.signal) !== null
      && hasFamilyTool(this.opts.bot, family, bare)) return { ok: true };

    // Logs are the one tool-family resource that can be gathered by hand.
    // Bootstrap the missing ingredients locally before attempting the trip
    // home; otherwise a stranded bot with an empty inventory can never reach
    // the crafting-table step that would let it make progress.
    if (family === "axe" && countLogs(this.opts.bot) === 0) {
      const gathered = await this.gatherLogsForTool(1);
      if (!gathered.ok) {
        this.opts.logger.warn({ reason: gathered.reason }, "could not bootstrap a log for wooden axe");
        return { ok: true };
      }
    }

    const crafted = await this.craftToolAtHome(family, tool);
    if (crafted.ok && hasFamilyTool(this.opts.bot, family, bare)) return family === "pickaxe" ? this.stockRepairWood() : crafted;
    if (crafted.ok) return { ok: false, reason: `no carried tool can harvest ${bare}` };

    // Bare hands are slow but valid for logs. Keep the gather task alive when
    // home is temporarily unreachable; the delivery phase will still report
    // a separate home/storage failure if that remains unresolved.
    if (family === "axe") {
      this.opts.logger.warn({ reason: crafted.reason }, "wooden axe unavailable; gathering logs by hand");
      this.announce(`I could not make a wooden axe (${crafted.reason}), so I’m gathering logs by hand.`);
      return { ok: true };
    }
    return crafted;
  }

  /** Bring wood for a field table and replacement sticks before leaving home. */
  private async stockRepairWood(): Promise<{ ok: true } | { ok: false; reason: string }> {
    const { bot, state } = this.opts;
    const here = bot.entity?.position;
    const home = state?.home;
    if (here === undefined || home === null || home === undefined
      || here.distanceTo(new Vec3(home.x, home.y, home.z)) > 8) return { ok: true };
    const wood = () => countPlanks(bot) + 4 * countLogs(bot);
    if (wood() >= 12) return { ok: true };
    const stored = await countStoredItems(bot, state, this.opts.storage, this.signals?.signal);
    for (const [name, count] of Object.entries(stored).filter(([name]) => isRawLogItemName(name)).sort((a, b) => b[1] - a[1])) {
      if (wood() >= 12) break;
      const take = Math.min(count, Math.ceil((12 - wood()) / 4));
      const result = await withdrawFromHomeChest(bot, state, this.opts.storage, name, take, this.opts.logger, this.signals?.signal);
      if (result.withdrawn > 0) this.opts.logger.info({ name, count: result.withdrawn }, "stocked wood for field tool repairs");
    }
    // Logs come by hand. After a death with an empty chest (2026-10-21) the
    // re-arm looped for 20+ minutes on this check without ever chopping a tree.
    if (wood() < 12) {
      const gathered = await this.gatherLogsForTool(countLogs(bot) + Math.ceil((12 - wood()) / 4));
      if (!gathered.ok) this.opts.logger.warn({ reason: gathered.reason }, "could not gather wood for field tool repairs");
    }
    return wood() >= 12 ? { ok: true } : { ok: false, reason: "not enough carried wood for a field crafting table and replacement tools" };
  }

  /** Stage 11: announce and re-craft a tool that broke mid-run. */
  private async replaceTool(family: "axe" | "pickaxe", resource: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    this.announce(`${family[0]?.toUpperCase()}${family.slice(1)} broke. Replacing it.`);
    // A pickaxe is made on the spot from the stone just mined, not by a
    // round trip home that has to dig its way out by hand.
    if (family === "pickaxe" && await craftPickaxeInField(this.opts.bot, this.opts.logger, this.signals?.signal) !== null
      && hasFamilyTool(this.opts.bot, family, resource)) return { ok: true };
    return this.craftToolAtHome(family, requiredToolName(this.opts.bot, family, resource));
  }

  /** Craft a harvest-capable wooden/stone tool at the home crafting table. */
  private async craftToolAtHome(family: "axe" | "pickaxe", tool: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const bot = this.opts.bot;
    if (tool !== `wooden_${family}` && tool !== "stone_pickaxe") return { ok: false, reason: `${tool} is required to harvest this resource` };
    const home = this.opts.state.home;
    if (home === null) return { ok: false, reason: "no home to craft a tool at" };

    const travel = await travelHomeAndWait(bot, home, {
      dimension: home.dimension,
      timeoutMs: TRAVEL_TIMEOUT_MS,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopped()) return { ok: false, reason: "interrupted" };
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      return { ok: false, reason: `could not reach home to craft a ${family}: ${travel.status}` };
    }

    const table = findBlockNear(bot, "crafting_table", TABLE_SCAN_RADIUS);
    if (table === null) return { ok: false, reason: "no crafting table at home" };
    // Within reach is enough; demanding the adjacent cell failed on a table
    // with no walkable neighbor. craftItem re-checks reach after the log run.
    const tableTravel = await travelAndWait(bot, table.position, {
      timeoutMs: TRAVEL_TIMEOUT_MS,
      range: 3,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return { ok: false, reason: "interrupted" };
    if (tableTravel.status !== "arrived" && tableTravel.status !== "already_there") {
      return { ok: false, reason: "could not reach the crafting table" };
    }

    // A wooden tool needs 3 planks + 2 sticks (another 2 planks); when no
    // logs or planks survive (a wiped inventory, a tool that broke in the
    // field), gather logs for them first — otherwise the craft dies here
    // and the run aborts before its search ever starts.
    // Sticks are made from planks, so plan planks for both up front: crafting
    // 3 planks and then 2 sticks from them left 1 plank short of the head.
    await syncInventory(bot, this.signals?.signal);
    if (tool === "stone_pickaxe" && countItem(bot, "cobblestone") < 3) {
      await withdrawFromHomeChest(bot, this.opts.state, this.opts.storage, "cobblestone", 3 - countItem(bot, "cobblestone"), this.opts.logger, this.signals?.signal);
      if (countItem(bot, "cobblestone") < 3) return { ok: false, reason: "need 3 cobblestone to craft a harvest-capable stone pickaxe" };
    }
    const sticksNeeded = countSticks(bot) < 2;
    const planksNeeded = (tool.startsWith("wooden_") ? 3 : 0) + (sticksNeeded ? 2 : 0);
    const logsTarget = tool.startsWith("wooden_") ? woodenToolLogTarget(countLogs(bot), countPlanks(bot), sticksNeeded)
      : Math.max(countLogs(bot), Math.ceil(Math.max(0, planksNeeded - countPlanks(bot)) / 4));
    if (countLogs(bot) < logsTarget) {
      const gathered = await this.gatherLogsForTool(logsTarget);
      if (!gathered.ok) return { ok: false, reason: gathered.reason };
      await syncInventory(bot, this.signals?.signal);
    }
    if (countPlanks(bot) < planksNeeded) {
      const planks = await craftPlanks(bot, planksNeeded, this.signals?.signal);
      if (!planks.ok) return { ok: false, reason: planks.reason };
    }
    if (sticksNeeded) {
      const sticks = await craftSticks(bot, 2, this.signals?.signal);
      if (!sticks.ok) return { ok: false, reason: sticks.reason };
    }

    const made = await craftItem(bot, tool, { craftingTable: table, signal: this.signals?.signal });
    if (!made.ok) return { ok: false, reason: made.reason };
    return { ok: true };
  }

  /**
   * Gather raw logs until at least `targetTotal` are carried — the
   * tool-craft fallback when the bot reaches the table with no planks or
   * logs. Same expanding search-and-collect mechanics as the bootstrap WOOD
   * stage; per-block collection skips sites the pathfinder cannot reach
   * instead of failing the pass.
   */
  private async gatherLogsForTool(targetTotal: number): Promise<{ ok: true } | { ok: false; reason: string }> {
    const bot = this.opts.bot;
    let have = countLogs(bot);
    // Every radius returns the nearest matches first, so without this the
    // wider rings re-offered the same unreachable logs and never reached a
    // new tree (savanna: "only 1/2 logs found nearby" after 3 minutes).
    const tried = new Set<string>();
    for (const radius of SEARCH_RADIUS_SEQUENCE) {
      if (have >= targetTotal) break;
      this.checkInterrupt();
      if (this.stopRequested) return { ok: false, reason: "interrupted" };
      // Trunk logs only, filtered inside the scan so the count is not spent
      // on the canopies of trees already felled around home.
      const positions = findBlocksNearRefined(bot, isRawLog, (position) => isHarvestableLog(bot, position) && !tried.has(`${position.x},${position.y},${position.z}`), radius, 24);
      for (const position of positions) tried.add(`${position.x},${position.y},${position.z}`);
      const targets = positions.map((position) => bot.blockAt(position)).filter((block) => block !== null);
      if (targets.length === 0) continue;

      await collectBlocks(
        bot,
        targets,
        () => countLogs(bot),
        targetTotal,
        (msg) => this.announce(msg),
        COLLECT_TIMEOUT_MS,
        (block, err) => this.opts.logger.warn({ at: block.position, err: String(err) }, "skipping unreachable log"),
      );
      have = countLogs(bot);
    }
    have = countLogs(bot);
    if (have < targetTotal) return { ok: false, reason: `only ${have}/${targetTotal} logs found nearby` };
    return { ok: true };
  }

  // --- delivery (spec 23) ---

  /** Walk home; used by every run that gathered anything. */
  private async returnHome(): Promise<{ status: string }> {
    const home = this.opts.state.home;
    if (home === null) return { status: "no_home" };
    // Below home with no pickaxe, every stair cell out is dug by hand at
    // 7.5 s per stone block: make one here first.
    const self = this.opts.bot.entity?.position;
    if (self !== undefined && self.y < home.y - 3 && !hasFamilyTool(this.opts.bot, "pickaxe")) {
      await craftPickaxeInField(this.opts.bot, this.opts.logger, this.signals?.signal).catch((err) => {
        this.opts.logger.warn({ err: String(err) }, "field craft failed before the trip home");
      });
    }
    return travelHomeAndWait(this.opts.bot, home, {
      dimension: home.dimension,
      timeoutMs: TRAVEL_TIMEOUT_MS,
      shouldAbort: this.travelAbort,
    });
  }

  // --- memory and reporting ---

  private recordSite(x: number, y: number, z: number, bare: string, dimension: string): void {
    const worldId = this.opts.state.worldId;
    if (worldId === null) return;
    this.opts.sites.register(worldId, { dimension, resource: bare, x, y, z });
  }

  /**
   * Stage 15: persist one SkillSuccess for a fully completed gather (spec
   * 20.2). The inventory delta is measured against the run's own baseline
   * (the delivered items leave the carried inventory, so the record is small
   * but honest).
   */
  private recordSuccess(
    bare: string,
    quantity: number,
    startedAt: number,
    baseline: Record<string, number>,
    data: CollectResourceData,
  ): void {
    const worldId = this.opts.state.worldId;
    if (worldId === null) return;
    const home = this.opts.state.home;
    const self = this.opts.bot.entity;
    const summary = itemsSummary(this.opts.bot);
    const delta: Record<string, number> = {};
    for (const [name, count] of Object.entries(summary)) {
      const before = baseline[name] ?? 0;
      if (count !== before) delta[name] = count - before;
    }
    const distance =
      self !== null && home !== null
        ? Math.round(Math.hypot(self.position.x - home.x, self.position.y - home.y, self.position.z - home.z))
        : -1;
    this.opts.skills.record({
      skillName: "collect_resource",
      parameters: { resource: bare, quantity },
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
      description: `Collected ${data.carried} ${resourceLabel(bare)} and delivered them to the home chest.`,
    });
  }

  private fail(
    data: CollectResourceData,
    errorCode: Extract<SkillErrorCode, "NOT_READY" | "INVALID_RESOURCE" | "TOOL_REQUIRED" | "INSUFFICIENT_MATERIALS">,
    reason: string,
  ): SkillResult<CollectResourceData> {
    this.opts.bus.emit("resource.gather.failed", { resource: data.resource, quantity: data.quantity, reason });
    this.announce(`Stuck: ${reason}.`);
    return { ok: false, status: "failed", errorCode, message: reason, retryable: true, data };
  }

  private announce(message: string): void {
    this.opts.logger.info({ message }, "resource gather status");
    if (this.opts.bot.entity === null) return;
    if (!this.chatThrottle.allow(message)) return;
    if (!gameChatBudgetAllows()) return;
    try {
      this.opts.bot.chat(message);
    } catch (err) {
      this.opts.logger.warn({ err: String(err) }, "resource gather chat failed");
    }
  }
}

/**
 * Short player-facing phrasing for the abort reasons. Expedition aborts name
 * the safe return explicitly: the run breaks off and walks home.
 */
function abortReason(abort: Abort, expedition: boolean): string {
  switch (abort.errorCode) {
    case "INVENTORY_FULL":
      return expedition ? `Inventory too tight for the trip home. Returning.` : "Inventory full — deposited what I had.";
    case "DANGER_TOO_HIGH":
      return `Health too low: ${abort.reason}.${expedition ? " Returning home." : ""}`;
    case "TOOL_REQUIRED":
      return `Tools unavailable: ${abort.reason}.`;
    case "EXPEDITION_BLOCKED":
      return abort.reason;
    case "PROTECTED_REGION":
      return abort.reason;
    default:
      return abort.reason;
  }
}

/** Logs from a remembered tree site farther than this are left to the nearby search. */
const LOG_SITE_MAX_DISTANCE = 40;

/**
 * Remembered sites to visit, nearest first. Trees grow everywhere around
 * home, so a log site far away is skipped in favour of the nearby search:
 * a wood restore crossed a lake for a site 60 blocks out and died in the
 * water (death 87, 22:33, 2026-10-05).
 */
export function knownSitesInOrder<T extends { x: number; y: number; z: number }>(sites: readonly T[], from: { x: number; y: number; z: number } | null, resource: string): T[] {
  if (from === null) return [...sites];
  const distance = (site: T) => Math.hypot(site.x - from.x, site.z - from.z);
  return [...sites]
    .filter((site) => !/_log$/.test(resource) || distance(site) <= LOG_SITE_MAX_DISTANCE)
    .sort((a, b) => distance(a) - distance(b));
}

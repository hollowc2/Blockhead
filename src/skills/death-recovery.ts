import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { Logger } from "pino";
import type { TaskSignals } from "../agent/scheduler.js";
import type { AgentState } from "../agent/state.js";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import type { DeathEventsRepository } from "../memory/deaths.js";
import type { SkillsRepository } from "../memory/skills.js";
import type { StorageRepository } from "../memory/storage.js";
import { craftItem, craftPlanks, craftSticks } from "../minecraft/crafting.js";
import { withdrawFirstOfEach, withdrawFromHomeChest } from "../minecraft/containers.js";
import { armorUp, equipCarriedArmor } from "./armor.js";
import { bareName, countItem, countPlanks, countSticks, itemsSummary } from "../minecraft/inventory.js";
import { travelAndWait, travelHomeAndWait } from "../minecraft/movement.js";
import { normalizeDimension } from "../minecraft/protection.js";
import { findBlockNear } from "../minecraft/world.js";
import { ItemPolicy, type ItemValue } from "../policy/item-policy.js";
import { HOSTILE_MOB_NAMES, isDroppedItemEntity, isMobEntity } from "../policy/combat.js";
import { Vec3 } from "vec3";
import { distanceFromHome, hasUsableFamilyTool } from "./expedition.js";
import { sleep, type SkillResult } from "./skill-library.js";

/**
 * Phase 10: deterministic death recovery (spec section 26).
 *
 * Runs as the executor of an EMERGENCY-priority `death_recovery` task, so it
 * temporarily outranks foreground and background work — drops are
 * time-sensitive. Flow: wait for the respawned body, verify the site is in
 * the current dimension, travel there, sweep the dropped items in
 * value-aware order (spec 26.1: critical -> valuable -> useful -> everything
 * else), record the outcome (recovered or an explicit failure reason), then
 * re-equip essential tools and return to useful operation.
 */

// --- deterministic policy constants ---

/** How long to wait for the respawned body before giving up. */
const SPAWN_WAIT_TIMEOUT_MS = 30_000;
/** Poll cadence while waiting for the respawned body. */
const SPAWN_POLL_MS = 500;
/** Wall-clock budget for one trip to the death site. */
const RECOVERY_TRAVEL_TIMEOUT_MS = 180_000;
/** Wall-clock budget for the whole pickup sweep (drops despawn after ~5 min). */
const RECOVERY_TOTAL_TIMEOUT_MS = 300_000;
/** Blocks around the recorded death site that drops are scanned within. */
const RECOVERY_SCAN_RADIUS = 16;
/** Wall-clock budget for one walk-to-a-drop leg. */
const PICKUP_MOVE_TIMEOUT_MS = 20_000;
/** Grace period after arriving at a drop for the server to complete the pickup. */
const PICKUP_GRACE_MS = 700;
/** Health at or below which the sweep breaks off (basic survival, spec 26). */
const RECOVERY_MIN_HEALTH = 8;
/** A hostile mob within this many blocks of the site makes recovery too dangerous. */
const DANGER_PROXIMITY = 4;
/**
 * An archer this close to the death site covers it: the trip in is walked
 * under fire, which is how the bot died a second time to the skeleton that
 * killed it.
 */
const RANGED_GUARD_RADIUS = 16;
/**
 * A creeper only matters near the drops: one wandering 12 blocks off ended
 * a recovery at once and the iron kit despawned (2026-10-28 18:40).
 */
const CREEPER_GUARD_RADIUS = 8;
/** Dropped items despawn this long after the death. */
const DROP_DESPAWN_MS = 5 * 60_000;
/** Stop waiting this long before the despawn: the walk and the sweep need the time. */
const DESPAWN_MARGIN_MS = 45_000;
/** Poll cadence while waiting for a guarded site to clear. */
const GUARD_POLL_MS = 2_000;
/** Hostile mobs that shoot from range (drowned throw tridents). */
const RANGED_MOB_NAMES: ReadonlySet<string> = new Set(["skeleton", "stray", "bogged", "pillager", "witch", "blaze", "ghast", "drowned"]);
/**
 * This many hostiles of any kind around the site make it a nest: one zombie
 * is the site scan's job, but a pack of six plus creepers killed the bot
 * again on the way in (2026-10-04 19:17).
 */
const CROWD_GUARD_COUNT = 3;
/** Wall-clock budget for the post-recovery trip home. */
const GO_HOME_TIMEOUT_MS = 120_000;
/** Scan radius when looking for an already-placed crafting table. */
const TABLE_SCAN_RADIUS = 12;

/** Explicit failure reasons recorded on the death event (spec 26). */
type RecoveryFailure =
  | "timeout"
  | "too_dangerous"
  | "died_again"
  | "items_despawned"
  | "path_unreachable"
  | "wrong_dimension"
  | "inventory_full"
  | "not_ready";

export interface DeathRecoveryOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  bus: EventBus;
  storage: StorageRepository;
  deaths: DeathEventsRepository;
  skills: SkillsRepository;
  logger: Logger;
}

/** Task parameters for a `death_recovery` task (persisted, survives restarts). */
export interface DeathRecoveryParams {
  deathId: number;
  dimension: string;
  x: number;
  y: number;
  z: number;
  /** The mob that killed the bot, when known. */
  killer?: string;
}

export interface DeathRecoveryData {
  deathId: number;
  dropsFound: number;
  /** Item name -> count actually picked up from the death site. */
  pickedUp: Record<string, number>;
  /** Names of drops the sweep could not recover. */
  leftBehind: string[];
  failureReason: RecoveryFailure | null;
  recovered: boolean;
  durationMs: number;
  returnedHome: boolean;
  equipmentRebuilt: boolean;
}

/**
 * Deterministic death-recovery skill. One run at a time (mirrors the other
 * runners' `isRunning` guard); executes the spec 26 workflow.
 */
export class DeathRecoveryRunner {
  private readonly policy: ItemPolicy;
  private running = false;

  constructor(private readonly opts: DeathRecoveryOptions) {
    this.policy = new ItemPolicy(opts.config.items ?? {});
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Recover the drops of one recorded death. Resolves when the attempt ends. */
  async run(params: DeathRecoveryParams, signals: TaskSignals): Promise<SkillResult<DeathRecoveryData>> {
    if (this.running) {
      return {
        ok: false,
        status: "blocked",
        errorCode: "ALREADY_RUNNING",
        message: "death recovery already running",
        retryable: false,
      };
    }
    this.running = true;
    try {
      return await this.execute(params, signals);
    } finally {
      this.running = false;
    }
  }

  private async execute(params: DeathRecoveryParams, signals: TaskSignals): Promise<SkillResult<DeathRecoveryData>> {
    const bot = this.opts.bot;
    const logger = this.opts.logger;
    const startedAt = Date.now();
    // Inventory at run start (just after respawn) — the skill-success
    // starting conditions and the base the recovery outcome is measured from.
    const baseline = itemsSummary(bot);
    const data: DeathRecoveryData = {
      deathId: params.deathId,
      dropsFound: 0,
      pickedUp: {},
      leftBehind: [],
      failureReason: null,
      recovered: false,
      durationMs: 0,
      returnedHome: false,
      equipmentRebuilt: false,
    };

    // 1. The respawned body must exist (covers boot-rehydrated tasks too).
    if (!(await this.waitForSpawn())) {
      if (!signals.checkpoint()) {
        return this.finish(params, data, signals, baseline, null, true, startedAt);
      }
      return this.finish(params, data, signals, baseline, "not_ready", false, startedAt);
    }
    if (!signals.checkpoint()) {
      return this.finish(params, data, signals, baseline, null, true, startedAt);
    }

    // 2. Feasibility: the site must be reachable in the current dimension.
    const currentDimension = normalizeDimension(bot.game.dimension ?? "");
    const deathDimension = normalizeDimension(params.dimension);
    if (currentDimension !== deathDimension) {
      logger.warn({ deathDimension, currentDimension }, "death site in another dimension; recovery not feasible");
      return this.finish(params, data, signals, baseline, "wrong_dimension", false, startedAt);
    }

    // 3. Travel to the site. Recovery deliberately skips the expedition
    //    supply checks: drops are time-sensitive, and a direct trip needs no
    //    tools. The emergency priority already outranks ordinary work.
    //    The trip breaks off when the site turns out to be guarded or the bot
    //    is hurt on the way: dying again there loses the respawn kit too.
    // A site near another recent death is a proven death trap: a recovery
    // trip back into the caves at 9,48,6 died there twice in four minutes
    // (deaths 85, 86 at 20:36 and 20:40, 2026-10-05).
    const worldId = this.opts.state.worldId;
    const covered = underCover((x, y, z) => bot.blockAt(new Vec3(x, y, z)), params);
    const earlier = worldId === null ? null : recentDeathNearby(this.opts.deaths.list(worldId, 10), params, Date.now(), covered);
    const precious = carriesPreciousGear(this.opts.deaths.get(params.deathId)?.inventory ?? {});
    if (earlier !== null && precious) {
      logger.warn({ deathId: params.deathId, earlierDeathId: earlier.id }, "death site is near another recent death, but diamond gear lies there; going back");
    }
    if (earlier !== null && !precious) {
      logger.warn({ deathId: params.deathId, earlierDeathId: earlier.id, underCover: covered }, "death site is near another recent death; not going back");
      return this.finish(params, data, signals, baseline, "too_dangerous", false, startedAt);
    }
    const flooded = floodedSite((x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null, params);
    if (flooded !== null) {
      logger.warn({ deathId: params.deathId, flooded }, "death site is flooded; not going back");
      return this.finish(params, data, signals, baseline, "too_dangerous", false, startedAt);
    }
    const homeY = this.opts.state.home?.y ?? null;
    if (deepSiteWithoutPickaxe(params.y, homeY, bot.inventory.items().map((item) => item.name))) {
      await this.armPickaxeForDeepRecovery(signals);
      if (!signals.checkpoint()) return this.finish(params, data, signals, baseline, null, true, startedAt);
    }
    if (deepSiteWithoutPickaxe(params.y, homeY, bot.inventory.items().map((item) => item.name))) {
      logger.warn({ deathId: params.deathId, siteY: params.y, homeY }, "death site is deep and no pickaxe is carried; not going down");
      return this.finish(params, data, signals, baseline, "path_unreachable", false, startedAt);
    }

    // A guarded site is waited out, not abandoned: drops last five minutes,
    // and giving up on the first creeper or skeleton in sight lost two full
    // kits in an hour, iron chestplate and shield included (2026-10-28).
    const diedAt = Date.parse(this.opts.deaths.get(params.deathId)?.createdAt ?? "");
    const giveUpAt = (Number.isFinite(diedAt) ? diedAt : startedAt) + DROP_DESPAWN_MS - DESPAWN_MARGIN_MS;
    for (;;) {
      let guarded: string | null = null;
      const travel = await travelAndWait(bot, { x: params.x, y: params.y, z: params.z }, {
        timeoutMs: RECOVERY_TRAVEL_TIMEOUT_MS,
        shouldAbort: () => {
          if (!signals.checkpoint()) return true;
          guarded = deathSiteDanger(bot.health, params, Object.values(bot.entities), params.killer);
          return guarded !== null;
        },
      });
      // 4. A hostile mob camped on the drops is the textbook "too dangerous".
      const arrived = guarded === null && (travel.status === "arrived" || travel.status === "already_there"
        || (travel.status !== "aborted" && atDeathSite(bot.entity?.position ?? null, params)));
      if (arrived && this.hostileMobNear(bot, DANGER_PROXIMITY)) guarded = "hostile mob at the drops";
      if (guarded === null) {
        if (travel.status === "aborted") {
          return this.finish(params, data, signals, baseline, null, true, startedAt);
        }
        if (!arrived) {
          const failure: RecoveryFailure =
            travel.status === "timed_out" ? "timeout" : travel.status === "wrong_dimension" ? "wrong_dimension" : "path_unreachable";
          return this.finish(params, data, signals, baseline, failure, false, startedAt);
        }
        break;
      }
      if (atGuardedSite(bot.entity?.position ?? null, params)) {
        logger.warn({ reason: guarded }, "death site is guarded and the bot is already in it; leaving");
        return this.finish(params, data, signals, baseline, "too_dangerous", false, startedAt);
      }
      logger.warn({ reason: guarded, secondsLeft: Math.round((giveUpAt - Date.now()) / 1000) }, "death site is guarded; waiting for it to clear");
      const waited = await waitForClearSite(
        () => deathSiteDanger(bot.health, params, Object.values(bot.entities), params.killer) ?? (this.hostileMobNear(bot, DANGER_PROXIMITY) ? "hostile mob at the drops" : null),
        giveUpAt,
        () => signals.checkpoint(),
      );
      if (waited === "interrupted") return this.finish(params, data, signals, baseline, null, true, startedAt);
      if (waited === "expired") {
        logger.warn({ reason: guarded }, "death site stayed guarded until the drops were due to despawn");
        return this.finish(params, data, signals, baseline, "too_dangerous", false, startedAt);
      }
      logger.info("death site cleared; going back for the drops");
    }

    // 5. Scan the site and order the drops by item value (spec 26.1).
    const drops = this.dropsNear(bot, params, RECOVERY_SCAN_RADIUS);
    data.dropsFound = drops.length;
    drops.sort((a, b) => this.dropOrder(a, b, bot));

    // 6. Sweep in value order with an overall deadline and survival gates.
    const resolved = new Set<number>();
    const deadline = Date.now() + RECOVERY_TOTAL_TIMEOUT_MS;
    let failure: RecoveryFailure | null = null;
    let triedEquipArmor = false;
    for (const drop of drops) {
      if (Date.now() > deadline) {
        failure = "timeout";
        break;
      }
      if (!signals.checkpoint()) {
        return this.finish(params, data, signals, baseline, null, true, startedAt);
      }
      if (bot.health <= 0) {
        failure = "died_again";
        break;
      }
      if (bot.health < RECOVERY_MIN_HEALTH) {
        failure = "too_dangerous";
        break;
      }
      if (bot.inventory.emptySlotCount() === 0) {
        if (!triedEquipArmor) {
          triedEquipArmor = true;
          await equipCarriedArmor(bot, logger, signals.signal);
        }
        if (bot.inventory.emptySlotCount() === 0) {
          const dropName = drop.getDroppedItem()?.name;
          const canStack = dropName !== undefined && bot.inventory.items().some((item) => bareName(item.name) === bareName(dropName) && item.count < item.stackSize);
          if (!canStack) {
            failure = "inventory_full";
            break;
          }
        }
      }
      const gained = await this.tryPickup(bot, drop, signals);
      if (gained !== null) {
        resolved.add(drop.id);
        data.pickedUp[gained] = (data.pickedUp[gained] ?? 0) + 1;
      }
    }
    data.leftBehind = [
      ...new Set(
        drops
          .filter((drop) => !resolved.has(drop.id))
          .map((drop) => bareName(drop.getDroppedItem()?.name ?? "item")),
      ),
    ];

    return this.finish(params, data, signals, baseline, failure, false, startedAt);
  }

  /**
   * Settle the record, persist the outcome, re-equip, and return a skill
   * result. Called from every exit path so no started recovery is left
   * unmarked in the death_events table.
   */
  private async finish(
    params: DeathRecoveryParams,
    data: DeathRecoveryData,
    signals: TaskSignals,
    baseline: Record<string, number>,
    failure: RecoveryFailure | null,
    interrupted: boolean,
    startedAt: number,
  ): Promise<SkillResult<DeathRecoveryData>> {
    const bot = this.opts.bot;
    const logger = this.opts.logger;
    data.durationMs = Date.now() - startedAt;
    data.failureReason = failure;

    if (!interrupted) {
      // Outcome derivation: a sweep that never found drops means the items
      // were gone (despawned or taken); a sweep that found drops but gained
      // nothing means none of them were reachable.
      if (failure === null && data.dropsFound === 0) failure = "items_despawned";
      if (failure === null && data.dropsFound > 0 && Object.keys(data.pickedUp).length === 0) {
        failure = "path_unreachable";
      }
      data.failureReason = failure;
      data.recovered = failure === null;

      // Only first write wins: a newer death may have superseded this record
      // while the attempt was in flight. A skipped death (nothing worth
      // carrying) is also terminal — a stray run must not overwrite it.
      const record = this.opts.deaths.get(params.deathId);
      if (
        record !== null &&
        !record.recovered &&
        record.recoveryFailedReason === null &&
        record.recoverySkippedReason === null
      ) {
        if (data.recovered) this.opts.deaths.markRecovered(params.deathId);
        else this.opts.deaths.markFailed(params.deathId, failure ?? "interrupted");
      }
    }

    // Post-attempt: return home and rebuild essential equipment, unless the
    // task was interrupted (the pause keeps this run resumable).
    if (!interrupted) {
      data.returnedHome = await this.returnHome(signals);
      data.equipmentRebuilt = await this.ensureEssentialEquipment(signals);
    }

    const total = Object.values(data.pickedUp).reduce((sum, count) => sum + count, 0);
    const summary = data.recovered
      ? `Recovered ${total} items from the death site.`
      : total > 0
        ? `Partially recovered ${total} items (${failure ?? "interrupted"}).`
        : `No items recovered: ${failure ?? "interrupted"}.`;
    logger.info({ ...data, deathId: params.deathId }, "death recovery finished");
    this.opts.state.addEvent(`death recovery ${data.recovered ? "succeeded" : `failed (${failure ?? "interrupted"})`}`);
    this.opts.bus.emit("death.recovery.completed", {
      deathId: params.deathId,
      recovered: data.recovered,
      failureReason: failure,
      pickedUp: data.pickedUp,
      dropsFound: data.dropsFound,
      durationMs: data.durationMs,
    });

    if (data.recovered) {
      this.opts.skills.record({
        skillName: "death_recovery",
        parameters: {
          deathId: params.deathId,
          dimension: normalizeDimension(params.dimension),
          x: params.x,
          y: params.y,
          z: params.z,
        },
        startingConditions: {
          biomeOrRegion: normalizeDimension(bot.game.dimension ?? ""),
          inventorySummary: baseline,
          homeDistance: distanceFromHome(bot, this.opts.state.home),
          timeOfDay: bot.time.isDay ? "day" : "night",
        },
        outcome: {
          durationMs: data.durationMs,
          interruptions: 0,
          finalInventoryDelta: data.pickedUp,
        },
        description: summary,
      });
    }

    const status = interrupted ? "interrupted" : data.recovered ? "completed" : "failed";
    return {
      ok: data.recovered,
      status,
      data,
      errorCode: interrupted ? undefined : this.errorCodeFor(failure),
      message: interrupted
        ? "death recovery interrupted"
        : data.recovered
          ? `Recovered ${total} items from the death site`
          : total > 0
            ? `Partially recovered ${total} items (${failure ?? "unknown"})`
            : `No items recovered: ${failure ?? "unknown"}`,
      retryable:
        !interrupted && !data.recovered && (failure === "timeout" || failure === "path_unreachable"),
    };
  }

  // --- primitives ---

  /** Wait for the respawned body; false when it never appears in time. */
  private async waitForSpawn(): Promise<boolean> {
    const bot = this.opts.bot;
    const deadline = Date.now() + SPAWN_WAIT_TIMEOUT_MS;
    while (bot.entity === null || bot.health <= 0) {
      if (Date.now() > deadline) return false;
      await sleep(SPAWN_POLL_MS);
    }
    return true;
  }

  /** Dropped-item entities within `radius` of the recorded site. */
  private dropsNear(bot: Bot, site: { x: number; y: number; z: number }, radius: number): Entity[] {
    const siteVec = new Vec3(site.x, site.y, site.z);
    const drops: Entity[] = [];
    for (const entity of Object.values(bot.entities)) {
      if (!isDroppedItemEntity(entity) || entity.getDroppedItem() === null) continue;
      if (entity.position.distanceTo(siteVec) > radius) continue;
      drops.push(entity);
    }
    return drops;
  }

  /** Value rank first, then nearest first (deterministic tiebreak). */
  private dropOrder(a: Entity, b: Entity, bot: Bot): number {
    const rankA = this.valueRankOf(a);
    const rankB = this.valueRankOf(b);
    if (rankA !== rankB) return rankA - rankB;
    const self = bot.entity;
    if (self === null) return 0;
    return self.position.distanceTo(a.position) - self.position.distanceTo(b.position);
  }

  private valueRankOf(drop: Entity): number {
    const item = drop.getDroppedItem();
    if (item === null) return this.policy.rank("common");
    const value: ItemValue = this.policy.classify(item.name, {
      enchants: item.enchants,
      customName: item.customName,
    });
    return this.policy.rank(value);
  }

  /**
   * Walk onto a drop and wait for the server to hand it over. Returns the
   * item name on success, null when the drop vanished or was unreachable.
   */
  private async tryPickup(bot: Bot, drop: Entity, signals: TaskSignals): Promise<string | null> {
    const item = drop.getDroppedItem();
    if (item === null) return null;
    const name = bareName(item.name);
    const before = countItem(bot, name);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (drop.isValid === false || bot.entities[drop.id] === undefined) break;
      const target = bot.entities[drop.id] ?? drop;
      const moved = await travelAndWait(bot, target.position, {
        timeoutMs: PICKUP_MOVE_TIMEOUT_MS,
        range: 1,
        shouldAbort: () => !signals.checkpoint(),
      });
      if (moved.status === "aborted") return null;
      if (moved.status !== "arrived" && moved.status !== "already_there") return null;
      await sleep(PICKUP_GRACE_MS);
      const after = countItem(bot, name);
      if (after > before) return name;
      // The drop may have drifted (water/lava); one more path onto its
      // current spot before giving up on it.
    }
    return null;
  }

  /** A hostile mob within `radius` of the bot (the site). */
  private hostileMobNear(bot: Bot, radius: number): boolean {
    const self = bot.entity;
    if (self === null) return false;
    for (const entity of Object.values(bot.entities)) {
      if (!isMobEntity(entity) || !HOSTILE_MOB_NAMES.has(entity.name ?? "")) continue;
      if (self.position.distanceTo(entity.position) <= radius) return true;
    }
    return false;
  }

  /** Walk home when the bot is in the home dimension (best-effort). */
  private async returnHome(signals: TaskSignals): Promise<boolean> {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    if (home === null || normalizeDimension(bot.game.dimension ?? "") !== home.dimension) return false;
    const trip = await travelHomeAndWait(bot, home, {
      timeoutMs: GO_HOME_TIMEOUT_MS,
      shouldAbort: () => !signals.checkpoint(),
    });
    return trip.status === "arrived" || trip.status === "already_there";
  }

  /**
   * Rebuild essential equipment (spec 26: "rebuild essential equipment if
   * needed"): a usable axe and pickaxe must exist for ordinary work to
   * resume. Home-chest spares first, then a stone-tool craft when the
   * ingredients and a table are already at hand. Best-effort — returning to
   * operation never blocks on this.
   */
  private async ensureEssentialEquipment(signals: TaskSignals): Promise<boolean> {
    const bot = this.opts.bot;
    // Whatever leather survived the death goes on first.
    await armorUp(bot, this.opts.logger, signals.signal).catch((err) => {
      if (signals.signal.aborted) throw err;
    });
    const missing = (["axe", "pickaxe"] as const).filter((family) => !hasUsableFamilyTool(bot, family));
    if (missing.length === 0) return true;
    // One chest visit for both families, taking only spares it holds.
    await withdrawFirstOfEach(bot, this.opts.state, this.opts.storage, missing.map((family) => SPARE_TOOLS[family]), this.opts.logger, signals.signal);
    for (const family of missing) {
      if (!hasUsableFamilyTool(bot, family)) await this.craftTool(family, signals);
    }
    return hasUsableFamilyTool(bot, "axe") && hasUsableFamilyTool(bot, "pickaxe");
  }

  private async craftTool(family: "axe" | "pickaxe", signals: TaskSignals): Promise<void> {
    const bot = this.opts.bot;
    // Craft fallback: only when the ingredients and a table already exist.
    if (countItem(bot, "cobblestone") < 3 || countItem(bot, "stick") < 2) return;
    const table = findBlockNear(bot, "crafting_table", TABLE_SCAN_RADIUS);
    if (table === null) return;
    await craftItem(bot, family === "axe" ? "stone_axe" : "stone_pickaxe", { craftingTable: table, signal: signals.signal });
  }

  /**
   * Before aborting a deep recovery bare-handed right after respawning at
   * home, grab a spare pickaxe or craft a stone/wooden one from home stock.
   */
  private async armPickaxeForDeepRecovery(signals: TaskSignals): Promise<void> {
    const bot = this.opts.bot;
    const home = this.opts.state.home;
    const dist = distanceFromHome(bot, home);
    if (dist !== null && dist > 24) return;
    try {
      await withdrawFirstOfEach(bot, this.opts.state, this.opts.storage, [SPARE_TOOLS.pickaxe], this.opts.logger, signals.signal);
      if (hasUsableFamilyTool(bot, "pickaxe")) {
        this.opts.logger.info("armed spare pickaxe from home chest for deep death recovery");
        return;
      }
      const table = findBlockNear(bot, "crafting_table", TABLE_SCAN_RADIUS);
      if (table === null) return;

      const stock: Record<string, number> = {};
      for (const item of bot.inventory.items()) {
        const name = bareName(item.name);
        stock[name] = (stock[name] ?? 0) + item.count;
      }
      const worldId = this.opts.state.worldId;
      if (worldId !== null) {
        for (const chest of this.opts.storage.list(worldId)) {
          if (home !== null && chest.dimension !== home.dimension) continue;
          for (const [name, count] of Object.entries(chest.lastContents ?? {})) {
            const bare = bareName(name);
            stock[bare] = (stock[bare] ?? 0) + count;
          }
        }
      }
      const plan = deepRecoveryPickaxePlan(stock);
      if (plan.craft === null) return;

      for (const { item, count } of plan.withdraw) {
        if (signals.signal.aborted) return;
        const need = count - countItem(bot, item);
        if (need > 0) {
          await withdrawFromHomeChest(bot, this.opts.state, this.opts.storage, item, need, this.opts.logger, signals.signal);
        }
      }
      const needPlanks = (countSticks(bot) < 2 ? 2 : 0) + (plan.craft === "stone_pickaxe" ? 0 : 3);
      if (needPlanks > 0 && countPlanks(bot) < needPlanks) {
        await craftPlanks(bot, needPlanks, signals.signal);
      }
      if (countSticks(bot) < 2 && countPlanks(bot) >= 2) {
        await craftSticks(bot, 2, signals.signal);
      }
      const target = countItem(bot, "cobblestone") >= 3 && countSticks(bot) >= 2
        ? "stone_pickaxe"
        : countPlanks(bot) >= 3 && countSticks(bot) >= 2
          ? "wooden_pickaxe"
          : null;
      if (target !== null) {
        await craftItem(bot, target, { craftingTable: table, signal: signals.signal });
      }
      if (hasUsableFamilyTool(bot, "pickaxe")) {
        this.opts.logger.info({ pickaxe: target }, "crafted pickaxe at home for deep death recovery");
      }
    } catch (err) {
      if (signals.signal.aborted) throw err;
      this.opts.logger.warn({ err: String(err) }, "failed to arm pickaxe for deep death recovery");
    }
  }

  private errorCodeFor(failure: RecoveryFailure | null): string | undefined {
    switch (failure) {
      case "timeout":
        return "TIMEOUT";
      case "too_dangerous":
      case "died_again":
        return "DANGER_TOO_HIGH";
      case "items_despawned":
        return "ITEMS_DESPAWNED";
      case "path_unreachable":
        return "PATH_UNREACHABLE";
      case "wrong_dimension":
        return "WRONG_DIMENSION";
      case "inventory_full":
        return "INVENTORY_FULL";
      case "not_ready":
        return "NOT_READY";
      case null:
        return undefined;
    }
  }
}

/** Spare tools taken from the home chest after a death, best first. */
const SPARE_TOOLS = {
  axe: ["iron_axe", "stone_axe", "wooden_axe"],
  pickaxe: ["iron_pickaxe", "stone_pickaxe", "wooden_pickaxe"],
} as const;

/**
 * Why a death site is flooded, or null: water at the body or the head, or
 * lava close by. The bot can neither fight nor wall in while swimming, and
 * drops drift: a recovery into a cave of water and lava at 51,47,-90 picked
 * up a raw copper and some wheat and died there to the same skeletons
 * (deaths 544, 545, 2026-12-11).
 */
export function floodedSite(name: (x: number, y: number, z: number) => string | null, site: { x: number; y: number; z: number }): string | null {
  const x = Math.floor(site.x), y = Math.floor(site.y), z = Math.floor(site.z);
  for (const dy of [0, 1]) if (/water|bubble_column/.test(name(x, y + dy, z) ?? "")) return `water at ${x},${y + dy},${z}`;
  for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) {
    if (/lava/.test(name(x + dx, y + dy, z + dz) ?? "")) return `lava at ${x + dx},${y + dy},${z + dz}`;
  }
  return null;
}

/**
 * Drops worth the risk of a trap site: diamonds, or diamond or netherite gear. Death 693
 * (2026-12-16 09:24) was 16 blocks from one 105 minutes earlier, under an
 * overhang; the trap rule skipped it and the portal's first diamond
 * pickaxe, an iron pickaxe and the bucket despawned. The guard checks on the
 * way still keep the bot out of a camped site.
 */
export function carriesPreciousGear(inventory: Readonly<Record<string, number>>): boolean {
  return Object.entries(inventory).some(([name, count]) => count > 0 && /^(diamond|netherite_ingot|(diamond|netherite)_(pickaxe|axe|sword|shovel|helmet|chestplate|leggings|boots))$/.test(name));
}

/** A site this far below home is a dig down, not a walk. */
const DEEP_SITE_DEPTH = 20;

/**
 * True when the site lies DEEP_SITE_DEPTH or more below home and no pickaxe
 * is carried. A respawned bot carries nothing: it dug down by hand, the
 * drops despawned on the way, and it was left deep underground at night
 * with no tools (deaths 687 at y=16 and 688 at y=-36, 2026-12-16: both
 * path_unreachable after four minutes; at 04:45 it was hand-digging a
 * staircase up from y=11).
 */
export function deepSiteWithoutPickaxe(siteY: number, homeY: number | null, carried: readonly string[]): boolean {
  if (homeY === null || homeY - siteY < DEEP_SITE_DEPTH) return false;
  return !carried.some((name) => name.endsWith("_pickaxe"));
}

/**
 * Plan what materials to withdraw from home stock to craft a recovery pickaxe
 * (stone first when cobblestone is stocked, wooden otherwise) so a freshly
 * respawned bot does not give up on deep diamond/gear recoveries bare-handed.
 */
export function deepRecoveryPickaxePlan(stock: Readonly<Record<string, number>>): {
  withdraw: Array<{ item: string; count: number }>;
  craft: "stone_pickaxe" | "wooden_pickaxe" | null;
} {
  const haveCobble = stock.cobblestone ?? 0;
  const haveSticks = stock.stick ?? 0;
  const plankEntries = Object.entries(stock).filter(([name, count]) => count > 0 && name.endsWith("_planks")).sort((a, b) => b[1] - a[1]);
  const logEntries = Object.entries(stock).filter(([name, count]) => count > 0 && name.endsWith("_log")).sort((a, b) => b[1] - a[1]);
  const totalPlanks = plankEntries.reduce((sum, [, count]) => sum + count, 0);
  const totalLogs = logEntries.reduce((sum, [, count]) => sum + count, 0);
  const totalPlankEquiv = totalPlanks + totalLogs * 4;

  const needPlanksForSticks = haveSticks >= 2 ? 0 : 2;
  let craft: "stone_pickaxe" | "wooden_pickaxe" | null = null;
  let needPlanks = 0;
  const withdraw: Array<{ item: string; count: number }> = [];

  if (haveCobble >= 3 && (haveSticks >= 2 || totalPlankEquiv >= needPlanksForSticks)) {
    craft = "stone_pickaxe";
    withdraw.push({ item: "cobblestone", count: 3 });
    needPlanks = needPlanksForSticks;
  } else if (totalPlankEquiv >= needPlanksForSticks + 3) {
    craft = "wooden_pickaxe";
    needPlanks = needPlanksForSticks + 3;
  } else {
    return { withdraw: [], craft: null };
  }

  if (haveSticks >= 2) {
    withdraw.push({ item: "stick", count: 2 });
  }
  let remainingPlanks = needPlanks;
  for (const [name, count] of plankEntries) {
    if (remainingPlanks <= 0) break;
    const take = Math.min(count, remainingPlanks);
    withdraw.push({ item: name, count: take });
    remainingPlanks -= take;
  }
  for (const [name, count] of logEntries) {
    if (remainingPlanks <= 0) break;
    const take = Math.min(count, Math.ceil(remainingPlanks / 4));
    withdraw.push({ item: name, count: take });
    remainingPlanks -= take * 4;
  }

  return { withdraw, craft };
}

/**
 * Close enough to the drops to pick them up whatever the trip reported.
 * The trip down a mineshaft to death 686 "failed" on place errors with the
 * bot one block from the site, and recovery walked home past the iron
 * helmet and shield (2026-12-15 23:06).
 */
const AT_SITE_RADIUS = 4;

/** True when the bot stands within AT_SITE_RADIUS of the death site. */
export function atDeathSite(self: { x: number; y: number; z: number } | null, site: { x: number; y: number; z: number }): boolean {
  if (self === null) return false;
  return Math.hypot(self.x - site.x, self.y - site.y, self.z - site.z) <= AT_SITE_RADIUS;
}

/** Within this distance of a guarded site the bot leaves instead of waiting. */
const GUARDED_SITE_LEAVE_RADIUS = 24;

/**
 * True when the bot is already at a guarded death site. Waiting it out is for
 * a bot watching from afar: a recovery resumed after a fight in the cave at
 * -35,3,-88 waited among the skeletons and creeper there, and the creeper
 * killed it again (deaths 533, 534, 2026-12-10).
 */
export function atGuardedSite(self: { x: number; y: number; z: number } | null, site: { x: number; y: number; z: number }): boolean {
  if (self === null) return false;
  return Math.hypot(self.x - site.x, self.y - site.y, self.z - site.z) <= GUARDED_SITE_LEAVE_RADIUS;
}

/** Another death this close to a site makes the site a trap... */
const DEATH_TRAP_RADIUS = 24;
/** ...when it was this recent: the same fight, still going on. */
const DEATH_TRAP_FIGHT_MS = 20 * 60_000;
/**
 * ...or this recent, for a site under cover. Caves stay full: the trap at
 * 9,48,6 (2026-10-05) killed an hour after the first death there. On the
 * surface two hours was far too long: home is where most deaths happen, so
 * a death 19 blocks from the door in the morning was written off for one 90
 * minutes earlier, and a full iron kit with shield despawned (deaths 676,
 * 677, 2026-12-15); 11 of 17 recoveries that day were skipped this way. The
 * guard checks on the way still keep the bot out of a camped site.
 */
const DEATH_TRAP_CAVE_MS = 2 * 60 * 60_000;
/** Blocks above a site checked for a roof. */
const ROOF_SCAN = 48;

/**
 * An earlier death (not `site` itself) within DEATH_TRAP_RADIUS of the site,
 * in the last DEATH_TRAP_FIGHT_MS or, for a site `underCover`, the last
 * DEATH_TRAP_CAVE_MS; or null.
 */
export function recentDeathNearby(
  deaths: readonly { id: number; x: number; y: number; z: number; createdAt: string }[],
  site: { deathId: number; x: number; y: number; z: number },
  now: number,
  underCover = true,
): { id: number } | null {
  const window = underCover ? DEATH_TRAP_CAVE_MS : DEATH_TRAP_FIGHT_MS;
  for (const death of deaths) {
    if (death.id === site.deathId || death.id > site.deathId) continue;
    if (now - Date.parse(death.createdAt) > window) continue;
    if (Math.hypot(death.x - site.x, death.y - site.y, death.z - site.z) <= DEATH_TRAP_RADIUS) return { id: death.id };
  }
  return null;
}

/**
 * Blocks that make no cave roof: the bot's own builds and trees. Death 681
 * (2026-12-15) was under the plank roof of the base at home, read as a
 * cave, and an iron chestplate and shield were left to despawn.
 */
const BUILT_ROOF = /planks|cobblestone|_slab$|_stairs$|glass|_wool$|bricks|_door$|_fence|_bed$|torch|chest$|crafting_table|furnace|_log$|_wood$|_leaves$/;

/**
 * True unless the site sees the sky: a natural solid block within ROOF_SCAN
 * above it (not leaves, logs or anything built), or an unloaded block
 * (unknown counts as a cave).
 */
export function underCover(
  block: (x: number, y: number, z: number) => { name: string; boundingBox: string } | null,
  site: { x: number; y: number; z: number },
): boolean {
  const x = Math.floor(site.x), y = Math.floor(site.y), z = Math.floor(site.z);
  for (let dy = 2; dy <= ROOF_SCAN; dy++) {
    const above = block(x, y + dy, z);
    if (above === null) return true;
    if (above.boundingBox === "block" && !BUILT_ROOF.test(above.name)) return true;
  }
  return false;
}

/**
 * Poll `danger` until it clears ("clear"), `giveUpAt` passes ("expired"), or
 * the task is paused ("interrupted"). The bot holds where it is meanwhile;
 * the self-defense reflex preempts the task if the guard comes for it.
 */
export async function waitForClearSite(
  danger: () => string | null,
  giveUpAt: number,
  checkpoint: () => boolean,
  pause: (ms: number) => Promise<void> = sleep,
  now: () => number = Date.now,
): Promise<"clear" | "expired" | "interrupted"> {
  let clearSince: number | null = null;
  for (;;) {
    if (!checkpoint()) return "interrupted";
    if (danger() === null) {
      clearSince ??= now();
      if (now() - clearSince >= SITE_CLEAR_HOLD_MS) return "clear";
    } else {
      clearSince = null;
    }
    if (now() >= giveUpAt) return "expired";
    await pause(GUARD_POLL_MS);
  }
}

/**
 * How long a guarded site must stay clear before the bot goes back. Mobs in
 * a cave drift in and out of the guard radius: a site read "3 hostiles", then
 * clear two seconds later, and the bot walked back into the pit and died to
 * the same zombies (deaths 536, 537, 2026-12-10).
 */
const SITE_CLEAR_HOLD_MS = 20_000;

/**
 * Why walking to the death site is too dangerous right now, or null: the bot
 * is below the recovery health floor, or an archer stands within range of the
 * site.
 */
export function deathSiteDanger(
  health: number,
  site: { x: number; y: number; z: number },
  entities: ReadonlyArray<{ type?: string | null; name?: string | null; position: { x: number; y: number; z: number } }>,
  killer?: string | null,
): string | null {
  if (health < RECOVERY_MIN_HEALTH) return `health ${health} is below ${RECOVERY_MIN_HEALTH}`;
  let crowd = 0;
  for (const entity of entities) {
    if (!isMobEntity(entity) || !HOSTILE_MOB_NAMES.has(entity.name ?? "")) continue;
    const distance = Math.hypot(entity.position.x - site.x, entity.position.y - site.y, entity.position.z - site.z);
    if (distance > RANGED_GUARD_RADIUS) continue;
    // The killer still at the site kills again: on 2026-12-01 a respawned,
    // unarmed bot walked 60 blocks back down to the zombie that had just
    // killed it in a cave and died there 48 seconds after the first death.
    if (killer != null && entity.name === killer) return `the ${killer} that killed the bot is within ${Math.round(distance)} blocks of the site`;
    if (RANGED_MOB_NAMES.has(entity.name ?? "") || (entity.name === "creeper" && distance <= CREEPER_GUARD_RADIUS)) return `${entity.name} within ${Math.round(distance)} blocks of the site`;
    if (entity.name === "creeper") continue;
    crowd += 1;
  }
  return crowd >= CROWD_GUARD_COUNT ? `${crowd} hostiles within ${RANGED_GUARD_RADIUS} blocks of the site` : null;
}

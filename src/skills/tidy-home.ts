import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import { throwIfAborted } from "../agent/world-actions.js";
import { travelHomeAndWait, walkIntoReach } from "../minecraft/movement.js";
import { digSpareStation, equipToolForBlock } from "../minecraft/primitives.js";
import { travelAndWait } from "../minecraft/movement.js";
import { findBlocksNearPoint, pickUpDropsNear } from "../minecraft/world.js";
import { isDroppedItemEntity } from "../policy/combat.js";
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

export interface TidyHomeData { spare: number; taken: number; failed: number; drops?: number }

export interface TidyHomeOptions {
  bot: Bot;
  state: AgentState;
  logger: Logger;
}

export class TidyHomeRunner {
  /** Cells that failed, keyed by position, with the time they may be tried again. */
  private readonly deferred = new Map<string, number>();

  constructor(private readonly opts: TidyHomeOptions) {}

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
    const data: TidyHomeData = { spare: 0, taken: 0, failed: 0 };
    if (home === null) return { ok: false, status: "failed", errorCode: "NOT_READY", message: "no home to tidy", retryable: false, data };
    const interrupted = (): SkillResult<TidyHomeData> => ({ ok: false, status: "interrupted", message: "interrupted", data });

    const travel = await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS * 2, signal, shouldAbort: () => signals?.checkpoint() === false });
    if (signals?.checkpoint() === false) return interrupted();
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      return withTravel({ ok: false, status: "failed", errorCode: "PATH_UNREACHABLE", message: `could not reach home: ${travel.status}`, retryable: true, data }, travel);
    }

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
    this.opts.logger.info({ ...data, left }, "tidy home: spare tables");
    if (data.taken === 0 && data.spare > 0) {
      return { ok: false, status: "failed", errorCode: "PATH_UNREACHABLE", message: `could not pick up any of ${data.spare} spare crafting tables`, retryable: true, data };
    }
    return { ok: true, status: "completed", message: data.taken > 0 ? `Tidied home: picked up ${data.taken} spare crafting tables.` : "Home has no spare crafting tables.", data };
  }
}

/** A door, bed or torch standing on the table would come down with it. */
function holdsSomethingUp(bot: Bot, cell: Vec3): boolean {
  const above = bot.blockAt(cell.offset(0, 1, 0));
  return above !== null && /_door$|_bed$|torch$|_sign$|_carpet$|rail$|flower_pot$/.test(above.name);
}

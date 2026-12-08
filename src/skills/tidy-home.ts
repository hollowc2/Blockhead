import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import { throwIfAborted } from "../agent/world-actions.js";
import { travelHomeAndWait, walkIntoReach } from "../minecraft/movement.js";
import { digSpareStation, equipToolForBlock } from "../minecraft/primitives.js";
import { findBlocksNearPoint, pickUpDropsNear } from "../minecraft/world.js";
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

export interface TidyHomeData { spare: number; taken: number; failed: number }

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

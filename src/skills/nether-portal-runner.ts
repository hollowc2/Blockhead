import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { TaskSignals } from "../agent/scheduler.js";
import type { AgentState } from "../agent/state.js";
import { countItem, findItem } from "../minecraft/inventory.js";
import { travelAndWait, travelHomeAndWait } from "../minecraft/movement.js";
import { digBlock, equipItem, equipToolForBlock, useHeldItemOn } from "../minecraft/primitives.js";
import { findBlocksNear, findBlocksNearPoint, pickUpDropsNear, placeItemAt } from "../minecraft/world.js";
import type { EnsureItemRunner } from "./ensure-item.js";
import { PORTAL_CORNER_ITEM, PORTAL_OBSIDIAN, pickPortalSite, type PortalPlan } from "./nether-portal.js";
import { botCastView, castObsidian, castStand, fillWaterBucket, isExposedLavaSource } from "./obsidian.js";
import type { SkillResult } from "./skill-library.js";

/**
 * Builds a lit nether portal near home (owner goal, 2026-12-15): a diamond
 * pickaxe, ten obsidian cast from visible lava with a water bucket, flint
 * and steel, then the frame and the spark. Each pass makes what progress it
 * can and reports where it stopped; the background ladder retries with its
 * usual backoff.
 */

/** How far a lit portal may stand from home and still count. */
const PORTAL_HOME_RADIUS = 24;
/** Searches for water, lava and gravel reach this far. */
const SEARCH_RADIUS = 64;
const TRAVEL_TIMEOUT_MS = 90_000;
/** Gravel dug for flint before giving up (each drops flint one time in ten). */
const GRAVEL_DIGS = 30;
/** Casts per pass before handing back to the ladder. */
const CASTS_PER_PASS = 4;
/** Survival reach for placing and digging. */
const REACH = 4.5;

export interface NetherPortalData {
  stage: "done" | "pickaxe" | "bucket" | "water" | "lava" | "obsidian" | "flint" | "flint_and_steel" | "site" | "build" | "light";
  obsidian: number;
  placed: number;
}

export interface NetherPortalOptions {
  bot: Bot;
  state: AgentState;
  ensureItem: EnsureItemRunner;
  logger: Logger;
}

/** True when a nether portal block stands within PORTAL_HOME_RADIUS of home. */
export function homeHasPortal(bot: Bot, home: { x: number; y: number; z: number } | null): boolean {
  if (home === null) return false;
  return findBlocksNearPoint(bot, new Vec3(home.x, home.y, home.z), (b) => b.name === "nether_portal", PORTAL_HOME_RADIUS, 1).length > 0;
}

/** Seconds of digging per hardness point with the right tool, before tool speed. */
const HARVEST_SECONDS_PER_HARDNESS = 1.5;
const OBSIDIAN_HARDNESS = 50;
const PICKAXE_SPEED: Readonly<Record<string, number>> = { diamond_pickaxe: 8, netherite_pickaxe: 9 };
/** Slack past the server's dig time before the finish is sent. */
const DIG_SLACK_MS = 400;

/**
 * The dig time for obsidian with the held pickaxe, or null. Mineflayer's
 * block data reckons obsidian with a diamond pickaxe at 75 s, the tool's
 * speed left out (hardness 50 x 1.5); the server breaks it in 9.4 s, and
 * the client waited out its own figure for every block (local probe,
 * 2026-12-15). No efficiency enchantments are reckoned: finishing late is
 * always accepted.
 */
export function obsidianDigMs(blockName: string, heldName: string | undefined, onGround: boolean): number | null {
  const speed = heldName === undefined ? undefined : PICKAXE_SPEED[heldName];
  if (blockName !== "obsidian" || speed === undefined) return null;
  return Math.ceil((OBSIDIAN_HARDNESS * HARVEST_SECONDS_PER_HARDNESS * 1000 * (onGround ? 1 : 5)) / speed) + DIG_SLACK_MS;
}

/** Run `dig` with mineflayer's dig time corrected for obsidian. */
async function withObsidianDigTime<T>(bot: Bot, dig: () => Promise<T>): Promise<T> {
  const original = bot.digTime.bind(bot);
  bot.digTime = (block) => obsidianDigMs(block.name, bot.heldItem?.name, bot.entity?.onGround === true) ?? original(block);
  try {
    return await dig();
  } finally {
    bot.digTime = original;
  }
}

export class NetherPortalRunner {
  constructor(private readonly opts: NetherPortalOptions) {}

  async run(options: { signals?: TaskSignals } = {}): Promise<SkillResult<NetherPortalData>> {
    const { bot, state, logger } = this.opts;
    const signals = options.signals;
    const signal = signals?.signal;
    const data: NetherPortalData = { stage: "pickaxe", obsidian: countItem(bot, "obsidian"), placed: 0 };
    const stopped = (): boolean => signals?.checkpoint(data) === false;
    const interrupted = (): SkillResult<NetherPortalData> => ({ ok: false, status: "interrupted", message: "interrupted", data });
    const fail = (stage: NetherPortalData["stage"], message: string): SkillResult<NetherPortalData> => {
      data.stage = stage;
      logger.warn({ stage, message }, "nether portal: stopped");
      return { ok: false, status: "failed", errorCode: "NOT_READY", message: `Portal: ${message}`, retryable: true, data };
    };
    const home = state.home;
    if (home === null) return fail("site", "no home");
    if (homeHasPortal(bot, home)) {
      data.stage = "done";
      return { ok: true, status: "completed", message: "A lit nether portal stands at home.", data };
    }

    // 1. A pickaxe that can mine obsidian, and first one that can mine its
    // diamonds: the plan for a diamond pickaxe does not include the tool its
    // ore needs, and the first live pass stopped at "iron_pickaxe is
    // required to harvest this resource" (2026-12-16 03:31).
    if (findItem(bot, "diamond_pickaxe") === null && findItem(bot, "netherite_pickaxe") === null && findItem(bot, "iron_pickaxe") === null) {
      const iron = await this.opts.ensureItem.run("iron_pickaxe", 1, { mode: "ensure", signals, keepCarried: true });
      if (stopped()) return interrupted();
      if (!iron.ok) return fail("pickaxe", `need an iron pickaxe to mine diamonds (${iron.message ?? iron.errorCode})`);
    }
    if (findItem(bot, "diamond_pickaxe") === null && findItem(bot, "netherite_pickaxe") === null) {
      const pickaxe = await this.opts.ensureItem.run("diamond_pickaxe", 1, { mode: "ensure", signals, keepCarried: true });
      if (stopped()) return interrupted();
      if (!pickaxe.ok) return fail("pickaxe", `need a diamond pickaxe first (${pickaxe.message ?? pickaxe.errorCode})`);
    }

    // 2. Obsidian, cast from visible lava.
    for (let cast = 0; countItem(bot, "obsidian") < PORTAL_OBSIDIAN && cast < CASTS_PER_PASS; cast++) {
      if (findItem(bot, "bucket") === null && findItem(bot, "water_bucket") === null) {
        const bucket = await this.opts.ensureItem.run("bucket", 1, { mode: "ensure", signals, keepCarried: true });
        if (stopped()) return interrupted();
        if (!bucket.ok) return fail("bucket", `could not make a bucket (${bucket.message ?? bucket.errorCode})`);
      }
      if (findItem(bot, "water_bucket") === null && !(await this.fetchWater(signal))) {
        if (stopped()) return interrupted();
        return fail("water", "no water source in reach to fill the bucket");
      }
      if (stopped()) return interrupted();
      const view = botCastView(bot);
      const lava = findBlocksNear(bot, (b) => b.name === "lava", SEARCH_RADIUS, 256)
        .filter((p) => isExposedLavaSource(view, p))
        .map((p) => ({ p, stand: castStand(view, p) }))
        .filter((c): c is { p: Vec3; stand: Vec3 } => c.stand !== null)[0];
      if (lava === undefined) return fail("lava", "no visible lava with safe footing nearby");
      logger.info({ lava: lava.p, stand: lava.stand }, "nether portal: casting obsidian");
      const walked = await travelAndWait(bot, lava.stand.offset(0.5, 0, 0.5), { range: 0.5, timeoutMs: TRAVEL_TIMEOUT_MS, signal, shouldAbort: () => stopped() });
      if (stopped()) return interrupted();
      if (walked.status !== "arrived" && walked.status !== "already_there") return fail("lava", `could not reach the lava at ${lava.p}: ${walked.status}`);
      const cells = await castObsidian(bot, lava.p, signal);
      if (stopped()) return interrupted();
      await this.mineObsidian(cells, signal);
      if (stopped()) return interrupted();
      data.obsidian = countItem(bot, "obsidian");
      logger.info({ cells: cells.length, carried: data.obsidian }, "nether portal: obsidian mined");
    }
    if (countItem(bot, "obsidian") < PORTAL_OBSIDIAN) {
      data.stage = "obsidian";
      return { ok: false, status: "partial", message: `Portal: ${countItem(bot, "obsidian")}/${PORTAL_OBSIDIAN} obsidian so far.`, retryable: true, data };
    }

    // 3. Flint and steel.
    if (findItem(bot, "flint_and_steel") === null) {
      if (countItem(bot, "flint") === 0 && !(await this.digForFlint(signal))) {
        if (stopped()) return interrupted();
        return fail("flint", "no flint from the gravel nearby");
      }
      const lighter = await this.opts.ensureItem.run("flint_and_steel", 1, { mode: "ensure", signals, keepCarried: true });
      if (stopped()) return interrupted();
      if (!lighter.ok) return fail("flint_and_steel", `could not make flint and steel (${lighter.message ?? lighter.errorCode})`);
    }

    // 4. Build beside home, and light it.
    const travel = await travelHomeAndWait(bot, home, { dimension: home.dimension, timeoutMs: TRAVEL_TIMEOUT_MS, signal, shouldAbort: () => stopped() });
    if (stopped()) return interrupted();
    if (travel.status !== "arrived" && travel.status !== "already_there") return fail("site", `could not reach home: ${travel.status}`);
    const plan = pickPortalSite((x, y, z) => bot.blockAt(new Vec3(x, y, z)), home);
    if (plan === null) return fail("site", "no open flat ground near home for the frame");
    if (countItem(bot, PORTAL_CORNER_ITEM) < 4) {
      const cobble = await this.opts.ensureItem.run(PORTAL_CORNER_ITEM, 4, { mode: "ensure", signals, keepCarried: true });
      if (stopped()) return interrupted();
      if (!cobble.ok) return fail("build", "no cobblestone for the corners");
    }
    const built = await this.buildFrame(plan, data, signal, stopped);
    if (built !== null) return built === "interrupted" ? interrupted() : fail("build", built);
    if (!(await this.light(plan, signal))) return fail("light", "the frame would not light");
    data.stage = "done";
    logger.info({ origin: plan.origin, axis: plan.axis }, "nether portal: lit");
    return { ok: true, status: "completed", message: "Built and lit a nether portal by home.", data };
  }

  /** Walk to the nearest visible water source and fill the bucket. */
  private async fetchWater(signal?: AbortSignal): Promise<boolean> {
    const bot = this.opts.bot;
    const view = botCastView(bot);
    const water = findBlocksNear(bot, (b) => b.name === "water", SEARCH_RADIUS, 128)
      .filter((p) => (view(p.x, p.y, p.z)?.level ?? 0) === 0 && /^(air|cave_air)$/.test(view(p.x, p.y + 1, p.z)?.name ?? ""))[0];
    if (water === undefined) return false;
    const walked = await travelAndWait(bot, water, { range: 3, timeoutMs: TRAVEL_TIMEOUT_MS, signal });
    if (walked.status !== "arrived" && walked.status !== "already_there") return false;
    return fillWaterBucket(bot, water, signal);
  }

  /**
   * Mine the cast obsidian in reach. Only cells resting on solid non-lava
   * ground: the pool may be deeper than its surface, and a block mined over
   * lava drops its item into it.
   */
  private async mineObsidian(cells: readonly Vec3[], signal?: AbortSignal): Promise<void> {
    const bot = this.opts.bot;
    for (const cell of cells) {
      const below = bot.blockAt(cell.offset(0, -1, 0));
      if (below === null || below.boundingBox !== "block" || /lava/.test(below.name)) continue;
      const block = bot.blockAt(cell);
      if (block?.name !== "obsidian") continue;
      const eye = bot.entity.position.offset(0, 1.62, 0);
      if (eye.distanceTo(cell.offset(0.5, 0.5, 0.5)) > REACH) continue;
      this.opts.logger.info({ at: cell }, "nether portal: mining obsidian");
      await equipToolForBlock(bot, block, signal).catch(() => undefined);
      await withObsidianDigTime(bot, () => digBlock(bot, block, signal)).catch((err) => {
        if (signal?.aborted === true) throw err;
        this.opts.logger.warn({ at: cell, err: String(err) }, "nether portal: could not mine obsidian");
      });
      await pickUpDropsNear(bot, cell, signal).catch(() => undefined);
    }
  }

  /** Dig visible gravel until a flint drops. */
  private async digForFlint(signal?: AbortSignal): Promise<boolean> {
    const bot = this.opts.bot;
    for (let dug = 0; dug < GRAVEL_DIGS && countItem(bot, "flint") === 0; dug++) {
      const view = botCastView(bot);
      const gravel = findBlocksNear(bot, (b) => b.name === "gravel", SEARCH_RADIUS, 64)
        .filter((p) => /^(air|cave_air)$/.test(view(p.x, p.y + 1, p.z)?.name ?? ""))[0];
      if (gravel === undefined) return false;
      const walked = await travelAndWait(bot, gravel, { range: 3, timeoutMs: TRAVEL_TIMEOUT_MS, signal });
      if (walked.status !== "arrived" && walked.status !== "already_there") return false;
      const block = bot.blockAt(gravel);
      if (block?.name !== "gravel") continue;
      await equipToolForBlock(bot, block, signal).catch(() => undefined);
      await digBlock(bot, block, signal).catch(() => undefined);
      await pickUpDropsNear(bot, gravel, signal).catch(() => undefined);
    }
    return countItem(bot, "flint") > 0;
  }

  /** Place the frame in plan order. Null when every block stands. */
  private async buildFrame(plan: PortalPlan, data: NetherPortalData, signal: AbortSignal | undefined, stopped: () => boolean): Promise<string | "interrupted" | null> {
    const bot = this.opts.bot;
    const walked = await travelAndWait(bot, plan.stand.offset(0.5, 0, 0.5), { range: 1, timeoutMs: TRAVEL_TIMEOUT_MS, signal });
    if (stopped()) return "interrupted";
    if (walked.status !== "arrived" && walked.status !== "already_there") return `could not reach the portal site: ${walked.status}`;
    for (const step of plan.blocks) {
      if (stopped()) return "interrupted";
      if (bot.blockAt(step.at)?.name === step.item) continue;
      const item = findItem(bot, step.item);
      if (item === null) return `out of ${step.item}`;
      const reference = this.leanOn(step.at);
      if (reference === null) return `nothing to lean ${step.item} on at ${step.at}`;
      const placed = await placeItemAt(bot, item, { position: step.at, reference: reference.block, face: reference.face }, signal);
      if (placed === null || placed.name !== step.item) return `could not place ${step.item} at ${step.at}`;
      data.placed += 1;
    }
    return null;
  }

  /** The solid block a new block at `at` can be placed against: below first. */
  private leanOn(at: Vec3): { block: Block; face: Vec3 } | null {
    const bot = this.opts.bot;
    for (const offset of [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)]) {
      const block = bot.blockAt(at.plus(offset));
      if (block !== null && block.boundingBox === "block") return { block, face: offset.scaled(-1) };
    }
    return null;
  }

  /** Strike the flint and steel on top of the bottom obsidian. */
  private async light(plan: PortalPlan, signal?: AbortSignal): Promise<boolean> {
    const bot = this.opts.bot;
    const lighter = findItem(bot, "flint_and_steel");
    const base = bot.blockAt(plan.ignite);
    if (lighter === null || base === null) return false;
    await equipItem(bot, lighter, signal);
    await useHeldItemOn(bot, base, new Vec3(0, 1, 0), "nether_portal", signal);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return plan.interior.some((p) => bot.blockAt(p)?.name === "nether_portal");
  }
}


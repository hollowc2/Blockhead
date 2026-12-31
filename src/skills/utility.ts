import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Logger } from "pino";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import type { MinecraftConfig } from "../config/schema.js";
import type { StorageRepository } from "../memory/storage.js";
import { bareName, findItem, hasItem } from "../minecraft/inventory.js";
import { deliverCarriedItems, withdrawFromHomeChest } from "../minecraft/containers.js";
import { findBlocksNear } from "../minecraft/world.js";
import { travelAndWait, travelHomeAndWait } from "../minecraft/movement.js";
import { HOSTILE_MOB_NAMES, isMobEntity } from "../policy/combat.js";
import { TOOL_FAMILIES } from "./expedition.js";
import { FOOD_CARRY_RESERVE, FOOD_ITEM_NAMES } from "./gather-food.js";
import { sleep as waitMs, withTimeout, type SkillResult } from "./skill-library.js";
import { throwIfAborted } from "../agent/world-actions.js";
import { cancelEating, digBedHeadroom, eatFood, equipAllArmor, equipItem, equipToolForBlock, sleepAt, wakeBot } from "../minecraft/primitives.js";
import { Vec3 } from "vec3";
import { withTravel } from "./reasons.js";
import type { ReasonCode } from "../trace/reasons.js";

/** True when a block is a bed of any color. */
export function isBedBlock(block: Block | null): boolean {
  return block !== null && /^[a-z_]*bed$/.test(bareName(block.name));
}

/** The bed's cells: the block given and its other half, when loaded. */
function bedHalves(bot: Bot, bed: Block): Vec3[] {
  const sides = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
  const other = sides.map((side) => bed.position.plus(side)).find((cell) => isBedBlock(bot.blockAt(cell)));
  return other === undefined ? [bed.position] : [bed.position, other];
}

/** The head half, which mineflayer measures the click range from. */
function bedHead(bot: Bot, bed: Block): Vec3 {
  return bedHalves(bot, bed).find((cell) => bot.blockAt(cell)?.getProperties?.().part === "head") ?? bed.position;
}

function thundering(bot: Bot): boolean {
  return bot.isRaining === true && (bot.thunderState ?? 0) > 0;
}

/**
 * Phase 13 utility skills (spec 14.7): `sleep`, `eat`, `equip_best`,
 * `replace_equipment`, and the `inspect_area` readout. Every action is short,
 * deterministic primitive orchestration — the LLM never touches inputs or
 * slots directly.
 */

/** Wall-clock budget for one home trip. */
const TRAVEL_TIMEOUT_MS = 120_000;
/** Scan radius for a bed at home. */
const BED_SCAN_RADIUS = 16;
/** Re-scans for the home bed when a login has not loaded it yet. */
const BED_RESCAN_TRIES = 3;
const BED_RESCAN_MS = 1_000;
/** How long the bot waits to fall asleep / wake up. */
const SLEEP_START_TIMEOUT_MS = 30_000;
const WAKE_TIMEOUT_MS = 300_000;
/** The vanilla bed window (mineflayer's check); the night phase starts earlier and ends later. */
const BEDTIME_TICK = 12_541;
export const DAWN_TICK = 23_458;
/** Before this tick the bed is not waited at: it is day. */
const EARLIEST_BED_WAIT_TICK = 9_000;
/** Shortest wait at the bed for bedtime once the night phase has begun. */
const BEDTIME_WAIT_MS = 75_000;
/**
 * Longest wait at the bed: the time left until bedtime, up to this. A fixed
 * 75 s ran out at the bed before bedtime, the task failed "not night", and
 * the bot walked out at dusk into two skeletons, two zombies, a creeper and
 * an enderman, losing its new iron chestplate and shield (death 681,
 * 2026-12-15 17:21). Dusk trips start anywhere from tick 10000.
 */
const BEDTIME_WAIT_MAX_MS = 180_000;
/** Real time per game tick. */
const TICK_MS = 50;
/** Waits at the bed for nearby monsters to leave before the sleep gives up. */
const MONSTER_WAIT_TRIES = 12;
const MONSTER_WAIT_MS = 5_000;
/** Close enough to the bed's head for the click (mineflayer allows 2-3 blocks). */
const BED_RANGE = 2;
/** Poll cadence while waiting out sleep. */
const SLEEP_POLL_MS = 2_000;
/** Wall-clock budget for one eat action. */
const EAT_TIMEOUT_MS = 60_000;

export interface UtilityOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  /** Home storage, for replace_equipment withdrawals. */
  storage: StorageRepository;
  logger: Logger;
}

export interface UtilityData {
  action: string;
  extra: Record<string, unknown>;
  interruptions: number;
}

/**
 * Deterministic utility runner: sleep, eat, equip best, replace equipment.
 * Forbids stacking (one run at a time).
 */
export class UtilityRunner {
  private running = false;
  private signals: TaskSignals | null = null;
  private stopRequested = false;
  private interruptions = 0;
  private currentAction = "";

  constructor(private readonly opts: UtilityOptions) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Sleep in a home bed until morning (or report why that cannot happen now). */
  async sleep(options: { signals?: TaskSignals } = {}): Promise<SkillResult<UtilityData>> {
    return this.run("sleep", options, async (bot) => {
      const home = this.opts.state.home;
      if (home === null) return { ok: false, errorCode: "STORAGE_NOT_FOUND", message: "no home coordinate configured", retryable: false };
      const returned = await travelHomeAndWait(bot, home, {
        dimension: home.dimension,
        timeoutMs: TRAVEL_TIMEOUT_MS,
        shouldAbort: this.travelAbort,
        signal: this.signals?.signal,
      });
      if (this.stopRequested) return this.interruptedResult();
      if (returned.status !== "arrived" && returned.status !== "already_there") {
        return withTravel({ ok: false, errorCode: "PATH_UNREACHABLE", message: `could not return home: ${returned.status}`, retryable: true }, returned);
      }

      let beds = findBlocksNear(bot, isBedBlock, BED_SCAN_RADIUS, 4).map((v) => bot.blockAt(v)).filter((block) => block !== null);
      // Straight after a login the chunks around home may still be arriving:
      // a resumed sleep failed "no bed at home" a second after every restart
      // on 2026-12-14, though the bot had been asleep in that bed. Look again.
      for (let wait = 0; beds.length === 0 && wait < BED_RESCAN_TRIES; wait += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, BED_RESCAN_MS));
        if (this.stopRequested) return this.interruptedResult();
        beds = findBlocksNear(bot, isBedBlock, BED_SCAN_RADIUS, 4).map((v) => bot.blockAt(v)).filter((block) => block !== null);
      }
      if (beds.length === 0) return { ok: false, errorCode: "NOT_READY", message: "no bed at home to sleep in", retryable: true };
      const bed = beds[0]!;
      const signal = this.signals?.signal;
      await this.bankFood(bot);
      if (this.stopRequested) return this.interruptedResult();
      if (!thundering(bot) && bot.time.timeOfDay > DAWN_TICK) return { ok: true, message: "Morning already." };
      // Broad day: a sleep task resumed after a restart in the morning waited
      // out the whole bedtime wait at the bed and failed "not night" three
      // minutes later (2026-12-16 09:04).
      if (!thundering(bot) && bot.time.timeOfDay < EARLIEST_BED_WAIT_TICK) return { ok: true, message: "It is day; no sleep needed." };
      try {
        await this.clearBedHeadroom(bot, bed);
      } catch (err) {
        throwIfAborted(signal);
        if (this.stopRequested) return this.interruptedResult();
        return { ok: false, errorCode: "NOT_READY", message: `the bed is obstructed: ${String(err).split(";")[0]}`, retryable: true };
      }
      const head = bedHead(bot, bed);
      if (bot.entity.position.distanceTo(head.offset(0.5, 0.5, 0.5)) > BED_RANGE + 0.5) {
        const walked = await travelAndWait(bot, head, { range: BED_RANGE, timeoutMs: 30_000, signal, shouldAbort: this.travelAbort });
        if (this.stopRequested) return this.interruptedResult();
        if (walked.status !== "arrived" && walked.status !== "already_there") {
          return withTravel({ ok: false, errorCode: "PATH_UNREACHABLE", message: `could not walk to the bed: ${walked.status}`, retryable: true }, walked);
        }
      }
      const untilBedtimeMs = (BEDTIME_TICK - bot.time.timeOfDay) * TICK_MS + 5_000;
      const bedtime = Date.now() + Math.min(BEDTIME_WAIT_MAX_MS, Math.max(BEDTIME_WAIT_MS, untilBedtimeMs));
      while (!thundering(bot) && bot.time.timeOfDay < BEDTIME_TICK && Date.now() < bedtime) {
        this.checkInterrupt();
        if (this.stopRequested) return this.interruptedResult();
        await waitMs(SLEEP_POLL_MS);
      }
      // A monster within reach of the bed (one outside the wall will do)
      // refuses the bed. Failing at once, the task was queued three times in
      // two seconds, the anti-loop watchdog held sleep for ten minutes, and
      // the night went by awake (2026-12-16 05:54). Wait at the bed for the
      // mob to wander off or the defense reflex to see to it.
      for (let attempt = 0; ; attempt++) {
        try {
          throwIfAborted(this.signals?.signal);
          await withTimeout(SLEEP_START_TIMEOUT_MS, sleepAt(bot, bed, this.signals?.signal), undefined, this.signals?.signal);
          throwIfAborted(this.signals?.signal);
          break;
        } catch (err) {
          throwIfAborted(this.signals?.signal);
          if (!thundering(bot) && (bot.time.timeOfDay > DAWN_TICK || bot.time.timeOfDay < EARLIEST_BED_WAIT_TICK)) {
            return { ok: true, message: "Morning already." };
          }
          const monsters = /monsters nearby/i.test(String(err));
          const notSleeping = /bot is not sleeping/i.test(String(err));
          if (monsters && attempt < MONSTER_WAIT_TRIES) {
            this.checkInterrupt();
            if (this.stopRequested) return this.interruptedResult();
            await waitMs(MONSTER_WAIT_MS);
            continue;
          }
          if (notSleeping && attempt < 2) {
            this.checkInterrupt();
            if (this.stopRequested) return this.interruptedResult();
            await waitMs(SLEEP_POLL_MS);
            continue;
          }
          return { ok: false, errorCode: "NOT_READY", message: `cannot sleep now: ${String(err).split(";")[0]}`, retryable: monsters || notSleeping };
        }
      }
      if (this.stopRequested) return this.interruptedResult();
      // The server wakes the sleeper at dawn; wait for the wake, bounded.
      const deadline = Date.now() + WAKE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        this.checkInterrupt();
        if (this.stopRequested) {
          try {
            throwIfAborted(this.signals?.signal);
            await wakeBot(bot, this.signals?.signal);
            throwIfAborted(this.signals?.signal);
          } catch {
            // already awake
          }
          return this.interruptedResult();
        }
        if (!bot.isSleeping) return { ok: true, message: "Slept. Morning." };
        await waitMs(SLEEP_POLL_MS);
      }
      try {
        await wakeBot(bot, this.signals?.signal);
      } catch {
        // already awake
      }
      return { ok: true, message: "Slept." };
    });
  }

  /**
   * Put the food beyond the carry reserve in the home chest. Farm runs only
   * delivered at their very end, and the defense reflex cut every one short:
   * on 2026-12-15 no food reached the chest all day, each of 17 deaths took
   * all the bread carried (24, 42, 23 loaves), and every respawn began with
   * a hunger emergency. Bedtime finds the bot at home every night.
   */
  private async bankFood(bot: Bot): Promise<void> {
    const carried = bot.inventory.items().reduce((sum, item) => sum + (FOOD_ITEM_NAMES[bareName(item.name)] === true ? item.count : 0), 0);
    if (carried <= FOOD_CARRY_RESERVE) return;
    try {
      const stored = await deliverCarriedItems(bot, this.opts.state, this.opts.storage, Object.keys(FOOD_ITEM_NAMES), this.opts.logger, this.signals?.signal, { keep: FOOD_CARRY_RESERVE });
      if (stored.delivered > 0) this.opts.logger.info({ delivered: stored.delivered }, "sleep: banked spare food in the home chest");
    } catch (err) {
      throwIfAborted(this.signals?.signal);
      this.opts.logger.warn({ err: String(err) }, "sleep: could not bank spare food");
    }
  }

  /** Break whatever solid block sits on either half of the bed: vanilla will not let anyone sleep under it. */
  private async clearBedHeadroom(bot: Bot, bed: Block): Promise<void> {
    const signal = this.signals?.signal;
    for (const half of bedHalves(bot, bed)) {
      const above = bot.blockAt(half.offset(0, 1, 0));
      if (above === null || above.boundingBox !== "block") continue;
      this.opts.logger.info({ at: above.position, block: above.name }, "sleep: clearing the top of the bed");
      await equipToolForBlock(bot, above, signal).catch(() => undefined);
      await digBedHeadroom(bot, above, signal);
    }
  }

  /** Eat a bit of carried food (auto-eat already handles hunger passively). */
  async eat(options: { signals?: TaskSignals } = {}): Promise<SkillResult<UtilityData>> {
    return this.run("eat", options, async (bot) => {
      const food = bot.inventory.items().find((item) => bot.autoEat && bot.autoEat.foodsByName?.[bareName(item.name)] !== undefined);
      if (food === undefined) return { ok: false, errorCode: "RESOURCE_NOT_FOUND", message: "no food to eat", retryable: false };
      if (bot.food >= 20) return { ok: true, message: "Not hungry." };
      try {
        throwIfAborted(this.signals?.signal);
        await withTimeout(EAT_TIMEOUT_MS, eatFood(bot, food.name, this.signals?.signal), () => cancelEating(bot, this.signals?.signal), this.signals?.signal);
        throwIfAborted(this.signals?.signal);
      } catch (err) {
        throwIfAborted(this.signals?.signal);
        return { ok: false, errorCode: "NOT_READY", message: `could not eat: ${String(err)}`, retryable: true };
      }
      return { ok: true, message: "Ate." };
    });
  }

  /** Equip the best carried tool of each family plus armor. */
  async equipBest(options: { signals?: TaskSignals } = {}): Promise<SkillResult<UtilityData>> {
    return this.run("equip_best", options, async (bot) => {
      if (bot.entity === null) return { ok: false, errorCode: "NOT_READY", message: "bot is not spawned", retryable: false };
      let equipped = 0;
      const familyNames: readonly ("axe" | "pickaxe")[] = ["pickaxe", "axe"];
      for (const family of familyNames) {
        const names = TOOL_FAMILIES[family];
        // Highest tier first; prefer undamaged.
        for (let i = names.length - 1; i >= 0; i--) {
          const item = findItem(bot, names[i] ?? "");
          if (item === null) continue;
          try {
            throwIfAborted(this.signals?.signal);
            await equipItem(bot, item, this.signals?.signal);
            throwIfAborted(this.signals?.signal);
          } catch {
            continue;
          }
          equipped += 1;
          break;
        }
      }
      try {
        throwIfAborted(this.signals?.signal);
        await equipAllArmor(bot, this.signals?.signal);
        throwIfAborted(this.signals?.signal);
        equipped += 1;
      } catch (err) {
        this.opts.logger.info({ err: String(err) }, "equip_best armor skipped");
      }
      if (this.stopRequested) return this.interruptedResult();
      return equipped > 0 ? { ok: true, message: "Equipped." } : { ok: true, message: "Nothing to equip." };
    });
  }

  /**
   * Replace broken carried equipment: withdraw a fresh copy from the home
   * chest when stocked; nothing is dropped and nothing is crafted here
   * (ensure_item covers crafting).
   */
  async replaceEquipment(options: { signals?: TaskSignals } = {}): Promise<SkillResult<UtilityData>> {
    return this.run("replace_equipment", options, async (bot) => {
      const home = this.opts.state.home;
      if (home === null) return { ok: false, errorCode: "STORAGE_NOT_FOUND", message: "no home coordinate configured", retryable: false };
      const returned = await travelHomeAndWait(bot, home, {
        dimension: home.dimension,
        timeoutMs: TRAVEL_TIMEOUT_MS,
        shouldAbort: this.travelAbort,
        signal: this.signals?.signal,
      });
      if (this.stopRequested) return this.interruptedResult();
      if (returned.status !== "arrived" && returned.status !== "already_there") {
        return withTravel({ ok: false, errorCode: "PATH_UNREACHABLE", message: `could not return home: ${returned.status}`, retryable: true }, returned);
      }

      const broken: string[] = [];
      for (const item of bot.inventory.items()) {
        if (item.maxDurability > 0 && item.durabilityUsed >= item.maxDurability) broken.push(bareName(item.name));
      }
      let replaced = 0;
      for (const name of broken) {
        if (hasItem(bot, name)) continue; // a fresh copy already sits in the inventory
        const withdrawn = await withdrawFromHomeChest(bot, this.opts.state, this.opts.storage, name, 1, this.opts.logger, this.signals?.signal);
        if (withdrawn.withdrawn > 0) replaced += 1;
      }
      if (this.stopRequested) return this.interruptedResult();
      return replaced > 0
        ? { ok: true, message: `Replaced ${replaced} broken item${replaced === 1 ? "" : "s"}.` }
        : { ok: true, message: broken.length > 0 ? "No replacements in stock." : "Nothing broken." };
    });
  }

  // --- plumbing ---

  private async run(
    action: string,
    options: { signals?: TaskSignals },
    execute: (bot: Bot) => Promise<{ ok: boolean; message: string; errorCode?: string; retryable?: boolean; reason?: ReasonCode; detail?: Record<string, unknown> }>,
  ): Promise<SkillResult<UtilityData>> {
    if (this.running) {
      return { ok: false, status: "blocked", errorCode: "ALREADY_RUNNING", message: "utility skill already running" };
    }
    this.running = true;
    this.signals = options.signals ?? null;
    this.currentAction = action;
    this.stopRequested = false;
    try {
      if (this.opts.bot.entity === null) {
        return { ok: false, status: "failed", errorCode: "NOT_READY", message: "bot is not spawned", retryable: false, data: this.data() };
      }
      const result = await execute(this.opts.bot);
      if (!result.ok) {
        return { ok: false, status: "failed", errorCode: result.errorCode ?? "NOT_READY", message: result.message, retryable: result.retryable ?? true, data: this.data(), reason: result.reason, detail: result.detail };
      }
      return { ok: true, status: "completed", data: this.data(), message: result.message };
    } finally {
      this.running = false;
      this.signals = null;
    }
  }

  private data(): UtilityData {
    return { action: this.currentAction, extra: {}, interruptions: this.interruptions };
  }

  private checkInterrupt(): void {
    if (this.stopRequested || this.signals === null) return;
    if (!this.signals.checkpoint({ action: this.currentAction, interruptions: this.interruptions + 1 })) {
      this.stopRequested = true;
      this.interruptions += 1;
    }
  }

  private travelAbort = (): boolean => {
    this.checkInterrupt();
    return this.stopRequested;
  };

  private interruptedResult(): { ok: false; message: string; errorCode: string; retryable: true } {
    this.opts.logger.info({ action: this.currentAction }, "utility interrupted");
    return { ok: false, message: "interrupted", errorCode: "NOT_READY", retryable: true };
  }
}

// --- inspect_area: a synchronous readout tool (no scheduler task) ---

/** Radius for the `inspect_area` scan. */
const INSPECT_RADIUS = 32;

/**
 * A short, deterministic neighborhood readout for `inspect_area`: position,
 * dimension, time of day, hostiles/players in view, and the nearest block of
 * each interesting kind. Pure perception — the LLM reads the reply from chat.
 */
export function inspectArea(bot: Bot, state: AgentState): string {
  const self = state.self.position;
  if (self === null) return "Not spawned.";
  const lines: string[] = [];
  lines.push(`At ${Math.round(self.x)}, ${Math.round(self.y)}, ${Math.round(self.z)} (${state.self.dimension ?? "unknown"}).`);
  lines.push(`Time: ${state.timePhase ?? "unknown"}. Health ${state.self.health}, food ${state.self.food}.`);

  let hostiles = 0;
  let players: string[] = [];
  for (const entity of Object.values(bot.entities)) {
    const distance = Math.hypot(entity.position.x - self.x, entity.position.y - self.y, entity.position.z - self.z);
    if (distance > INSPECT_RADIUS) continue;
    if (isMobEntity(entity) && HOSTILE_MOB_NAMES.has(entity.name ?? "")) hostiles += 1;
    if (entity.type === "player" && entity.name !== bot.username) players.push(entity.name ?? "player");
  }
  if (hostiles > 0) lines.push(`${hostiles} hostile${hostiles === 1 ? "" : "s"} within ${INSPECT_RADIUS} blocks.`);
  if (players.length > 0) lines.push(`Players near: ${players.join(", ")}.`);

  const interests: Record<string, string> = {
    oak_log: "trees",
    iron_ore: "iron ore",
    coal_ore: "coal",
    water: "water",
    crafting_table: "a crafting table",
    furnace: "a furnace",
    bed: "a bed",
    chest: "a chest",
  };
  const seen: string[] = [];
  for (const [blockName, label] of Object.entries(interests)) {
    const found = findBlocksNear(bot, (block) => blockName === "bed" ? isBedBlock(block) : block.name === blockName, INSPECT_RADIUS, 1);
    if (found.length > 0) seen.push(label);
  }
  if (seen.length > 0) {
    lines.push(`Nearby: ${seen.join(", ")}.`);
  } else {
    lines.push("Nothing notable in view.");
  }
  return lines.join(" ");
}

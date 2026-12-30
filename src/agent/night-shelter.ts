import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import { findBlocksNearPoint } from "../minecraft/world.js";
import { normalizeDimension } from "../minecraft/protection.js";
import { duskReturnTick, isShelterNight, isThundering, SHELTER_START_TICK } from "../skills/night-shelter.js";
import { isBedBlock } from "../skills/utility.js";
import type { Scheduler } from "./scheduler.js";
import { sealedIn } from "./self-defense.js";
import type { AgentState } from "./state.js";
import { TaskPriority, TaskStatus, type Task } from "./task.js";

const isShelterOrDusk = (task: Task): boolean => task.type === "night_shelter" || task.workKey === DUSK_WORK_KEY;

const CHECK_INTERVAL_MS = 5_000;
/** A failed shelter run stands down this long before the next attempt. */
const FAILURE_COOLDOWN_MS = 60_000;
/**
 * Within this distance of home, a bed there means the sleep path covers the
 * night. At 48 a bot stalled 15 blocks out under home (the dusk return
 * failed) neither slept nor sheltered, and zombies killed it twice
 * (2026-12-09 13:25, 13:27); farther than a short walk, it digs in.
 */
const BED_HOME_RADIUS = 16;
/** Scan radius for a bed around home. */
const BED_SCAN_RADIUS = 16;
const WORK_KEY = "night-shelter";
const DUSK_WORK_KEY = "dusk-return";
/** Within this distance of home the bot is home for the night. */
const DUSK_HOME_RADIUS = 16;
/** After dark, from this close the bot still walks home to its bed. */
const NIGHT_WALK_HOME_RADIUS = 40;

export interface ShelterDecisionInput {
  timeOfDay: number;
  /** A thunderstorm: hostiles spawn under it as at night. */
  thundering?: boolean;
  dimension: string;
  isSleeping: boolean;
  inWater: boolean;
  /** A bed stands at home and the bot is close enough for the sleep path. */
  bedAvailable: boolean;
  /** An owner task is active or queued: the owner decides the night. */
  ownerWorkPending: boolean;
  /** A shelter task is already active or queued. */
  shelterLive: boolean;
  cooldownActive: boolean;
}

/** Pure trigger decision for the night shelter. */
export function shelterDecision(input: ShelterDecisionInput): { shelter: boolean; reason: string } {
  if (!isShelterNight(input.timeOfDay) && input.thundering !== true) return { shelter: false, reason: "day" };
  if (!input.dimension.replace(/^minecraft:/, "").startsWith("overworld")) return { shelter: false, reason: "not the overworld" };
  if (input.isSleeping) return { shelter: false, reason: "asleep" };
  // Beds also work during daytime thunderstorms; the automatic sleep path owns both.
  if (input.bedAvailable) return { shelter: false, reason: "a bed is available" };
  if (input.inWater) return { shelter: false, reason: "in water" };
  if (input.ownerWorkPending) return { shelter: false, reason: "owner work pending" };
  if (input.shelterLive) return { shelter: false, reason: "already sheltering" };
  if (input.cooldownActive) return { shelter: false, reason: "cooling down after a failed shelter" };
  return { shelter: true, reason: isShelterNight(input.timeOfDay) ? "night without a bed" : "thunderstorm" };
}

export interface DuskReturnInput {
  timeOfDay: number;
  thundering?: boolean;
  /** Bot and home are in the same overworld. */
  sameDimension: boolean;
  isSleeping: boolean;
  /** Trip length estimate: horizontal blocks to home, plus depth below it twice over (stairs). */
  distance: number;
  ownerWorkPending: boolean;
  /** A dusk return (or shelter) is already active or queued. */
  returnLive: boolean;
  cooldownActive: boolean;
}

/** Pure trigger decision for heading home before dark, in time to sleep. */
export function duskReturnDecision(input: DuskReturnInput): { go: boolean; reason: string } {
  // After dark a short walk to the bed still beats digging in: 17 blocks
  // from home, the bot tried to wall in on open ground among skeletons, had
  // no pickaxe to dig, and died there (death 540, 2026-12-11). A failed walk
  // starts the cooldown below and the shelter takes over.
  if (input.timeOfDay >= SHELTER_START_TICK && input.distance > NIGHT_WALK_HOME_RADIUS) return { go: false, reason: "too late; the shelter covers the night" };
  if (input.thundering === true) return { go: false, reason: "thunderstorm" };
  if (!input.sameDimension) return { go: false, reason: "home is in another dimension" };
  if (input.isSleeping) return { go: false, reason: "asleep" };
  if (input.distance <= DUSK_HOME_RADIUS) return { go: false, reason: "home" };
  const startBy = duskReturnTick(input.distance);
  if (startBy === null) return { go: false, reason: "too far to make it before dark" };
  if (input.timeOfDay < startBy) return { go: false, reason: "day" };
  if (input.ownerWorkPending) return { go: false, reason: "owner work pending" };
  if (input.returnLive) return { go: false, reason: "already heading home" };
  if (input.cooldownActive) return { go: false, reason: "cooling down after a failed trip home" };
  return { go: true, reason: `dusk, ${Math.round(input.distance)} blocks from home` };
}

export interface NightShelterWatchOptions {
  bot: Bot;
  bus: EventBus;
  scheduler: Scheduler;
  state: AgentState;
  config: MinecraftConfig;
  logger: Logger;
  /** Preempt a running bootstrap stage so the shelter gets the world lease. */
  yieldBootstrap?: () => void;
  now?: () => number;
}

/** True when an owner task is active or waiting to run. */
export function ownerWorkPending(scheduler: Pick<Scheduler, "active" | "queued">): boolean {
  // A blocked owner task waits on the owner, not on the night: the owner's
  // house slice, blocked since 2026-10-04, kept the shelter from ever
  // triggering, and a test storm at 13:39 (2026-10-05) killed the bot.
  return scheduler.active?.source === "user" || scheduler.queued.some((task) => task.source === "user" && task.status !== TaskStatus.BLOCKED && task.heldAt === undefined);
}

/**
 * Night watch: at dusk, with no bed to sleep in, enqueue a `night_shelter`
 * task at INTERRUPT priority. That outranks background errands and bootstrap
 * stages (death recovery and the self-defense reflex still outrank it); owner
 * work keeps the floor.
 */
export class NightShelterWatch {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: Array<() => void> = [];
  private failedAt: number | null = null;
  private duskFailedAt: number | null = null;

  constructor(private readonly opts: NightShelterWatchOptions) {
    this.now = opts.now ?? Date.now;
  }

  attach(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
    const onSettled = (failed: boolean) => ({ task }: { task: Task }): void => {
      if (task.workKey === DUSK_WORK_KEY) this.duskFailedAt = failed ? this.now() : null;
      if (task.workKey !== WORK_KEY) return;
      this.failedAt = failed ? this.now() : null;
    };
    this.unsubscribe = [
      this.opts.bus.on("task.failed", onSettled(true)),
      this.opts.bus.on("task.completed", onSettled(false)),
      this.opts.bus.on("time.night", () => this.check()),
    ];
  }

  detach(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
  }

  /** One trigger evaluation. Exposed for tests. */
  check(): void {
    const bot = this.opts.bot;
    if (bot.entity === null || bot.entity === undefined || bot.health <= 0) return;
    const pos = bot.entity.position;
    const feetBlock = pos !== undefined && pos !== null && typeof bot.blockAt === "function"
      ? bot.blockAt(new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)))
      : undefined;
    // Wait until the chunk at the bot's own feet is loaded so login time.night
    // events do not trigger a shelter before spawn finishes.
    if (feetBlock === null) return;
    const inWater = (bot.entity as { isInWater?: boolean }).isInWater === true
      || (feetBlock !== undefined && /water|bubble_column/.test(feetBlock.name));
    const scheduler = this.opts.scheduler;
    // Walled in, a trip home digs out into whatever the wall keeps off: a
    // dusk return resumed after every wall-in through a whole night, dug out,
    // met the zombies outside and was walled in again (2026-12-11 12:51-13:25).
    // The shelter has the night instead.
    if (sealedIn(bot)) {
      for (const task of [scheduler.active, ...scheduler.queued]) {
        if (task !== null && task !== undefined && task.workKey === DUSK_WORK_KEY) scheduler.cancel(task.id);
      }
    } else if (this.checkDuskReturn()) return;
    const decision = shelterDecision({
      timeOfDay: bot.time?.timeOfDay ?? 0,
      thundering: isThundering(bot as { thunderState?: number; isRaining?: boolean }),
      dimension: String(bot.game?.dimension ?? "overworld"),
      isSleeping: bot.isSleeping === true,
      inWater,
      bedAvailable: this.bedAvailable(),
      ownerWorkPending: ownerWorkPending(scheduler),
      // A trip home already under way covers the night; a shelter queued
      // behind it would dig in at home after the bot arrived.
      shelterLive: (scheduler.active !== null && isShelterOrDusk(scheduler.active)) || scheduler.queued.some((task) => isShelterOrDusk(task) && task.status !== TaskStatus.BLOCKED),
      cooldownActive: this.failedAt !== null && this.now() - this.failedAt < FAILURE_COOLDOWN_MS,
    });
    if (!decision.shelter) return;
    // A parked (BLOCKED) shelter from a failed run never resumes on its own;
    // replace it rather than let it stand for a live one.
    for (const parked of scheduler.queued.filter((task) => task.workKey === WORK_KEY && task.status === TaskStatus.BLOCKED)) scheduler.cancel(parked.id);
    scheduler.enqueue({
      type: "night_shelter",
      priority: TaskPriority.INTERRUPT,
      source: "maintenance",
      objective: "Dig in and wait out the night (no bed).",
      parameters: {},
      workKey: WORK_KEY,
      executionPolicy: "resumable",
    });
    this.opts.logger.warn({ timeOfDay: bot.time?.timeOfDay, reason: decision.reason }, "night shelter: digging in");
    this.opts.yieldBootstrap?.();
    scheduler.claim();
  }

  /** Head home at dusk, early enough to sleep there. True when a return was enqueued. */
  private checkDuskReturn(): boolean {
    const bot = this.opts.bot;
    const scheduler = this.opts.scheduler;
    const home = this.opts.state.home;
    const self = bot.entity?.position;
    if (home === null || self === undefined || self === null) return false;
    const decision = duskReturnDecision({
      timeOfDay: bot.time?.timeOfDay ?? 0,
      thundering: isThundering(bot as { thunderState?: number; isRaining?: boolean }),
      sameDimension: normalizeDimension(String(bot.game?.dimension ?? "overworld")) === home.dimension && home.dimension.replace(/^minecraft:/, "").startsWith("overworld"),
      isSleeping: bot.isSleeping === true,
      distance: Math.hypot(self.x - home.x, self.z - home.z) + 2 * Math.max(0, home.y - self.y),
      ownerWorkPending: ownerWorkPending(scheduler),
      // A return the anti-loop watchdog holds still counts: re-enqueued every
      // 5 s it was held every time, 30 times in one dusk (2026-12-09 20:16).
      // The shelter, which skips held tasks, still covers the night.
      returnLive: (scheduler.active !== null && isShelterOrDusk(scheduler.active)) || scheduler.queued.some((task) => (isShelterOrDusk(task) && task.status !== TaskStatus.BLOCKED) || task.workKey === DUSK_WORK_KEY),
      cooldownActive: this.duskFailedAt !== null && this.now() - this.duskFailedAt < FAILURE_COOLDOWN_MS,
    });
    if (!decision.go) return false;
    scheduler.enqueue({
      type: "go_home",
      priority: TaskPriority.INTERRUPT,
      source: "maintenance",
      objective: "Head home before dark, to sleep there.",
      parameters: {},
      workKey: DUSK_WORK_KEY,
    });
    this.opts.logger.info({ timeOfDay: bot.time?.timeOfDay, reason: decision.reason }, "dusk: heading home to sleep");
    this.opts.yieldBootstrap?.();
    scheduler.claim();
    return true;
  }

  private bedAvailable(): boolean {
    if (this.opts.config.behavior?.auto_sleep === false) return false;
    const home = this.opts.state.home;
    const self = this.opts.bot.entity?.position;
    if (home === null || self === undefined || self === null) return false;
    if (Math.hypot(self.x - home.x, self.z - home.z) > BED_HOME_RADIUS) return false;
    try {
      return findBlocksNearPoint(this.opts.bot, new Vec3(home.x, home.y, home.z), isBedBlock, BED_SCAN_RADIUS, 1).length > 0;
    } catch {
      return false;
    }
  }
}

import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import type { EventBus } from "../events/bus.js";
import { isCreativeMode } from "../minecraft/mode.js";
import { nearestThreat, sealedIn } from "./self-defense.js";
import type { Scheduler } from "./scheduler.js";
import { SURVIVAL_TASK_TYPES, TaskPriority, type Task } from "./task.js";
import { hasFoodForWork } from "./work-readiness.js";
import { DAYLIGHT_PROOF_MOBS, DAYLIGHT_PROOF_RADIUS, EVENING_TICK } from "../skills/night-shelter.js";
import { DAWN_TICK } from "../skills/utility.js";
import { isMobEntity } from "../policy/combat.js";

/** Below this hunger, with nothing carried to eat, food work runs at night. */
const NIGHT_FOOD_HUNGER = 14;

/** Survival work remains runnable while discretionary checkpoints wait. */
/** Items a re-arm may fetch without carried food (see `taskSafeToRun`). */
const REARM_KIT: ReadonlySet<string> = new Set(["stone_sword", "stone_pickaxe", "stone_axe", "cobblestone"]);
/** Hunger at or above which the kit is fetched without carried food (matches the readiness gate). */
const KIT_WITHOUT_FOOD_MIN_HUNGER = 10;

/** After a shelter hold ends, the bot gets this long to act before another hold. */
const HOLD_RETRY_MS = 2 * 60_000;

/**
 * Mobs that wait outside a sealed cell and shoot or strike when it opens.
 * Not creepers: one passing a branch-mine tunnel (a sealed pocket too) at
 * y=42 held the mining run for a "pillager" hold with no pillager within 64
 * blocks (2026-12-14 11:16); the shelter exit still minds creepers.
 */
const HOLD_FOR_MOBS: ReadonlySet<string> = new Set([...DAYLIGHT_PROOF_MOBS].filter((name) => name !== "creeper"));

/** A pillager or other mob that holds the cell, within crossbow range. */
function sunProofNear(bot: Bot): boolean {
  const self = bot.entity?.position;
  if (self === undefined || self === null) return false;
  return Object.values(bot.entities ?? {}).some((entity) => isMobEntity(entity) && HOLD_FOR_MOBS.has(entity.name ?? "")
    && entity.position !== undefined && entity.position.distanceTo(self) <= DAYLIGHT_PROOF_RADIUS);
}

export function taskSafeToRun(bot: Bot, task: Task): boolean {
  if (isCreativeMode(bot) || task.source === "user" || task.source === "system") return true;
  if (SURVIVAL_TASK_TYPES.has(task.type)) return true;
  // Food runs at any hour only when none is carried: with 6 bread in the
  // pack, a food restock walked the fields 50 blocks out at night and the
  // zombies killed the bot twice (2026-12-09 13:25, 13:27).
  const food = (task.type === "stockpile_maintenance" && task.parameters.kind === "food") || (task.type === "ensure_item" && task.parameters.item === "bread");
  // Hungry, not merely empty-handed: just respawned with a full bar and no
  // bread, the restock walked the bot back out at every dusk return (14:01).
  const hungry = !hasFoodForWork(bot) && Number.isFinite(bot.food) && bot.food < NIGHT_FOOD_HUNGER;
  if (food && (!eveningOutside(bot) || hungry)) return true;
  // Putting a carried bed down at home is how the night gets slept through.
  if (task.type === "obtain_bed" && bot.inventory?.items?.().some((item) => /(?:^|_)bed$/.test(item.name)) === true) return true;
  if (eveningOutside(bot)) return false;
  // Re-arming the core kit needs no carried food: with a sword now asked for
  // before bread, "no food" held the sword back and the bot idled at home
  // through a whole day (2026-12-13 18:38-19:04).
  // A hungry bot still stocks food first, as the readiness gate asks.
  const kit = task.type === "ensure_item" && REARM_KIT.has(String(task.parameters.item)) && Number.isFinite(bot.food) && bot.food >= KIT_WITHOUT_FOOD_MIN_HUNGER;
  // Tidying beside the house needs no food in the pack: the food is in the
  // home chest, and the tidy (the ground pass) is how the bot gets back to
  // it. Held for food, it was cancelled every second (2026-12-20 15:09).
  const tidy = task.type === "tidy_home" && Number.isFinite(bot.food) && bot.food >= KIT_WITHOUT_FOOD_MIN_HUNGER;
  return bot.entity !== null && bot.health >= 14 && nearestThreat(bot) === null && (kit || tidy || hasFoodForWork(bot));
}

/**
 * Evening through night in the overworld: errands wait for morning. The
 * dusk return brought the bot home at 11174 on 2026-12-09, and the paused
 * equipment upgrade resumed on arrival and walked it back out to mine.
 */
function eveningOutside(bot: Bot): boolean {
  const timeOfDay = bot.time?.timeOfDay;
  if (typeof timeOfDay !== "number" || timeOfDay < EVENING_TICK || timeOfDay > DAWN_TICK) return false;
  return String(bot.game?.dimension ?? "overworld").replace(/^minecraft:/, "").startsWith("overworld");
}

export class WorkSafetyCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private readonly unsubscribe: Array<() => void> = [];
  private shelterRetryAt = 0;
  private holdRetryAt = 0;
  /**
   * `ready` reports a spawned bot with its world loaded. mineflayer sets
   * `bot.entity` at login, before spawn: on 2026-12-01 the one-second scan
   * claimed a rehydrated night shelter between login and spawn, and it
   * failed "no safe ground" scanning chunks that had not arrived.
   */
  constructor(private readonly opts: { bot: Bot; scheduler: Scheduler; bus: EventBus; logger: Logger; ready?: () => boolean }) {}
  attach(): void {
    if (this.timer !== null) return;
    this.opts.scheduler.setActivationGuard(task => taskSafeToRun(this.opts.bot, task));
    this.unsubscribe.push(this.opts.bus.on("damage.received", () => this.scan()));
    this.unsubscribe.push(this.opts.bus.on("task.failed", ({ task }) => {
      if (task.workKey === "heal-in-shelter") this.shelterRetryAt = Date.now() + 30_000;
      if (task.workKey === "hold-in-shelter") this.holdRetryAt = Date.now() + HOLD_RETRY_MS;
    }));
    this.unsubscribe.push(this.opts.bus.on("task.completed", ({ task }) => {
      if (task.workKey === "hold-in-shelter") this.holdRetryAt = Date.now() + HOLD_RETRY_MS;
    }));
    this.timer = setInterval(() => this.scan(), 1_000); this.timer.unref();
  }
  scan(): void {
    const { bot, scheduler, logger } = this.opts;
    if (bot.entity == null || bot.health <= 0 || scheduler.isHalted || this.opts.ready?.() === false || isCreativeMode(bot)) return;
    const active = scheduler.active;
    if (active !== null && !taskSafeToRun(bot, active) && !scheduler.interruptPending) {
      logger.warn({ taskId: active.id, health: bot.health }, "unsafe autonomous work paused; preserving checkpoint");
      scheduler.requestPause({ notAnAttempt: true });
    }
    if (bot.health < 14 && nearestThreat(bot) !== null && Date.now() >= this.shelterRetryAt
      && active?.type !== "night_shelter" && !scheduler.queued.some(task => task.type === "night_shelter")) {
      scheduler.enqueue({ type: "night_shelter", source: "maintenance", priority: TaskPriority.EMERGENCY, objective: "Shelter until health recovers before resuming work.", parameters: { healUntilHealth: 14 }, workKey: "heal-in-shelter" });
    }
    // Walled in against pillagers, the next task (a food run home) planned
    // through the fresh walls and walked the bot back out into them, three
    // times in twenty seconds (2026-12-13 22:28). Sealed with a sun-proof mob
    // about, hold in the shelter, which waits them out for a while.
    if (Date.now() >= this.holdRetryAt && active?.type !== "night_shelter" && !scheduler.queued.some(task => task.type === "night_shelter")
      && sunProofNear(bot) && sealedIn(bot)) {
      logger.info({ health: bot.health }, "sealed in with pillagers outside; holding in the shelter");
      scheduler.enqueue({ type: "night_shelter", source: "maintenance", priority: TaskPriority.EMERGENCY, objective: "Stay sealed while pillagers wait outside.", parameters: {}, workKey: "hold-in-shelter" });
    }
    scheduler.claim();
  }
  detach(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.unsubscribe.splice(0)) off();
    this.opts.scheduler.setActivationGuard(null);
  }
}

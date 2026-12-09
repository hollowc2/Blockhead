import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import type { EventBus } from "../events/bus.js";
import { isCreativeMode } from "../minecraft/mode.js";
import { nearestThreat } from "./self-defense.js";
import type { Scheduler } from "./scheduler.js";
import { SURVIVAL_TASK_TYPES, TaskPriority, type Task } from "./task.js";
import { hasFoodForWork } from "./work-readiness.js";
import { EVENING_TICK } from "../skills/night-shelter.js";

/** Below this hunger, with nothing carried to eat, food work runs at night. */
const NIGHT_FOOD_HUNGER = 14;

/** Survival work remains runnable while discretionary checkpoints wait. */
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
  return bot.entity !== null && bot.health >= 14 && nearestThreat(bot) === null && hasFoodForWork(bot);
}

/**
 * Evening through night in the overworld: errands wait for morning. The
 * dusk return brought the bot home at 11174 on 2026-12-09, and the paused
 * equipment upgrade resumed on arrival and walked it back out to mine.
 */
function eveningOutside(bot: Bot): boolean {
  const timeOfDay = bot.time?.timeOfDay;
  if (typeof timeOfDay !== "number" || timeOfDay < EVENING_TICK) return false;
  return String(bot.game?.dimension ?? "overworld").replace(/^minecraft:/, "").startsWith("overworld");
}

export class WorkSafetyCoordinator {
  private timer: NodeJS.Timeout | null = null;
  private readonly unsubscribe: Array<() => void> = [];
  private shelterRetryAt = 0;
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
    }));
    this.timer = setInterval(() => this.scan(), 1_000); this.timer.unref();
  }
  scan(): void {
    const { bot, scheduler, logger } = this.opts;
    if (bot.entity == null || bot.health <= 0 || scheduler.isHalted || this.opts.ready?.() === false || isCreativeMode(bot)) return;
    const active = scheduler.active;
    if (active !== null && !taskSafeToRun(bot, active) && !scheduler.interruptPending) {
      logger.warn({ taskId: active.id, health: bot.health }, "unsafe autonomous work paused; preserving checkpoint");
      scheduler.requestPause();
    }
    if (bot.health < 14 && nearestThreat(bot) !== null && Date.now() >= this.shelterRetryAt
      && active?.type !== "night_shelter" && !scheduler.queued.some(task => task.type === "night_shelter")) {
      scheduler.enqueue({ type: "night_shelter", source: "maintenance", priority: TaskPriority.EMERGENCY, objective: "Shelter until health recovers before resuming work.", parameters: { healUntilHealth: 14 }, workKey: "heal-in-shelter" });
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

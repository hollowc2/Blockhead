import type { Bot } from "mineflayer";
import { isCreativeMode } from "../minecraft/mode.js";
import { nearestThreat } from "./self-defense.js";
import { countFoodItems } from "../skills/gather-food.js";
import { WALL_BLOCKS } from "../skills/defense.js";

export const WORK_FOOD_RESERVE = 6;
/** Hunger at or above which a missing sword comes before stocking food. */
const ARM_FIRST_MIN_FOOD = 10;
/** Carried wall-in blocks below which the bot restocks, and the restock target. */
const WALL_IN_RESERVE = 16;
const WALL_IN_STOCK = 32;

/** Telemetry adapters without hunger/inventory data cannot assess supplies. */
export function hasFoodForWork(bot: Bot): boolean {
  return !Number.isFinite(bot.food) || bot.inventory?.items === undefined || countFoodItems(bot) > 0;
}

export function workReadiness(bot: Bot): { reason: string; item?: string; quantity?: number } | null {
  if (isCreativeMode(bot)) return null;
  const threat = nearestThreat(bot);
  if (threat !== null) return { reason: `exposed to ${threat.name} nearby` };
  if (bot.health < 14) {
    const food = bot.inventory?.items?.().some(item => /^(bread|baked_potato|carrot|apple|golden_carrot|cooked_.*)$/.test(item.name));
    return { reason: `heal before discretionary work (${bot.health}/20)`, ...(bot.food < 18 && !food ? { item: "bread", quantity: WORK_FOOD_RESERVE } : {}) };
  }
  // Small test/telemetry-only adapters may not carry an inventory interface.
  if (bot.inventory?.items === undefined) return null;
  const names = bot.inventory.items().filter(item => item.count > 0).map(item => item.name);
  // Not hungry, a sword comes before the food run: fetching bread with empty
  // hands after a respawn, the bot died to the first zombie (2026-12-13).
  if (Number.isFinite(bot.food) && bot.food >= ARM_FIRST_MIN_FOOD && !names.some(name => name.endsWith("_sword"))) {
    return { reason: "rearm before discretionary work: stone_sword", item: "stone_sword" };
  }
  if (Number.isFinite(bot.food) && countFoodItems(bot) === 0) {
    return { reason: "stock carried food before discretionary work", item: "bread", quantity: WORK_FOOD_RESERVE };
  }
  for (const [suffix, item] of [["_sword", "stone_sword"], ["_pickaxe", "stone_pickaxe"], ["_axe", "stone_axe"]] as const) {
    if (!names.some(name => name.endsWith(suffix))) return { reason: `rearm before discretionary work: ${item}`, item };
  }
  // Wall-in blocks are defensive kit: "no blocks to wall in with" left the
  // bot in the open eleven times on 2026-12-13, mostly fresh from a respawn.
  const wallBlocks = bot.inventory.items().filter(item => WALL_BLOCKS.includes(item.name)).reduce((sum, item) => sum + item.count, 0);
  if (wallBlocks < WALL_IN_RESERVE) {
    return { reason: `carry wall-in blocks before discretionary work (${wallBlocks}/${WALL_IN_RESERVE})`, item: "cobblestone", quantity: WALL_IN_STOCK };
  }
  // A reserve target is not a survival prerequisite. An equipped bot with
  // two bread and a growing farm must not retry ensure_item:bread:6 until
  // the watchdog holds it idle. Empty supplies above remain urgent; regular
  // food-stockpile maintenance handles the desired surplus.
  return null;
}

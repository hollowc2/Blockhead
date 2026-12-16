import { createBot, type Bot, type Plugin } from "mineflayer";
import { pathfinder } from "mineflayer-pathfinder";
import { plugin as collectBlock } from "mineflayer-collectblock";
import { plugin as tool } from "mineflayer-tool";
import { loader as autoEat } from "mineflayer-auto-eat";
import armorManager from "mineflayer-armor-manager";
import { plugin as pvp } from "mineflayer-pvp";
import type { Block } from "prismarine-block";
import type { MinecraftConfig } from "../config/schema.js";
import { thriftyPickaxe } from "./movement.js";

const PLUGINS: Plugin[] = [pathfinder, collectBlock, tool, autoEat, armorManager, pvp];

/** A `NoItem`-style error, matching mineflayer-tool's error shape. */
function noHarvestableToolError(): Error {
  const err = new Error("Bot does not have a harvestable tool!");
  err.name = "NoItem";
  return err;
}

/**
 * mineflayer-tool's `equipForBlock` recurses without bound — a fast 4GB OOM
 * — when the bot carries no item that can harvest the block and the caller
 * passed `getFromChest`: `retrieveTools` returns *silently* when no chest
 * locations are configured, then the function re-enters itself with
 * identical state forever. This bot never configures tool chests, so that
 * arm can only explode; short-circuit it with the NoItem error upstream
 * would raise after one (non-recursive) attempt. Bare fists stay a valid
 * harvest option for blocks that can be mined by hand (logs, crops); ore
 * still needs a real tool. bootstrap's direct calls (no `getFromChest`)
 * pass through untouched.
 */
/**
 * Mineflayer's 1.21.4 block data gives the 93 blocks that need a better pickaxe
 * tier (iron, gold, diamond and deepslate ores, obsidian...) the material
 * `incorrect_for_wooden_tool` instead of `mineable/pickaxe`, so their dig
 * time leaves the pickaxe's speed out: deepslate iron ore took 6.75 s with an
 * iron pickaxe instead of 1.15, obsidian 75 s with a diamond one instead of
 * 9.4, and the client waited out its own figure on every one (2026-12-16).
 * Their dig time is reckoned as the pickaxe blocks they are.
 */
export function fixTierDigTime(bot: Bot): void {
  type PatchedDigTime = Bot["digTime"] & { __blockheadTierFix?: true };
  if (typeof bot.digTime !== "function" || (bot.digTime as PatchedDigTime).__blockheadTierFix === true) return;
  const original = bot.digTime.bind(bot);
  const patched: PatchedDigTime = (block) => original(/^incorrect_for_/.test((block as { material?: string }).material ?? "")
    ? Object.create(block, { material: { value: "mineable/pickaxe" } }) as typeof block
    : block);
  patched.__blockheadTierFix = true;
  bot.digTime = patched;
}

function guardToolRecursion(bot: Bot): void {
  type EquipForBlock = (block: Block, options?: { requireHarvest?: boolean; getFromChest?: boolean; maxTools?: number }, cb?: (err?: Error) => void) => Promise<void>;
  type GuardedEquip = EquipForBlock & { __blockheadGuarded?: true };
  if (bot.tool.equipForBlock === undefined || (bot.tool.equipForBlock as GuardedEquip).__blockheadGuarded === true) return;
  const original = bot.tool.equipForBlock.bind(bot.tool);
  const guarded: EquipForBlock & { __blockheadGuarded?: true } = (
    block: Block,
    options: { requireHarvest?: boolean; getFromChest?: boolean; maxTools?: number } = {},
    cb?: (err?: Error) => void,
  ): Promise<void> => {
    const wantsChest = options.getFromChest === true;
    const hasChest = (bot.tool.chestLocations?.length ?? 0) > 0;
    // Mirrors mineflayer-tool's own candidate filter: bare fists count as a
    // harvest option only for blocks that can actually be mined by hand
    // (logs, crops) — ore needs a real tool.
    const carriesHarvester = block.canHarvest(null) || bot.inventory.items().some((item) => block.canHarvest(item.type));
    if (wantsChest && !hasChest && !carriesHarvester) {
      const err = noHarvestableToolError();
      if (typeof cb === "function") cb(err);
      return new Promise<void>((_, reject) => reject(err));
    }
    // Fastest-tool picking wore out iron pickaxes on plain stone; see
    // thriftyPickaxe.
    const thrifty = thriftyPickaxe(bot.inventory.items(), block);
    if (thrifty !== null) {
      const equipped = bot.heldItem?.name === thrifty.name ? Promise.resolve() : bot.equip(thrifty, "hand");
      return equipped.then(() => { if (typeof cb === "function") cb(); }, (err: Error) => { if (typeof cb === "function") cb(err); throw err; });
    }
    return original(block, options, cb);
  };
  guarded.__blockheadGuarded = true;
  bot.tool.equipForBlock = guarded;
  // The pathfinder digs through stone on its own routes with the fastest tool.
  const bestHarvestTool = bot.pathfinder.bestHarvestTool.bind(bot.pathfinder);
  bot.pathfinder.bestHarvestTool = (block) => thriftyPickaxe(bot.inventory.items(), block) ?? bestHarvestTool(block);
}

export function createCobbleBob(config: MinecraftConfig): Bot {
  const bot = createBot({
    host: config.server.host,
    port: config.server.port,
    username: config.server.username,
    auth: "offline",
    logErrors: false, // logged via pino in events.ts
  });
  bot.loadPlugins(PLUGINS);
  // The plugin loader injects `bot.tool` on the `inject_allowed` event
  // (after the protocol handshake), so the guard can only be installed once
  // the client is actually in the game.
  bot.once("login", () => {
    guardToolRecursion(bot);
    fixTierDigTime(bot);
  });
  return bot;
}

export interface BotState {
  position: { x: number; y: number; z: number } | null;
  health: number;
  food: number;
  dimension: string | null;
}

export function readState(bot: Bot): BotState {
  const pos = bot.entity?.position;
  return {
    position: pos ? { x: pos.x, y: pos.y, z: pos.z } : null,
    health: bot.health,
    food: bot.food,
    dimension: bot.game.dimension,
  };
}
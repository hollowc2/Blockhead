import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";

const CHECK_INTERVAL_MS = 250;

/** Blocks a head can be buried in without harm: open space, fluids, see-through or thin blocks. */
const HARMLESS = /^(air|cave_air|void_air|water|lava|bubble_column)$|_leaves$|glass|ladder|vine|torch|sign|_carpet$|snow$|scaffolding|_slab$|_stairs$|_door$|_trapdoor$|_fence|_wall$|_pane$|_button$|lever|rail|flower|sapling|grass$|fern|bush|kelp|seagrass/;

/**
 * The block burying the bot's head, if any: a full, opaque block in the eye
 * cell. Null when the head is clear (or the block is not loaded).
 */
export function buriedHead(blockAt: (p: Vec3) => { name: string; boundingBox: string; diggable?: boolean } | null, eyes: Vec3): Vec3 | null {
  const cell = eyes.floored();
  const block = blockAt(cell);
  if (block === null || block.boundingBox !== "block" || HARMLESS.test(block.name)) return null;
  if (block.diggable === false || block.name === "bedrock") return null;
  return cell;
}

export interface SuffocationWatchOptions {
  bot: Bot;
  logger: Logger;
}

/** Blocks that fall into a gap: these bury a head for real. */
const FALLING = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;

/**
 * Digs the bot's head free when a block lands in it. Death 687 (2026-12-15
 * 01:16): mining ore at 404,15,349 opened a gap under a gravel seam, the
 * gravel fell into the head cell, and the bot suffocated in 13 seconds
 * while its trip home reported "no progress" over and over. Gravel and sand
 * break almost at once, by hand or with a shovel.
 */
export class SuffocationWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private digging = false;
  /** Health when the head was first seen buried, for anything but a falling block. */
  private buriedAtHealth: number | null = null;

  constructor(private readonly opts: SuffocationWatchOptions) {}

  attach(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  detach(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** One evaluation. Exposed for tests. */
  check(): void {
    const bot = this.opts.bot;
    if (this.digging || bot.entity === null || bot.entity === undefined || bot.health <= 0) return;
    const eyes = bot.entity.position.offset(0, 1.62, 0);
    const cell = buriedHead((p) => bot.blockAt(p), eyes);
    if (cell === null) {
      this.buriedAtHealth = null;
      return;
    }
    const block = bot.blockAt(cell);
    if (block === null) return;
    // Gravel or sand in the head is the real thing. Any other block must be
    // hurting first: standing on the bed put the eye height in the base's
    // plank roof at full health, and the first version dug the roof out
    // (2026-12-16 01:45).
    if (!FALLING.test(block.name)) {
      if (this.buriedAtHealth === null || bot.health > this.buriedAtHealth) {
        this.buriedAtHealth = bot.health;
        return;
      }
      if (bot.health === this.buriedAtHealth) return;
    }
    this.digging = true;
    this.opts.logger.warn({ at: cell, block: block.name, health: bot.health }, "suffocation: head buried; digging it free");
    const tool = (bot as { tool?: { equipForBlock?: (block: unknown) => Promise<void> } }).tool;
    void (async () => {
      try {
        // A route in flight would fight the dig for the controls and the block.
        (bot as { pathfinder?: { setGoal?: (goal: null) => void } }).pathfinder?.setGoal?.(null);
        await tool?.equipForBlock?.(block).catch(() => undefined);
        await bot.dig(block, true);
      } catch (err) {
        this.opts.logger.warn({ err: String(err) }, "suffocation: could not dig the head free");
      } finally {
        this.digging = false;
      }
    })();
  }
}

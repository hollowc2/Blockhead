import type { Bot } from "mineflayer";
import type { Logger } from "pino";
import { Vec3 } from "vec3";

const CHECK_INTERVAL_MS = 500;
/** Out of 20: at or below this with the head underwater, swim up. */
export const LOW_OXYGEN = 14;
/** Out of 20: at or below this the watch overrides a moving pathfinder. */
export const CRITICAL_OXYGEN = 6;
/** Keep swimming up until the air bar is this full again. */
const RECOVERED_OXYGEN = 19;

export interface BreathInput {
  alive: boolean;
  oxygen: number;
  headUnderwater: boolean;
  pathfinderMoving: boolean;
  surfacing: boolean;
}

/**
 * Pure decision: hold jump (swim up) or not. A route that cannot start from
 * water ends every task at once, and an idle bot sinks: on 2026-10-04 19:00
 * it sank from y=59 to y=49 between tasks and drowned with the coal haul.
 * A moving pathfinder owns the controls, so the watch only acts when idle.
 */
export function shouldSurface(input: BreathInput): boolean {
  if (!input.alive || !input.headUnderwater) return false;
  // Nearly out of air, breathing beats any route: a pathfinder stalled
  // underwater for 15 s with the watch standing aside, and the bot drowned
  // in the same flooded cave three times in 13 minutes (2026-10-22 14:03-14:16).
  if (input.pathfinderMoving && input.oxygen > CRITICAL_OXYGEN) return false;
  return input.surfacing ? input.oxygen < RECOVERED_OXYGEN : input.oxygen <= LOW_OXYGEN;
}

/** A block's bare name by integer cell, or null when unloaded. */
export type CellName = (x: number, y: number, z: number) => string | null;

const SWIMMABLE = /^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/;
const BREATHABLE = /^(air|cave_air)$/;
/** Cells searched for air under a ceiling: a few blocks of swimming, no more. */
const AIR_SEARCH_LIMIT = 300;

/**
 * Nearest breathable cell reachable by swimming from the head cell, or null.
 * Swimming straight up only works with open water overhead: on 2026-10-22
 * the bot drowned in a two-high flooded pocket under stone, with air two
 * blocks to the side.
 */
export function airPath(cell: CellName, head: { x: number; y: number; z: number }): { x: number; y: number; z: number }[] | null {
  const keyOf = (at: { x: number; y: number; z: number }): string => `${at.x},${at.y},${at.z}`;
  const parent = new Map<string, { x: number; y: number; z: number } | null>([[keyOf(head), null]]);
  const queue = [head];
  for (let i = 0; i < queue.length && parent.size < AIR_SEARCH_LIMIT; i++) {
    const at = queue[i]!;
    // Up first so open water overhead still means "swim up".
    for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]] as const) {
      const next = { x: at.x + dx, y: at.y + dy, z: at.z + dz };
      const key = keyOf(next);
      if (parent.has(key)) continue;
      const name = cell(next.x, next.y, next.z);
      if (name === null) continue;
      if (BREATHABLE.test(name)) {
        // Walk the parents back to the head; the head itself is the start.
        const path = [next];
        let cur: { x: number; y: number; z: number } | null = at;
        while (cur !== null) {
          if (keyOf(cur) !== keyOf(head)) path.push(cur);
          cur = parent.get(keyOf(cur)) ?? null;
        }
        return path.reverse();
      }
      if (SWIMMABLE.test(name)) {
        parent.set(key, at);
        queue.push(next);
      }
    }
  }
  return null;
}

/** Nearest breathable cell reachable by swimming from the head cell, or null. */
export function nearestAir(cell: CellName, head: { x: number; y: number; z: number }): { x: number; y: number; z: number } | null {
  const path = airPath(cell, head);
  return path === null ? null : path[path.length - 1]!;
}

/** Blocks above the head searched for a ceiling to dig through. */
const CEILING_SCAN = 3;
const FALLING = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;

/**
 * The ceiling block to dig for a pocket of air when no air is in swimming
 * reach: the first solid block within CEILING_SCAN above the head, or null
 * (open water above, unloaded, bedrock, a falling block, or lava beyond).
 * Water does not flow up into the opened cell, so it holds air.
 */
export function ceilingToDig(cell: CellName, head: { x: number; y: number; z: number }): { x: number; y: number; z: number } | null {
  for (let dy = 1; dy <= CEILING_SCAN; dy++) {
    const name = cell(head.x, head.y + dy, head.z);
    if (name === null) return null;
    if (BREATHABLE.test(name)) return null;
    if (SWIMMABLE.test(name)) continue;
    if (name === "bedrock" || FALLING.test(name) || /lava/.test(cell(head.x, head.y + dy + 1, head.z) ?? "")) return null;
    return { x: head.x, y: head.y + dy, z: head.z };
  }
  return null;
}

/** A body 0.6 wide clears a one-cell column only within this of its centre. */
const CENTRE_TOLERANCE = 0.2;
/** How close to a swum cell's centre before turning toward the next. */
const WAYPOINT_TOLERANCE = 0.25;

/** True when `position` stands within the open column above `air`, body and all. */
export function centredUnder(position: { x: number; z: number } | undefined | null, air: { x: number; z: number }): boolean {
  if (position === undefined || position === null) return true;
  return Math.abs(position.x - (air.x + 0.5)) <= CENTRE_TOLERANCE && Math.abs(position.z - (air.z + 0.5)) <= CENTRE_TOLERANCE;
}

export interface BreathWatchOptions {
  bot: Bot;
  logger: Logger;
}

/** Keeps an idle, submerged bot swimming up for air. */
export class BreathWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private surfacing = false;
  private treading = false;
  private escaping = false;
  /** The air cell an escape from under a ceiling is heading for. */
  private target: { x: number; y: number; z: number } | null = null;
  /** Steps through water toward `target`, recomputed when an escape starts. */
  private path: Array<{ x: number; y: number; z: number }> | null = null;
  private pathIndex = 0;
  /** A dig up through the ceiling is in flight. */
  private digging = false;

  constructor(private readonly opts: BreathWatchOptions) {}

  /**
   * True while the watch must keep the controls: swimming for air under a
   * ceiling, or nearly out of it. Routes wait on this (`setMovementHold`).
   */
  get holdingControls(): boolean {
    return this.surfacing && (this.escaping || (this.opts.bot.oxygenLevel ?? 20) <= CRITICAL_OXYGEN);
  }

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
    const entity = bot.entity;
    const eyes = entity?.position?.offset(0, 1.62, 0);
    const head = eyes === undefined ? null : bot.blockAt?.(eyes.floored()) ?? null;
    const alive = entity !== null && entity !== undefined && bot.health > 0;
    const headUnderwater = head !== null && /water|bubble_column/.test(head.name);
    const feetBlock = typeof entity?.position?.floored === "function" ? bot.blockAt?.(entity.position.floored()) ?? null : null;
    const feetInWater = Boolean((entity as { isInWater?: boolean } | null)?.isInWater) || (feetBlock !== null && /water|bubble_column/.test(feetBlock.name));
    const pathfinderMoving = (bot as { pathfinder?: { isMoving?: () => boolean } }).pathfinder?.isMoving?.() === true;
    const want = shouldSurface({
      alive,
      oxygen: bot.oxygenLevel ?? 20,
      headUnderwater,
      pathfinderMoving,
      surfacing: this.surfacing,
    });
    if (want && pathfinderMoving) {
      (bot as { pathfinder?: { setGoal?: (goal: null) => void } }).pathfinder?.setGoal?.(null);
      this.opts.logger.warn({ oxygen: bot.oxygenLevel }, "breath: out of air mid-route; dropping the route to surface");
    }
    if (want && eyes !== undefined) this.steerToAir(eyes.floored());
    else if (!want && this.escaping) this.stopEscape();
    // Re-press jump every check: a pathfinder reset clears all controls. Three
    // go_home tries reset it in the water at -39,61,-9, the watch thought it
    // was still swimming up, and the bot sank 6 blocks and drowned with the
    // iron it had just mined (death 535, 2026-12-10).
    // Once surfaced with feet still in water and idle, keep treading water so
    // the bot does not sink and repeat the low-air warning every ~8s.
    if (want) {
      this.treading = true;
      bot.setControlState("jump", true);
    } else {
      const keepTreading = alive && !pathfinderMoving && !headUnderwater && feetInWater && (this.surfacing || this.treading);
      if (keepTreading) {
        this.treading = true;
        bot.setControlState("jump", true);
      } else if (this.treading || this.surfacing) {
        this.treading = false;
        bot.setControlState("jump", false);
      }
    }
    if (want === this.surfacing) return;
    this.surfacing = want;
    if (want) this.opts.logger.warn({ oxygen: bot.oxygenLevel, at: entity?.position.floored() }, "breath: head underwater and low on air; swimming up");
  }

  /** Under a ceiling, swim sideways toward the nearest air instead of only up. */
  private steerToAir(head: { x: number; y: number; z: number }): void {
    const bot = this.opts.bot;
    const cell: CellName = (x, y, z) => bot.blockAt?.(new Vec3(x, y, z))?.name ?? null;
    const above = cell(head.x, head.y + 1, head.z);
    if (above === null || SWIMMABLE.test(above) || BREATHABLE.test(above)) {
      // The eyes clear the ceiling before the body does: at x=16.05 under an
      // overhang ending at x=16 the body still caught the ceiling, the watch
      // stopped steering, the bot drifted back under it, and it drowned there
      // twice (deaths 546, 548, 2026-12-11; reproduced locally). Keep going
      // until the body is centred under the open column.
      if (this.escaping && this.target !== null && !centredUnder(bot.entity?.position, this.target)) {
        this.steer(this.target);
        return;
      }
      if (this.escaping) this.stopEscape();
      return;
    }
    if (this.path === null || this.pathIndex >= this.path.length) {
      const path = airPath(cell, head);
      if (path === null || path.length === 0) {
        this.digUp(cell, head);
        return;
      }
      this.path = path;
      this.pathIndex = 0;
      this.target = path[path.length - 1]!;
      if (!this.escaping) this.opts.logger.warn({ at: head, air: this.target }, "breath: ceiling overhead; swimming sideways to air");
      this.escaping = true;
    }
    // A corner between the bot and the air cell defeats a straight-line aim:
    // 2026-12-24 it pressed into gravel at (508,342) for twelve hours,
    // while the air pocket (507,6,341) was four swum cells away around it.
    const position = bot.entity?.position;
    while (this.pathIndex < this.path.length - 1 && this.atWaypoint(position, this.path[this.pathIndex]!)) {
      this.pathIndex += 1;
    }
    this.steer(this.path[this.pathIndex]!);
  }

  /** True once the body's head cell is in `waypoint` and centred enough to turn. */
  private atWaypoint(position: { x: number; y: number; z: number } | undefined | null, waypoint: { x: number; y: number; z: number }): boolean {
    if (position === undefined || position === null) return false;
    const headY = Math.floor(position.y + 1.62);
    if (Math.floor(position.x) !== waypoint.x || Math.floor(position.z) !== waypoint.z) return false;
    if (headY !== waypoint.y && Math.floor(position.y) !== waypoint.y) return false;
    return Math.abs(position.x - (waypoint.x + 0.5)) <= WAYPOINT_TOLERANCE
      && Math.abs(position.z - (waypoint.z + 0.5)) <= WAYPOINT_TOLERANCE;
  }

  /**
   * No air within swimming reach: open a pocket in the ceiling. Death 685
   * (2026-12-15) was in a flooded crack at 479,57,352 under solid stone,
   * the open air one stone wall away; the search found none, and the watch
   * held jump against the ceiling until the bot drowned.
   */
  private digUp(cell: CellName, head: { x: number; y: number; z: number }): void {
    if (this.digging) return;
    const bot = this.opts.bot;
    const at = ceilingToDig(cell, head);
    if (at === null) return;
    const block = bot.blockAt?.(new Vec3(at.x, at.y, at.z));
    if (block === null || block === undefined) return;
    this.digging = true;
    this.opts.logger.warn({ at, block: block.name, oxygen: bot.oxygenLevel }, "breath: no air in reach; digging up through the ceiling");
    const tool = (bot as { tool?: { equipForBlock?: (block: unknown) => Promise<void> } }).tool;
    void (async () => {
      try {
        await tool?.equipForBlock?.(block).catch(() => undefined);
        await bot.dig(block, true);
      } catch (err) {
        this.opts.logger.warn({ err: String(err) }, "breath: could not dig up through the ceiling");
      } finally {
        this.digging = false;
      }
    })();
  }

  private steer(air: { x: number; y: number; z: number }): void {
    const bot = this.opts.bot;
    bot.lookAt?.(new Vec3(air.x + 0.5, air.y + 0.5, air.z + 0.5), true)?.catch(() => undefined);
    bot.setControlState("forward", true);
  }

  private stopEscape(): void {
    this.escaping = false;
    this.target = null;
    this.path = null;
    this.pathIndex = 0;
    this.opts.bot.setControlState("forward", false);
  }
}

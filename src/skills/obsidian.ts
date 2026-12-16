import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { findItem } from "../minecraft/inventory.js";
import { equipItem, useHeldItemToward } from "../minecraft/primitives.js";

/**
 * Obsidian casting for the nether portal (owner goal, 2026-12-15). Water
 * meeting a lava source turns it to obsidian. Probed on a local 1.21.4
 * server: a water bucket aimed at the bottom of a lava cell left obsidian
 * there at once, and water poured beside a two-cell pool flowed over both
 * and turned them; the poured source does not always land in the aimed
 * cell, so the water is found again and scooped back up. Only lava the bot
 * can see is used (no x-ray): a source with an open face.
 */

/** What casting needs to know about a block. */
export interface CastBlockInfo { name: string; boundingBox: string; level?: number }
export type CastBlockView = (x: number, y: number, z: number) => CastBlockInfo | null;

const FACES: readonly [number, number, number][] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

function isAir(block: CastBlockInfo | null): boolean {
  return block !== null && /^(air|cave_air)$/.test(block.name);
}

/** A lava source (level 0) with at least one open face: visible, not buried. */
export function isExposedLavaSource(view: CastBlockView, p: { x: number; y: number; z: number }): boolean {
  const block = view(p.x, p.y, p.z);
  if (block === null || block.name !== "lava" || (block.level ?? 0) !== 0) return false;
  return FACES.some(([dx, dy, dz]) => isAir(view(p.x + dx, p.y + dy, p.z + dz)));
}

/** Nearest and farthest a caster stands from the lava (horizontally). */
const STAND_MIN = 2;
const STAND_MAX = 3;

/**
 * Where to stand to cast onto `lava`: firm ground, two open cells for the
 * body, no lava touching the body or under the feet, and not below the
 * lava (water would run onto the caster, and a lava surface above is a
 * fall hazard). Nearest first; null when there is none.
 */
export function castStand(view: CastBlockView, lava: { x: number; y: number; z: number }): Vec3 | null {
  let best: { at: Vec3; d: number } | null = null;
  for (let dx = -STAND_MAX; dx <= STAND_MAX; dx++) {
    for (let dz = -STAND_MAX; dz <= STAND_MAX; dz++) {
      const d = Math.hypot(dx, dz);
      if (d < STAND_MIN || d > STAND_MAX + 0.5) continue;
      for (let dy = 0; dy <= 2; dy++) {
        const at = new Vec3(lava.x + dx, lava.y + dy, lava.z + dz);
        const floor = view(at.x, at.y - 1, at.z);
        if (floor === null || floor.boundingBox !== "block" || /lava|magma/.test(floor.name)) continue;
        if (!isAir(view(at.x, at.y, at.z)) || !isAir(view(at.x, at.y + 1, at.z))) continue;
        let hot = false;
        for (let ox = -1; ox <= 1 && !hot; ox++) for (let oy = -1; oy <= 2 && !hot; oy++) for (let oz = -1; oz <= 1 && !hot; oz++) {
          if (/lava/.test(view(at.x + ox, at.y + oy, at.z + oz)?.name ?? "")) hot = true;
        }
        if (hot) continue;
        if (best === null || d + dy < best.d) best = { at, d: d + dy };
        break;
      }
    }
  }
  return best?.at ?? null;
}

/** Water source blocks (level 0) within `radius` of `at`, nearest first. */
export function waterSourcesNear(view: CastBlockView, at: { x: number; y: number; z: number }, radius = 2): Vec3[] {
  const found: Vec3[] = [];
  for (let dx = -radius; dx <= radius; dx++) for (let dy = -1; dy <= radius; dy++) for (let dz = -radius; dz <= radius; dz++) {
    const block = view(at.x + dx, at.y + dy, at.z + dz);
    if (block?.name === "water" && (block.level ?? 0) === 0) found.push(new Vec3(at.x + dx, at.y + dy, at.z + dz));
  }
  return found.sort((a, b) => a.distanceTo(new Vec3(at.x, at.y, at.z)) - b.distanceTo(new Vec3(at.x, at.y, at.z)));
}

/** A block view over the live world, with fluid levels. */
export function botCastView(bot: Bot): CastBlockView {
  return (x, y, z) => {
    const block = bot.blockAt(new Vec3(x, y, z));
    if (block === null) return null;
    const level = /water|lava/.test(block.name) ? Number((block.getProperties?.() as { level?: number | string } | undefined)?.level ?? 0) : undefined;
    return { name: block.name, boundingBox: block.boundingBox, level };
  };
}

/**
 * A point to aim at on `cell`: just inside its open face that looks most
 * toward `eye`. Aimed at the centre of a water hole in the ground, the look
 * ray from beside it clipped the ground block first and the bucket stayed
 * empty (local probe, 2026-12-15).
 */
export function openFaceAim(view: CastBlockView, cell: { x: number; y: number; z: number }, eye: { x: number; y: number; z: number }): Vec3 {
  const centre = new Vec3(cell.x + 0.5, cell.y + 0.5, cell.z + 0.5);
  let best: { aim: Vec3; score: number } | null = null;
  for (const [dx, dy, dz] of FACES) {
    if (!isAir(view(cell.x + dx, cell.y + dy, cell.z + dz))) continue;
    const toward = new Vec3(eye.x - centre.x, eye.y - centre.y, eye.z - centre.z);
    const score = dx * toward.x + dy * toward.y + dz * toward.z;
    if (best === null || score > best.score) best = { aim: centre.offset(dx * 0.45, dy * 0.45, dz * 0.45), score };
  }
  return best?.aim ?? centre;
}

/**
 * Fill an empty bucket from the water source at `water`. True when a water
 * bucket is now carried.
 */
export async function fillWaterBucket(bot: Bot, water: Vec3, signal?: AbortSignal): Promise<boolean> {
  const bucket = findItem(bot, "bucket");
  if (bucket === null) return findItem(bot, "water_bucket") !== null;
  await equipItem(bot, bucket, signal);
  const eye = bot.entity.position.offset(0, 1.62, 0);
  await useHeldItemToward(bot, openFaceAim(botCastView(bot), water, eye), water, "air", signal);
  await new Promise((resolve) => setTimeout(resolve, 600));
  return findItem(bot, "water_bucket") !== null;
}

/**
 * Pour the carried water bucket onto `lava` (aimed at the bottom of its
 * cell), then scoop the water back up. Returns the cells around the lava
 * that are obsidian afterwards.
 */
export async function castObsidian(bot: Bot, lava: Vec3, signal?: AbortSignal): Promise<Vec3[]> {
  const water = findItem(bot, "water_bucket");
  if (water === null) return [];
  await equipItem(bot, water, signal);
  await useHeldItemToward(bot, new Vec3(lava.x + 0.5, lava.y + 0.02, lava.z + 0.5), lava, "water", signal);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  // Take the water back: left behind, it floods the workings.
  const view = botCastView(bot);
  for (const source of waterSourcesNear(view, lava)) {
    if (findItem(bot, "bucket") === null) break;
    await fillWaterBucket(bot, source, signal).catch(() => false);
  }
  const obsidian: Vec3[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++) {
    if (view(lava.x + dx, lava.y + dy, lava.z + dz)?.name === "obsidian") obsidian.push(lava.offset(dx, dy, dz));
  }
  return obsidian;
}

/**
 * A fast block view straight off the world's state ids, with fluid levels
 * (a level is the state's offset from its block's first state). Building a
 * Block for each of the thousands of cells a column search reads stalled
 * the event loop.
 */
export function fastCastView(bot: Bot): CastBlockView {
  const world = (bot as unknown as { world?: { getBlockStateId?: (p: Vec3) => number; getColumnAt?: (p: Vec3) => unknown } }).world;
  const registry = (bot as unknown as { registry?: { blocksByStateId?: Record<number, { name: string; boundingBox: string; minStateId?: number }> } }).registry;
  if (world?.getBlockStateId === undefined || world.getColumnAt === undefined || registry?.blocksByStateId === undefined) return botCastView(bot);
  const loaded = new Map<string, boolean>();
  return (x, y, z) => {
    const p = new Vec3(x, y, z);
    const chunk = `${x >> 4},${z >> 4}`;
    let has = loaded.get(chunk);
    if (has === undefined) { has = world.getColumnAt!(p) != null; loaded.set(chunk, has); }
    if (!has) return null;
    const id = world.getBlockStateId!(p);
    const def = registry.blocksByStateId![id];
    if (def === undefined) return null;
    const level = /^(water|lava)$/.test(def.name) && def.minStateId !== undefined ? id - def.minStateId : undefined;
    return { name: def.name, boundingBox: def.boundingBox, level };
  };
}

/** Columns searched for open water around a point, and how far up and down. */
const OPEN_WATER_RADIUS = 48;
const OPEN_WATER_ABOVE = 16;
const OPEN_WATER_BELOW = 24;

/**
 * The nearest still water open to the sky around `center`: in each column,
 * the first block below open air is a water source. Scanning every water
 * cell instead ran into the scan budget among thousands of river and cave
 * cells and came back empty with a pond 19 blocks from home (2026-12-16
 * 10:29).
 */
export function findOpenWater(view: CastBlockView, center: { x: number; y: number; z: number }, radius = OPEN_WATER_RADIUS): Vec3 | null {
  const cx = Math.floor(center.x), cy = Math.floor(center.y), cz = Math.floor(center.z);
  let best: { at: Vec3; d: number } | null = null;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      const across = Math.hypot(dx, dz);
      if (across > radius || (best !== null && across >= best.d)) continue;
      for (let y = cy + OPEN_WATER_ABOVE; y >= cy - OPEN_WATER_BELOW; y--) {
        const block = view(cx + dx, y, cz + dz);
        if (block === null) break;
        if (isAir(block)) continue;
        if (block.name === "water" && (block.level ?? 0) === 0) {
          const at = new Vec3(cx + dx, y, cz + dz);
          const d = at.distanceTo(new Vec3(cx, cy, cz));
          if (best === null || d < best.d) best = { at, d };
        }
        break;
      }
    }
  }
  return best?.at ?? null;
}


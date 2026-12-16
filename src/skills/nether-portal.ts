import { Vec3 } from "vec3";
import { baseLayoutFor } from "./base.js";
import type { HomeLocation } from "../minecraft/movement.js";

/**
 * Nether portal planning (owner goal, 2026-12-15: "look for obsidian so he
 * can construct a nether portal"). A portal is a 4-wide, 5-tall frame
 * around a 2x3 opening. Only the ten edge blocks must be obsidian; the four
 * corners may be any block, so they are cobblestone here: each side column
 * then stands on a corner and the frame goes up bottom-first with nothing to
 * scaffold. Pure: callers supply the block view.
 */

/** The obsidian a cornerless frame takes. */
export const PORTAL_OBSIDIAN = 10;
/** Corner blocks: any block lights the portal; cobblestone is always carried. */
export const PORTAL_CORNER_ITEM = "cobblestone";

export type PortalAxis = "x" | "z";

/** One block of the frame, in build order. */
export interface PortalBlock {
  at: Vec3;
  item: "obsidian" | typeof PORTAL_CORNER_ITEM;
}

export interface PortalPlan {
  /** Bottom-left outer corner (ground level, the lowest frame row). */
  origin: Vec3;
  axis: PortalAxis;
  /** Frame blocks in an order where each leans on ground or an earlier block. */
  blocks: PortalBlock[];
  /** The 2x3 opening the portal fills. */
  interior: Vec3[];
  /** Where to stand while building: in front of the opening, two blocks out. */
  stand: Vec3;
  /** Bottom obsidian block whose top face the flint and steel lights. */
  ignite: Vec3;
}

/** The frame with its bottom-left outer corner at `origin`, spanning +axis. */
export function portalPlan(origin: Vec3, axis: PortalAxis): PortalPlan {
  const at = (along: number, up: number): Vec3 => (axis === "x" ? origin.offset(along, up, 0) : origin.offset(0, up, along));
  const blocks: PortalBlock[] = [];
  // Bottom row: corners and the two obsidian between them, all on the ground.
  blocks.push({ at: at(0, 0), item: PORTAL_CORNER_ITEM }, { at: at(1, 0), item: "obsidian" }, { at: at(2, 0), item: "obsidian" }, { at: at(3, 0), item: PORTAL_CORNER_ITEM });
  // Sides, each column on its corner.
  for (let up = 1; up <= 3; up++) blocks.push({ at: at(0, up), item: "obsidian" }, { at: at(3, up), item: "obsidian" });
  // Top row: corners on the side columns, then the two obsidian between them.
  blocks.push({ at: at(0, 4), item: PORTAL_CORNER_ITEM }, { at: at(3, 4), item: PORTAL_CORNER_ITEM }, { at: at(1, 4), item: "obsidian" }, { at: at(2, 4), item: "obsidian" });
  const interior: Vec3[] = [];
  for (let up = 1; up <= 3; up++) for (const along of [1, 2]) interior.push(at(along, up));
  const front = axis === "x" ? new Vec3(0, 0, 2) : new Vec3(2, 0, 0);
  return { origin, axis, blocks, interior, stand: at(1, 0).plus(front), ignite: at(1, 0) };
}

/** What the site check needs to know about a block. */
export interface PortalBlockInfo { name: string; boundingBox: string }
export type PortalBlockView = (x: number, y: number, z: number) => PortalBlockInfo | null;

/** Nearest and farthest a portal stands from home (horizontally). */
const SITE_MIN = 6;
const SITE_MAX = 16;

function key(p: { x: number; y: number; z: number }): string {
  return `${p.x},${p.y},${p.z}`;
}

/**
 * A site near home for the portal: firm natural ground under the bottom row,
 * the whole 4x5 frame and the standing cell in front of it open air, clear
 * of the base and of crops. Nearest first; null when none in range.
 */
export function pickPortalSite(view: PortalBlockView, home: HomeLocation): PortalPlan | null {
  const layout = baseLayoutFor(home);
  const reserved = new Set<string>([...layout.wallCells, ...layout.doorCells, ...layout.roofCells].map(key));
  const hx = Math.floor(home.x), hy = Math.floor(home.y), hz = Math.floor(home.z);
  const open = (p: Vec3): boolean => {
    const block = view(p.x, p.y, p.z);
    return block !== null && block.boundingBox === "empty" && !/water|lava|fire|portal/.test(block.name) && !reserved.has(key(p));
  };
  const firm = (p: Vec3): boolean => {
    const block = view(p.x, p.y, p.z);
    return block !== null && block.boundingBox === "block" && !/farmland|leaves|glass|chest|bed|water|lava|sand|gravel/.test(block.name);
  };
  const candidates: { plan: PortalPlan; d: number }[] = [];
  for (let dx = -SITE_MAX; dx <= SITE_MAX; dx++) {
    for (let dz = -SITE_MAX; dz <= SITE_MAX; dz++) {
      const d = Math.hypot(dx, dz);
      if (d < SITE_MIN || d > SITE_MAX) continue;
      for (const axis of ["x", "z"] as const) {
        for (let dy = -3; dy <= 3; dy++) {
          const plan = portalPlan(new Vec3(hx + dx, hy + dy, hz + dz), axis);
          const bottom = plan.blocks.slice(0, 4).map((b) => b.at);
          if (!bottom.every((b) => firm(b.offset(0, -1, 0)))) continue;
          if (!plan.blocks.every((b) => open(b.at)) || !plan.interior.every(open)) continue;
          if (!firm(plan.stand.offset(0, -1, 0)) || !open(plan.stand) || !open(plan.stand.offset(0, 1, 0))) continue;
          candidates.push({ plan, d: d + Math.abs(dy) });
          break;
        }
      }
    }
  }
  candidates.sort((a, b) => a.d - b.d);
  return candidates[0]?.plan ?? null;
}

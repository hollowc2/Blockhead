import { chestOpenableAt } from "../minecraft/containers.js";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Item } from "prismarine-item";
import type { Logger } from "pino";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { TaskSignals } from "../agent/scheduler.js";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import type { SkillsRepository } from "../memory/skills.js";
import type { CollectResourceRunner } from "./collect-resource.js";
import type { HomeLocation } from "../minecraft/movement.js";
import { walkIntoReach, withoutPathfinderScaffolding, creativeFlyToAndWait, travelAndWait, travelHomeAndWait, doorwayDropLimit, withPathfinderDropLimit, isOwnFillBlock, withOwnFillDigging, type Location, type TravelWaitResult } from "../minecraft/movement.js";
import { craftItem, craftPlanks } from "../minecraft/crafting.js";
import { bareName, countLogs, countPlanks, isPlanksItemName, itemsSummary } from "../minecraft/inventory.js";
import {
  collectBlocks,
  findBlockNear,
  findBlocksNear,
  isAir,
  isPlaceableAir,
  isRawLog,
  isSolid,
  placeItemAt,
  type PlacementSpot,
  isInteractableBlock,
  pickUpDropsNear,
} from "../minecraft/world.js";
import { ChatThrottle, gameChatBudgetAllows, withTimeout, type SkillResult } from "./skill-library.js";
import { cancelCollection, collectBlockOperation, digBlock, digOwnBuildBlock, equipToolForBlock } from "../minecraft/primitives.js";
import { isNaturalBlock } from "../minecraft/natural-blocks.js";
import { isProtectedFixtureName } from "../terrain/classification.js";

/**
 * Plank blueprints accept any wood: a birch-forest bot builds the same house
 * from birch planks instead of stalling on oak.
 */
export function materialMatches(actual: string, material: string): boolean {
  if (actual === material) return true;
  if (material.endsWith("_planks")) return actual.endsWith("_planks");
  const woodenDoor = (name: string): boolean => name.endsWith("_door") && !name.startsWith("iron_") && !name.includes("trapdoor");
  return woodenDoor(material) && woodenDoor(actual);
}

/** Throwaway blocks used to shore up a wall cell over a dip. */
const SUPPORT_FILL = ["dirt", "cobblestone", "cobbled_deepslate", "stone", "andesite", "diorite", "granite", "netherrack"];
import { isCreativeMode, provideCreativeItem } from "../minecraft/mode.js";
import type { BuildingDesign } from "../building/schema.js";
import { compileBuildingDesign, type Blueprint } from "../building/compiler.js";
import { DEFAULT_BUILDING_LIMITS } from "../building/validation.js";
import type { BlockerExplanation } from "../agent/blockers.js";
import { withTravel } from "./reasons.js";

/**
 * The centralized stockpile base (spec 4.3 "improve basic infrastructure"):
 * a deterministic shed anchored on the home column. Every stockpile object —
 * the chest row, the crafting table, the furnace — has a fixed slot inside,
 * so storage and stations stop piling up "in one spot" and instead build
 * one organized stockpile at the base. The structure itself is a two-high
 * plank shell with a flat roof and an oak door, built incrementally and
 * resumable across runs (a paused build continues, never restarts).
 *
 * Three layers, matching every other skill: deterministic layout code here,
 * executed by the `build_base` runner through the TaskDispatcher, probed
 * each idle tick by the background loop.
 */

// --- deterministic layout constants ---

/** Half-width of the interior pad: offsets -2..2 -> a 5x5 floor. */
export const BASE_INTERIOR_RADIUS = 2;
/** Wall ring cells sit one block outside the interior pad. */
const BASE_EXTENT = BASE_INTERIOR_RADIUS + 1;
/** Two-high plank walls — an oak door needs a 2-block gap. */
export const BASE_WALL_HEIGHT = 2;
/** One door consumes 6 planks (the 3x3 recipe). */
export const DOOR_PLANK_COST = 6;

/** Wall-clock budget for one trip home (mirrors the other home skills). */
const TRAVEL_TIMEOUT_MS = 120_000;
/** Wall-clock budget for one plank-log collection pass. */
const COLLECT_TIMEOUT_MS = 240_000;
/** Radius where the log search starts; doubles up to MAX_LOG_SEARCH_RADIUS. */
const LOG_SEARCH_RADIUS = 48;
/** Largest radius the base builder's log search reaches. */
const MAX_LOG_SEARCH_RADIUS = 256;
/** Candidate log positions considered per search radius. */
const CANDIDATES_PER_RADIUS = 24;
/** Scan radius for an already-placed home crafting table (door recipe). */
const TABLE_SCAN_RADIUS = 16;
/** Mineflayer cannot place a block from arbitrarily far away. */
// The server's creative interaction check is stricter than the target-cell
// distance used by the old movement guard. Leave a small margin around the
// reference face so a packet is not rejected at the edge of reach.
const SIMPLE_BUILD_PLACE_REACH = 4.0;
const SIMPLE_BUILD_APPROACH_RANGE = 2.5;
const CREATIVE_FLIGHT_TIMEOUT_MS = 8_000;

// --- pure layout (unit-tested) ---

/** Every stockpile position of the base, in absolute block coordinates. */
export interface BaseLayout {
  /** Ground level of the pad (the home column's Y). */
  floorY: number;
  /**
   * Plank wall cells to build, bottom layer first, then the top layer. The
   * door gap is excluded: the structure's entrance.
   */
  wallCells: Vec3[];
  /** The 2-high door gap cells on the front (+Z) face. */
  doorCells: Vec3[];
  /**
   * The interior pad's floor, one below `floorY`. Natural ground serves as
   * the floor; only open cells are built, in planks. On 2026-12-19 the
   * ground under the house had been dug away, home floated over a five-deep
   * pit, and every trip home aimed for the roof instead.
   */
  floorCells: Vec3[];
  /**
   * Flat roof cells over the pad, ordered so every roof cell already has a
   * placed neighbor when it is built: the outer ring first, then the
   * interior rows west-to-east and back-to-front.
   */
  roofCells: Vec3[];
  /**
   * Stockpile chest slots along the back (-Z) wall, center slot first. Each
   * slot is two cells from its neighbors, so placed chests can never merge
   * into a double chest (which one registry row cannot represent).
   */
  chestSlots: Vec3[];
  /** Fixed crafting-table slot (front-left inside, beside the door). */
  tableSlot: Vec3;
  /** Fixed furnace slot (front-right inside, beside the door). */
  furnaceSlot: Vec3;
}

/**
 * The complete blueprint for one base, anchored on the home column. Pure:
 * the only inputs are the home coordinate and the layout constants.
 */
export function baseLayoutFor(home: HomeLocation): BaseLayout {
  const cx = Math.floor(home.x);
  const cz = Math.floor(home.z);
  const floorY = Math.floor(home.y);

  // Walls: the ring at |dx| or |dz| == BASE_EXTENT, two layers high, minus
  // the door gap on the front face (+Z, at the home column's X).
  const doorCells = [new Vec3(cx, floorY, cz + BASE_EXTENT), new Vec3(cx, floorY + 1, cz + BASE_EXTENT)];
  const wallCells: Vec3[] = [];
  for (let layer = 0; layer < BASE_WALL_HEIGHT; layer++) {
    for (let dx = -BASE_EXTENT; dx <= BASE_EXTENT; dx++) {
      for (let dz = -BASE_EXTENT; dz <= BASE_EXTENT; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== BASE_EXTENT) continue;
        if (dx === 0 && dz === BASE_EXTENT) continue; // door gap
        wallCells.push(new Vec3(cx + dx, floorY + layer, cz + dz));
      }
    }
  }

  // Roof: the whole pad one block above the walls. Ring cells first (they
  // lean on the wall tops), then the inner rows west-to-east, back-to-front
  // (each inner cell leans on its already-placed western neighbor).
  const roofCells: Vec3[] = [];
  for (let dx = -BASE_EXTENT; dx <= BASE_EXTENT; dx++) {
    for (let dz = -BASE_EXTENT; dz <= BASE_EXTENT; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) === BASE_EXTENT) {
        roofCells.push(new Vec3(cx + dx, floorY + BASE_WALL_HEIGHT, cz + dz));
      }
    }
  }
  for (let dz = -BASE_INTERIOR_RADIUS; dz <= BASE_INTERIOR_RADIUS; dz++) {
    for (let dx = -BASE_INTERIOR_RADIUS; dx <= BASE_INTERIOR_RADIUS; dx++) {
      roofCells.push(new Vec3(cx + dx, floorY + BASE_WALL_HEIGHT, cz + dz));
    }
  }

  // Stockpile: three chests in a row against the back wall, center first;
  // crafting table and furnace on the two front-inside floor slots.
  const chestSlots = [
    new Vec3(cx, floorY, cz - BASE_INTERIOR_RADIUS),
    new Vec3(cx - BASE_INTERIOR_RADIUS, floorY, cz - BASE_INTERIOR_RADIUS),
    new Vec3(cx + BASE_INTERIOR_RADIUS, floorY, cz - BASE_INTERIOR_RADIUS),
  ];
  const tableSlot = new Vec3(cx - 1, floorY, cz + 1);
  const furnaceSlot = new Vec3(cx + 1, floorY, cz + 1);

  // Floor: the interior pad, doorway side first so each cell leans on the
  // doorway's floor or on one placed before it.
  const floorCells: Vec3[] = [];
  for (let dz = BASE_INTERIOR_RADIUS; dz >= -BASE_INTERIOR_RADIUS; dz--) {
    for (const dx of [0, -1, 1, -2, 2]) floorCells.push(new Vec3(cx + dx, floorY - 1, cz + dz));
  }

  return { floorY, wallCells, doorCells, roofCells, floorCells, chestSlots, tableSlot, furnaceSlot };
}

/** Within this many blocks of home a floor repair may start without arriving. */
const FLOOR_REPAIR_RADIUS = 12;

function nearHome(bot: Bot, home: HomeLocation): boolean {
  const p = bot.entity?.position;
  return p !== undefined && Math.hypot(p.x - home.x, p.z - home.z) <= FLOOR_REPAIR_RADIUS && Math.abs(p.y - home.y) <= 8;
}

/** True when a block is a walk-through door (any wood, never a trapdoor). */
function isDoorBlock(block: Block | null): boolean {
  if (block === null) return false;
  const name = block.name.replace(/^minecraft:/, "");
  return name.endsWith("_door") && !name.endsWith("trapdoor");
}

/** The carried door item, or null when none is held. */
/**
 * The door the carried planks make: the species with the most planks (a
 * door takes 6 of one kind). Always asking for an oak door failed with 15
 * birch planks in hand, and build_base looped on "missing ingredients for
 * 'oak_door'" (2026-10-05 10:10-10:17).
 */
export function doorForPlanks(items: readonly { name: string; count: number }[]): string {
  const planks = new Map<string, number>();
  for (const item of items) {
    const name = item.name.replace(/^minecraft:/, "");
    if (isPlanksItemName(name)) planks.set(name, (planks.get(name) ?? 0) + item.count);
  }
  let best = "oak_planks";
  let most = 0;
  for (const [name, count] of planks) if (count > most) { best = name; most = count; }
  return best.replace(/_planks$/, "_door");
}

/** A design slice starts when the bot stands this close to the build's origin, anchor reached or not. */
const DESIGN_SITE_NEAR = 8;

/** Tree trunks a development building may fell inside its own volume. */
const TREE_TRUNK = /_log$|_wood$/;

function findDoorItem(bot: Bot): Item | null {
  for (const item of bot.inventory.items()) {
    const name = item.name.replace(/^minecraft:/, "");
    if (name.endsWith("_door") && !name.endsWith("trapdoor")) return item;
  }
  return null;
}

/** The first carried plank stack ("oak_planks", "spruce_planks", ...). */
function findPlanksItem(bot: Bot): Item | null {
  const items = bot.inventory.items();
  for (const item of items) {
    if (isPlanksItemName(item.name)) return item;
  }
  return null;
}

/** Shared creative provisioning adapter; callers never receive an unconfirmed local Item. */
async function ensureCreativeItem(bot: Bot, itemName: string, quantity: number, signal: AbortSignal | undefined, log: Logger, approvedMaterials?: readonly string[]): Promise<Item | null> {
  const result = await provideCreativeItem(bot, itemName, quantity, signal, approvedMaterials === undefined ? undefined : { approvedMaterials });
  if (!result.ok) log.warn({ ...result.diagnostics }, "creative material provisioning failed");
  return result.ok ? result.item : null;
}

// --- measurement (structure completeness) ---

export interface StructureMeasurement {
  /** Wall cells that are still air (placeable). */
  missingWalls: number;
  /** Floor cells that are open (air or liquid): the pad has a hole. */
  missingFloor: number;
  /** Roof cells that are still air (placeable). */
  missingRoof: number;
  /** True when the door gap is empty and a door can be placed. */
  doorMissing: boolean;
  /** The door stands turned a quarter across its doorway and needs re-hanging. */
  doorTurned?: boolean;
  /** The doorway has no floor; a door cannot attach to a side wall. */
  doorSupportMissing: boolean;
  /**
   * Cells that are neither air nor a usable material — an unloaded chunk or
   * a foreign block. Never placeable without demolition; the builder counts
   * them so it does not mistake a blocked base for a complete one.
   */
  blocked: number;
  /** Planks for walls, roof, doorway floor, and the door recipe. */
  planksNeeded: number;
  /** True when a build/repair run has something to do. */
  needsWork: boolean;
}

/** How much of the base shell still needs building. Pure over `blockAt`. */
/**
 * The base is laid out from home's Y, so every home-Y correction (97, 103,
 * then 100 at the forest base) started another wall-and-roof shell at the
 * new height, layering the house until no door was walkable. When a mostly
 * built base already stands a few blocks above or below, report its offset
 * instead of starting a second one.
 */
export function displacedBaseAt(bot: Bot, home: HomeLocation): { dx: number; dy: number; dz: number } | null {
  const shellMissing = (dx: number, dy: number, dz: number): number => {
    const layout = baseLayoutFor({
      ...home,
      x: Math.floor(home.x) + dx,
      y: Math.floor(home.y) + dy,
      z: Math.floor(home.z) + dz,
    });
    const m = measureStructure(bot, layout);
    // Foreign blocks count too: a layout buried in another floor is not a base.
    return Math.min(1, (m.missingWalls + m.missingRoof + m.blocked) / (layout.wallCells.length + layout.roofCells.length));
  };
  const here = shellMissing(0, 0, 0);
  if (here <= 0.5) return null;
  for (const dy of [-1, 1, -2, 2, -3, 3, -4, 4]) {
    if (shellMissing(0, dy, 0) <= 0.25) return { dx: 0, dy, dz: 0 };
  }
  for (let dx = -3; dx <= 3; dx++) {
    for (let dz = -3; dz <= 3; dz++) {
      if (dx === 0 && dz === 0) continue;
      for (const dy of [0, -1, 1, -2, 2]) {
        if (shellMissing(dx, dy, dz) <= 0.25) return { dx, dy, dz };
      }
    }
  }
  return null;
}

export function displacedBaseOffset(bot: Bot, home: HomeLocation): number | null {
  const at = displacedBaseAt(bot, home);
  return at !== null && at.dx === 0 && at.dz === 0 ? at.dy : null;
}

export function measureStructure(bot: Bot, layout: BaseLayout): StructureMeasurement {
  let missingWalls = 0;
  let missingRoof = 0;
  let missingFloor = 0;
  let blocked = 0;

  for (const cell of layout.floorCells ?? []) {
    const block = bot.blockAt(cell);
    if (block !== null && (isAir(block) || /water|lava/.test(block.name))) missingFloor++;
  }

  for (const cell of layout.wallCells) {
    const block = bot.blockAt(cell);
    if (block === null) {
      blocked++;
      continue;
    }
    if (isAir(block)) missingWalls++;
    else if (!isPlanksItemName(block.name)) blocked++;
  }
  for (const cell of layout.roofCells) {
    const block = bot.blockAt(cell);
    if (block === null) {
      blocked++;
      continue;
    }
    if (isAir(block)) missingRoof++;
    else if (!isPlanksItemName(block.name)) blocked++;
  }

  const lower = bot.blockAt(layout.doorCells[0]!);
  const upper = bot.blockAt(layout.doorCells[1]!);
  // A door needs the whole two-high gap. Something foreign in it (a plank
  // at 65,96,54, 2026-10-05) is blocked, not a missing door: breaking it is
  // out of scope, and counting it as missing re-ran build_base forever.
  for (const doorBlock of [lower, upper]) {
    if (doorBlock === null || (!isAir(doorBlock) && !isDoorBlock(doorBlock))) blocked++;
  }
  const doorMissing = lower !== null && upper !== null && isAir(lower) && isAir(upper);
  const turned = doorTurned(bot, layout.doorCells[0]!);

  const support = bot.blockAt(layout.doorCells[0]!.offset(0, -1, 0));
  const doorSupportMissing = doorMissing && isAir(support);
  if (doorMissing && !doorSupportMissing && (support === null || !isSolid(support))) blocked++;
  const planksNeeded = missingWalls + missingRoof + missingFloor + (doorMissing ? DOOR_PLANK_COST : 0) + Number(doorSupportMissing);
  return { missingWalls, missingRoof, missingFloor, doorMissing, doorTurned: turned, doorSupportMissing, blocked, planksNeeded, needsWork: planksNeeded > 0 || blocked > 0 || turned };
}

// --- placement primitives ---

/** The six orthogonal neighbor directions. */
const ORTHOGONAL: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

function cellKey(cell: Vec3): string {
  return `${cell.x},${cell.y},${cell.z}`;
}

function blockName(block: Block | null): string {
  return block?.name?.replace(/^minecraft:/, "") ?? "null";
}

function targetHasExpectedBlock(block: Block | null, door: boolean): boolean {
  return door ? isDoorBlock(block) : block !== null && isPlanksItemName(block.name);
}

/**
 * A placement spot for `cell`: the solid block directly below when there is
 * one, else any solid (or this run's own placed) orthogonal neighbor, with
 * the face pointing from the reference toward the cell. Interior roof cells
 * have air below, so they lean on their neighbors; everything else stands
 * on the block below. Null when no reference is available this pass.
 */
function findReferenceFor(bot: Bot, cell: Vec3, placed: ReadonlySet<string>): Pick<PlacementSpot, "reference" | "face"> | null {
  // Right-clicking a door, chest, or table interacts with it instead of
  // placing against it, so those can never serve as a reference face.
  const below = bot.blockAt(cell.offset(0, -1, 0));
  if (below !== null && isSolid(below) && !isInteractableBlock(below)) {
    return { reference: below, face: new Vec3(0, 1, 0) };
  }
  for (const [dx, dy, dz] of ORTHOGONAL) {
    const neighbor = cell.offset(dx, dy, dz);
    const block = bot.blockAt(neighbor);
    if (block === null || isInteractableBlock(block)) continue;
    // Creative placement requires an authoritative solid reference. Preserve
    // the survival builder's existing placed-marker fallback for compatibility
    // with its delayed block-cache updates.
    if (!isSolid(block) && !(placed.has(cellKey(neighbor)) && !isCreativeMode(bot))) continue;
    return { reference: block, face: new Vec3(-dx, -dy, -dz) };
  }
  return null;
}

/** Conservative client-side reach check matching the block interaction ray. */
export function isPlacementWithinReach(bot: Bot, reference: Block, face: Vec3): boolean {
  const eye = bot.entity?.position.offset(0, 1.62, 0);
  return eye !== undefined && eye.distanceTo(reference.position.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5))) <= SIMPLE_BUILD_PLACE_REACH;
}

/**
 * True when a player standing with its feet at `position` overlaps `cell`
 * (the 0.6 x 1.8 hitbox). The server refuses to place a block there and the
 * client only sees the cell stay air.
 */
export function bodyOverlapsCell(position: Vec3, cell: Vec3): boolean {
  return cell.x + 1 > position.x - 0.3 && cell.x < position.x + 0.3
    && cell.z + 1 > position.z - 0.3 && cell.z < position.z + 0.3
    && cell.y + 1 > position.y && cell.y < position.y + 1.8;
}

/** How far around a target cell `placementStandSpots` looks for footing. */
const STAND_SPOT_RADIUS = 3;
const STAND_SPOT_DROP = 4;
/** Stand spots walked to before falling back to the fixed step-out offsets. */
const STAND_SPOT_TRIES = 4;
/** Budget for digging out the fill block underfoot (10 s by hand) and landing. */
const OWN_FILL_DROP_TIMEOUT_MS = 20_000;

/**
 * Standing spots (feet positions, cell centres) from which `cell` can be
 * placed: open feet and head room over a solid floor, a body clear of the
 * cell, and the reference face within placement reach. Nearest to the bot
 * first. A stray block in the home column lifted the bot one block, its
 * head filled the last roof cell above home, and build_base asked the server
 * for a plank inside its own hitbox every half hour for days (2026-11-17 to
 * 11-23); the fixed two-block step-out offsets were all walled in by the
 * shell, so this searches for footing the reference can be reached from.
 */
export function placementStandSpots(bot: Bot, cell: Vec3, support: Pick<PlacementSpot, "reference" | "face"> | null, maxRise = 0): Vec3[] {
  const target = support === null
    ? cell.offset(0.5, 0.5, 0.5)
    : support.reference.position.offset(0.5, 0.5, 0.5).plus(support.face.scaled(0.5));
  const open = (block: Block | null): boolean => block !== null && block.boundingBox === "empty" && !/water|lava|fire/.test(block.name);
  const spots: Vec3[] = [];
  for (let dx = -STAND_SPOT_RADIUS; dx <= STAND_SPOT_RADIUS; dx++) {
    for (let dz = -STAND_SPOT_RADIUS; dz <= STAND_SPOT_RADIUS; dz++) {
      for (let dy = -STAND_SPOT_DROP; dy <= maxRise; dy++) {
        const feet = cell.offset(dx, dy, dz);
        const stand = feet.offset(0.5, 0, 0.5);
        if (bodyOverlapsCell(stand, cell)) continue;
        if (stand.offset(0, 1.62, 0).distanceTo(target) > SIMPLE_BUILD_PLACE_REACH) continue;
        if (!open(bot.blockAt(feet)) || !open(bot.blockAt(feet.offset(0, 1, 0))) || !isSolid(bot.blockAt(feet.offset(0, -1, 0)))) continue;
        spots.push(stand);
      }
    }
  }
  const self = bot.entity?.position;
  if (self !== undefined && self !== null) spots.sort((a, b) => a.distanceTo(self) - b.distanceTo(self));
  return spots;
}

/**
 * The bot's own fill block (cobblestone) it stands on, when digging it out
 * drops the bot one block onto solid ground, clear of `cell` and still in
 * reach of its reference face; else null. In production the pathfinder had
 * pillared two cobblestones into the home column, the bot stood on them with
 * its head in the last roof cell, and every way out was a 4-block drop the
 * pathfinder refuses (2026-11-17 to 11-23).
 */
export function ownFillUnderfoot(bot: Bot, cell: Vec3, support: Pick<PlacementSpot, "reference" | "face"> | null): Block | null {
  const p = bot.entity?.position;
  if (p === undefined || p === null) return null;
  // Only a bot standing squarely on one column falls when that block goes.
  const feet = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
  if (Math.floor(p.x - 0.3) !== feet.x || Math.floor(p.x + 0.3) !== feet.x || Math.floor(p.z - 0.3) !== feet.z || Math.floor(p.z + 0.3) !== feet.z) return null;
  const fill = bot.blockAt(feet.offset(0, -1, 0));
  if (fill === null || !isSolid(fill) || !isOwnFillBlock(fill.name)) return null;
  if (!isSolid(bot.blockAt(feet.offset(0, -2, 0)))) return null;
  const lower = new Vec3(p.x, feet.y - 1, p.z);
  if (bodyOverlapsCell(lower, cell)) return null;
  if (support !== null && lower.offset(0, 1.62, 0).distanceTo(support.reference.position.offset(0.5, 0.5, 0.5).plus(support.face.scaled(0.5))) > SIMPLE_BUILD_PLACE_REACH) return null;
  return fill;
}

/**
 * Equip `item` and place it at `cell` against the best available reference.
 * Returns the block the server ended up with, or null when nothing could be
 * equipped or placed.
 */
interface PlacementLogContext {
  logger?: Logger;
  approachIndex?: number;
  destination?: Vec3;
  travelStatus?: string;
}

async function placeAtCell(
  bot: Bot,
  item: Item,
  cell: Vec3,
  placed: ReadonlySet<string>,
  signal?: AbortSignal,
  context: PlacementLogContext = {},
  expected: (block: Block | null) => boolean = (block) => {
    const name = item.name.replace(/^minecraft:/, "");
    return name.endsWith("_door") ? isDoorBlock(block) : isPlanksItemName(block?.name ?? "");
  },
): Promise<Block | null> {
  const isDoor = item.name.endsWith("_door") && !item.name.endsWith("trapdoor");
  const below = isDoor ? bot.blockAt(cell.offset(0, -1, 0)) : null;
  const support = isDoor
    ? below !== null && isSolid(below) && !isInteractableBlock(below) ? { reference: below, face: new Vec3(0, 1, 0) } : null
    : findReferenceFor(bot, cell, placed);
  const before = bot.blockAt(cell);
  const inventoryBefore = bot.inventory.items().filter((carried) => carried.name === item.name).reduce((sum, carried) => sum + carried.count, 0);
  const baseLog = {
    target: { x: cell.x, y: cell.y, z: cell.z },
    targetBefore: blockName(before),
    support: support === null ? null : { x: support.reference.position.x, y: support.reference.position.y, z: support.reference.position.z, block: blockName(support.reference) },
    face: support === null ? null : { x: support.face.x, y: support.face.y, z: support.face.z },
    botPosition: bot.entity === null ? null : { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
    approachIndex: context.approachIndex ?? null,
    destination: context.destination === undefined ? null : { x: context.destination.x, y: context.destination.y, z: context.destination.z },
    travelStatus: context.travelStatus ?? null,
    inventoryBefore,
  };
  if (support === null) {
    context.logger?.warn({ ...baseLog, finalReason: "no authoritative support block" }, "simple build placement failed");
    return null;
  }
  const referenceFaceDistance = bot.entity === null ? null : bot.entity.position.offset(0, 1.62, 0).distanceTo(support.reference.position.plus(support.face.scaled(0.5)));
  if (!isPlacementWithinReach(bot, support.reference, support.face)) {
    context.logger?.warn({ ...baseLog, referenceFaceDistance, finalReason: "reference face out of reach" }, "simple build placement failed");
    return null;
  }
  const spot: PlacementSpot = { position: cell, ...support };
  let placeAccepted = false;
  const observations: Array<{ attempt: number; block: string; inventoryCount: number }> = [];
  const placedBlock = await placeItemAt(bot, item, spot, signal, {
    onPlaceAccepted: () => { placeAccepted = true; },
    onPoll: (observation) => observations.push({ attempt: observation.attempt, block: blockName(observation.block), inventoryCount: observation.inventoryCount }),
    // Creative placement is server-authoritative and retried by the caller.
    // Two short ticks are enough to observe a normal block update; keeping
    // the survival default avoids making ordinary building optimistic.
    ...(isCreativeMode(bot) ? { maxPolls: 3, pollIntervalMs: 50 } : {}),
  });
  if (placedBlock !== null && expected(placedBlock)) return placedBlock;
  const after = bot.blockAt(cell);
  const inventoryAfter = bot.inventory.items().filter((carried) => carried.name === item.name).reduce((sum, carried) => sum + carried.count, 0);
  context.logger?.warn({ ...baseLog, referenceFaceDistance, placeBlockReturned: placeAccepted, observations, targetAfter: blockName(after), inventoryAfter, finalReason: placedBlock === null ? "placement not observed after polling" : `wrong block observed: ${blockName(placedBlock)}` }, "simple build placement failed");
  return null;
}

/**
 * Creative flight does not need a scaffold, but one exact destination is
 * fragile around unloaded chunks and server collision corrections. These
 * points keep the placement reference inside the interaction radius while
 * approaching from several horizontal sides and from above.
 */
export async function placeStarterDoor(
  bot: Bot, item: Item, lower: Vec3, placed: ReadonlySet<string>, signal: AbortSignal | undefined, logger: Logger,
  actions: { travel?: typeof travelAndWait; place?: typeof placeAtCell } = {},
): Promise<{ block: Block | null; reason: string | null }> {
  let reason = "no reachable doorway approach";
  for (const [index, destination] of doorwayApproaches(bot, lower, placed).entries()) {
    if (signal?.aborted) return { block: null, reason: "interrupted" };
    const travel = await withPathfinderDropLimit(bot, doorwayDropLimit(bot.health ?? 20), () => (actions.travel ?? travelAndWait)(bot, destination, { range: 0.75, timeoutMs: 10_000, signal }));
    const context = { logger, approachIndex: index, destination, travelStatus: travel.status };
    logger.info({ target: lower, lower: blockName(bot.blockAt(lower)), upper: blockName(bot.blockAt(lower.offset(0, 1, 0))), support: blockName(bot.blockAt(lower.offset(0, -1, 0))), botPosition: bot.entity?.position, ...context, logger: undefined }, "base doorway approach");
    if (travel.status !== "arrived" && travel.status !== "already_there") { reason = `approach ${travel.status}`; continue; }
    if (isDoorBlock(bot.blockAt(lower)) && isDoorBlock(bot.blockAt(lower.offset(0, 1, 0)))) return { block: bot.blockAt(lower), reason: null };
    if (!isAir(bot.blockAt(lower)) || !isAir(bot.blockAt(lower.offset(0, 1, 0)))) return { block: null, reason: "doorway cells obstructed or unloaded" };
    const supportCell = lower.offset(0, -1, 0);
    if (isAir(bot.blockAt(supportCell))) {
      const plank = findPlanksItem(bot);
      if (plank === null) return { block: null, reason: "doorway floor needs one plank" };
      const support = await (actions.place ?? placeAtCell)(bot, plank, supportCell, placed, signal, context);
      if (support === null || !isSolid(support)) { reason = "could not verify doorway floor"; continue; }
    }
    const support = bot.blockAt(supportCell);
    if (support === null || !isSolid(support) || isInteractableBlock(support)) return { block: null, reason: "doorway needs a solid non-interactive floor" };
    await (actions.place ?? placeAtCell)(bot, item, lower, placed, signal, context);
    // The lower and upper block updates can arrive separately. Never retry
    // an accepted lower half just because its upper update is one tick late.
    for (let poll = 0; poll < 6; poll++) {
      if (signal?.aborted) return { block: null, reason: "interrupted" };
      const block = bot.blockAt(lower);
      if (isDoorBlock(block) && isDoorBlock(bot.blockAt(lower.offset(0, 1, 0)))) return { block, reason: null };
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    reason = "door placement was not verified in both cells";
  }
  return { block: null, reason };
}

/** The axis the way through a doorway runs along: between walls on x it is z. */
export function doorwayAxis(bot: Pick<Bot, "blockAt">, lower: Vec3): "x" | "z" | null {
  const solid = (dx: number, dz: number): boolean => isSolid(bot.blockAt(lower.offset(dx, 0, dz)));
  const alongZ = solid(1, 0) && solid(-1, 0);
  const alongX = solid(0, 1) && solid(0, -1);
  return alongZ === alongX ? null : alongZ ? "z" : "x";
}

/** True when the door standing at `lower` is turned across its doorway's axis. */
export function doorTurned(bot: Pick<Bot, "blockAt">, lower: Vec3): boolean {
  const door = bot.blockAt(lower);
  if (!isDoorBlock(door)) return false;
  const facing = String((door as Block).getProperties?.().facing ?? "");
  const axis = doorwayAxis(bot, lower);
  if (axis === null || facing === "") return false;
  return axis === "z" ? facing === "east" || facing === "west" : facing === "north" || facing === "south";
}

/** Walk to a real floor, not the air immediately outside the doorway. */
export function doorwayApproaches(bot: Bot, lower: Vec3, placed: ReadonlySet<string> = new Set()): Vec3[] {
  const floor = lower.offset(0, -1, 0);
  const reference = isAir(bot.blockAt(floor)) ? findReferenceFor(bot, floor, placed) : findReferenceFor(bot, lower, placed);
  const candidates: Vec3[] = [];
  if (reference !== null) {
    const face = reference.reference.position.offset(0.5, 0.5, 0.5).plus(reference.face.scaled(0.5));
    for (const dy of [0, -1]) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      // The bot must not occupy either half of the new door.
      if (dx === 0 && dz === 0) continue;
      // A door faces the way the bot looks as it places it: placed from the
      // side, the house door went in turned a quarter and, opened, lay across
      // its own doorway (2026-12-20). Stand in line with the way through.
      const axis = doorwayAxis(bot, lower);
      if ((axis === "z" && dx !== 0) || (axis === "x" && dz !== 0)) continue;
      const feet = lower.offset(dx, dy, dz);
      if (!isAir(bot.blockAt(feet)) || !isAir(bot.blockAt(feet.offset(0, 1, 0))) || !isSolid(bot.blockAt(feet.offset(0, -1, 0)))) continue;
      const destination = feet.offset(0.5, 0, 0.5);
      const eye = destination.offset(0, 1.62, 0);
      const delta = face.minus(eye);
      if (delta.norm() > SIMPLE_BUILD_PLACE_REACH) continue;
      let clear = true;
      const steps = Math.ceil(delta.norm() * 5);
      for (let i = 1; i < steps; i++) {
        const block = bot.blockAt(eye.plus(delta.scaled(i / steps)));
        if (block === null || (isSolid(block) && !block.position.equals(reference.reference.position))) { clear = false; break; }
      }
      if (clear) candidates.push(destination);
    }
  }
  const self = bot.entity?.position;
  if (self !== undefined && self !== null) candidates.sort((a, b) => a.distanceTo(self) - b.distanceTo(self));
  return candidates.length > 0 ? candidates.slice(0, 4) : [lower.offset(0.5, 0, 2.5), lower.offset(0.5, 0, -0.5)];
}

/**
 * Survival standing spots for placing `cell`, best first: just below it,
 * then on top of each solid side neighbour (a wall top or a placed roof
 * cell), where the feet are clear and there is room for a head.
 */
export function simpleBuildApproaches(bot: Pick<Bot, "blockAt">, cell: { x: number; y: number; z: number }): Location[] {
  const out: Location[] = [{ x: cell.x, y: cell.y - 1, z: cell.z }];
  const seen = new Set<string>([`${cell.x},${cell.y - 1},${cell.z}`]);
  const solid = (x: number, y: number, z: number): boolean => bot.blockAt(new Vec3(x, y, z))?.boundingBox === "block";
  const add = (x: number, y: number, z: number): void => {
    const key = `${x},${y},${z}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ x, y, z });
  };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const x = cell.x + dx, z = cell.z + dz;
    if (solid(x, cell.y, z) && !solid(x, cell.y + 1, z) && !solid(x, cell.y + 2, z)) add(x, cell.y + 1, z);
  }
  const extra: Array<{ x: number; y: number; z: number; dist: number }> = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      for (let dy = -2; dy <= 1; dy++) {
        const x = cell.x + dx, y = cell.y + dy, z = cell.z + dz;
        const key = `${x},${y},${z}`;
        if (seen.has(key)) continue;
        if (solid(x, y - 1, z) && !solid(x, y, z) && !solid(x, y + 1, z)) {
          extra.push({ x, y, z, dist: Math.hypot(dx, dy, dz) });
        }
      }
    }
  }
  extra.sort((a, b) => a.dist - b.dist);
  for (const spot of extra) {
    if (out.length >= 6) break;
    add(spot.x, spot.y, spot.z);
  }
  return out.slice(0, 6);
}

function creativePlacementApproaches(cell: Vec3): Vec3[] {
  return [
    // Below the target keeps the eye close to the top face of the support
    // block. This is the reliable pose for ground-level wall cells.
    new Vec3(cell.x, cell.y - 1, cell.z),
    // Level approaches keep a horizontal reference face inside the same
    // conservative server-side interaction radius.
    new Vec3(cell.x + 3, cell.y, cell.z),
    new Vec3(cell.x - 3, cell.y, cell.z),
    new Vec3(cell.x, cell.y, cell.z + 3),
    new Vec3(cell.x, cell.y, cell.z - 3),
  ];
}

/** A room/house gets a centered, two-block doorway on its front (+Z) wall. */
export function simpleStructureDoorCells(spec: SimpleStructureSpec): Vec3[] {
  if (spec.shape !== "room" || spec.width < 3 || spec.length < 1 || spec.height < 2) return [];
  const ox = Math.floor(spec.origin.x);
  const oy = Math.floor(spec.origin.y);
  const oz = Math.floor(spec.origin.z);
  const x = ox + Math.floor(spec.width / 2);
  const z = oz + spec.length - 1;
  return [new Vec3(x, oy, z), new Vec3(x, oy + 1, z)];
}

/**
 * The nearest free stockpile chest slot (air cell with a solid floor), or
 * null when every slot is occupied. Storage creation and the home-chest
 * restore route their chests here, so the stockpile grows at its
 * centralized location instead of a new scatter spot per chest.
 */
export function freeChestSlotSpot(bot: Bot, home: HomeLocation): PlacementSpot | null {
  const layout = baseLayoutFor(home);
  for (const slot of layout.chestSlots) {
    const cell = bot.blockAt(slot);
    if (cell !== null && !isPlaceableAir(cell)) continue; // occupied (a chest or anything else)
    const below = bot.blockAt(slot.offset(0, -1, 0));
    if (below === null || !isSolid(below)) continue;
    if (!chestOpenableAt(bot, slot)) continue; // a lid under a block never opens
    return { position: slot, reference: below, face: new Vec3(0, 1, 0) };
  }
  return null;
}

/**
 * The fixed crafting-table or furnace slot, when its cell is air with a
 * solid floor. Stations land on their own slot instead of joining the chest
 * pile, so one table and one furnace serve the base.
 */
export function stationSlotSpot(bot: Bot, home: HomeLocation, kind: "crafting_table" | "furnace"): PlacementSpot | null {
  const layout = baseLayoutFor(home);
  const slot = kind === "crafting_table" ? layout.tableSlot : layout.furnaceSlot;
  // Mineflayer cannot place a block into the cell occupied by the player.
  // This matters after a restart when the bot may spawn directly on the
  // station slot; let callers use their nearby fallback instead.
  if (bot.entity?.position.floored().equals(slot)) return null;
  const cell = bot.blockAt(slot);
  if (cell !== null && !isPlaceableAir(cell)) return null;
  const below = bot.blockAt(slot.offset(0, -1, 0));
  if (below === null || !isSolid(below) || isInteractableBlock(below)) return null;
  return { position: slot, reference: below, face: new Vec3(0, 1, 0) };
}

// --- the build_base runner ---

export interface BaseBuilderOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  bus: EventBus;
  /** Skill success records (spec 20.2). */
  skills: SkillsRepository;
  logger: Logger;
  /** Shared expedition gatherer used when the build needs raw logs. */
  collect: CollectResourceRunner;
}

export interface BaseBuildData {
  /** Planks the structure needed when the run began (0 when complete). */
  missingBefore: number;
  placedWalls: number;
  placedRoof: number;
  /** Floor holes filled this run. */
  placedFloor?: number;
  doorPlaced: boolean;
  /** Decorative room items placed during a house build. */
  decorated: number;
  /** Planks still missing after this run (partial builds resume later). */
  remaining: number;
  /** Exact blueprint coordinates still not verified in the world. */
  remainingCells?: Array<{ x: number; y: number; z: number }>;
  /** Times this task was cooperatively interrupted (Phase 8). */
  interruptions: number;
  /** What the build needed and lacked when it stopped (material failures only). */
  blocker?: BlockerExplanation;
}

/** Progress persisted as the task's resume state (Phase 8). */
export interface BaseResumeState {
  interruptions: number;
  phase?: string;
  placed?: number;
  total?: number;
}

export type SimpleStructureShape = "room" | "wall" | "tower" | "pyramid";
export interface SimpleStructureSpec {
  shape: SimpleStructureShape;
  width: number;
  height: number;
  length: number;
  material: "planks";
  anchor: "owner" | "current" | "home";
  origin: HomeLocation;
}

export interface SimpleStructureDecoration {
  position: Vec3;
  itemNames: string[];
  /** Windows replace a wall plank; the other decorations occupy air. */
  replaceExisting?: boolean;
}

export const MAX_SIMPLE_STRUCTURE_BLOCKS = 1024;

/** Generate only bounded, deterministic cells; no model-provided coordinates. */
export function simpleStructureCells(spec: SimpleStructureSpec): Vec3[] {
  const { width, height, length } = spec;
  if (![width, height, length].every(Number.isInteger)
    || width < 1 || width > 15 || length < 1 || length > 15 || height < 1 || height > 12) {
    throw new Error("dimensions must be whole numbers: width/length 1-15 and height 1-12");
  }
  if (spec.material !== "planks") throw new Error("material must be the approved 'planks' family");
  if (spec.shape === "wall" && length !== 1) throw new Error("wall length must be 1; width controls its span");
  if (spec.shape === "pyramid") {
    if (width % 2 === 0 || length % 2 === 0) throw new Error("pyramid width and length must be odd");
    const maxHeight = Math.ceil(Math.min(width, length) / 2);
    if (height > maxHeight) throw new Error(`pyramid height ${height} exceeds ${maxHeight} for that footprint`);
  }

  const ox = Math.floor(spec.origin.x);
  const oy = Math.floor(spec.origin.y);
  const oz = Math.floor(spec.origin.z);
  const cells: Vec3[] = [];
  const addRing = (x0: number, z0: number, w: number, l: number, y: number): void => {
    for (let x = x0; x < x0 + w; x++) {
      for (let z = z0; z < z0 + l; z++) {
        if (x === x0 || x === x0 + w - 1 || z === z0 || z === z0 + l - 1) cells.push(new Vec3(x, y, z));
      }
    }
  };
  if (spec.shape === "wall") {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) cells.push(new Vec3(ox + x, oy + y, oz));
  } else if (spec.shape === "pyramid") {
    for (let y = 0; y < height; y++) addRing(ox + y, oz + y, width - y * 2, length - y * 2, oy + y);
  } else {
    for (let y = 0; y < height; y++) addRing(ox, oz, width, length, oy + y);
    // Rooms and towers get a deterministic flat roof.
    for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) cells.push(new Vec3(ox + x, oy + height, oz + z));
  }
  const doorKeys = new Set(simpleStructureDoorCells(spec).map(cellKey));
  const unique = [...new Map(cells.map((cell) => [cellKey(cell), cell])).entries()]
    .filter(([key]) => !doorKeys.has(key))
    .map(([, cell]) => cell);
  if (unique.length > MAX_SIMPLE_STRUCTURE_BLOCKS) throw new Error(`blueprint has ${unique.length} blocks; maximum is ${MAX_SIMPLE_STRUCTURE_BLOCKS}`);
  return unique;
}

/**
 * The little house personality pass.  It is deliberately deterministic so a
 * reconnect resumes the same room rather than inventing a new layout.  The
 * palette is bright and expressive without making assumptions about the
 * player's identity: magenta/cyan/blue/yellow accents, plants, books, and
 * practical furniture make the room feel lived in.
 */
export function simpleStructureDecorations(spec: SimpleStructureSpec): SimpleStructureDecoration[] {
  if (spec.shape !== "room" || spec.width < 5 || spec.length < 5 || spec.height < 3) return [];
  const ox = Math.floor(spec.origin.x);
  const oy = Math.floor(spec.origin.y);
  const oz = Math.floor(spec.origin.z);
  const decorations: SimpleStructureDecoration[] = [];
  const add = (x: number, y: number, z: number, itemNames: string[], replaceExisting = false): void => {
    decorations.push({ position: new Vec3(x, y, z), itemNames, replaceExisting });
  };

  // Four windows, high enough to preserve the wall's lower trim.
  add(ox, oy + 1, oz + 2, ["glass_pane", "glass"], true);
  add(ox + spec.width - 1, oy + 1, oz + 2, ["glass_pane", "glass"], true);
  add(ox + 1, oy + 1, oz + spec.length - 1, ["glass_pane", "glass"], true);
  add(ox + spec.width - 2, oy + 1, oz + spec.length - 1, ["glass_pane", "glass"], true);

  // A functional but styled interior: bed, storage, work corner, reading
  // nook, and a few bright floor accents that read well in any wood species.
  add(ox + 1, oy, oz + 1, ["red_bed", "blue_bed", "white_bed"]);
  add(ox + 1, oy, oz + spec.length - 2, ["chest"]);
  add(ox + 2, oy, oz + spec.length - 2, ["crafting_table"]);
  add(ox + spec.width - 2, oy, oz + spec.length - 2, ["furnace"]);
  add(ox + spec.width - 2, oy, oz + 1, ["bookshelf", "bookshelf_block"]);
  add(ox + 2, oy, oz + 2, ["magenta_carpet", "purple_carpet", "red_carpet"]);
  add(ox + spec.width - 3, oy, oz + 2, ["cyan_carpet", "blue_carpet", "yellow_carpet"]);
  add(ox + 2, oy, oz + spec.length - 3, ["flower_pot"]);

  // Torches sit on the floor in open corners, so they work without needing a
  // special wall-face placement primitive.
  add(ox + 3, oy, oz + 2, ["torch"]);
  add(ox + spec.width - 3, oy, oz + 2, ["torch"]);
  add(ox + 3, oy, oz + spec.length - 3, ["torch"]);
  add(ox + spec.width - 3, oy, oz + spec.length - 3, ["torch"]);
  return decorations;
}

export interface BaseRunOptions {
  /** Cooperative signals from the owning scheduler task; null for unbound runs. */
  signals?: TaskSignals;
  /** Resume state from a paused run of the same task. */
  resumeState?: BaseResumeState | DesignSliceResumeState;
}

export interface DesignBuildData { operations: number; placed: number; remaining: number; estimate: Record<string, number>; interruptions: number; }

/** Durable cursor and aggregate counters for one bounded design slice. */
export interface DesignSliceResumeState extends BaseResumeState {
  projectId?: string;
  phaseId?: string;
  operationStart: number;
  operationEnd: number;
  currentOperationIndex: number;
  inspected: number;
  verified: number;
  placed: number;
}

export interface DesignSliceData {
  projectId?: string;
  phaseId: string;
  operationStart: number;
  operationEnd: number;
  inspected: number;
  verified: number;
  placed: number;
  remaining: number;
  firstUnresolvedOperationId?: string;
  shortages: Array<{ material: string; required: number; available: number }>;
  mismatchSamples: Array<{ operationId: string; expected: string; actual?: string }>;
  /** Last operation examined; useful when a slice yields before its end. */
  currentOperationIndex: number;
  interruptions: number;
  estimate: Record<string, number>;
}

export interface DesignSliceOptions extends BaseRunOptions {
  /**
   * Fell tree trunks standing in the build volume, like other natural cover:
   * only for the bot's own development buildings, whose sites are forest it
   * surveyed itself. An owner's build never clears logs (they may be built).
   */
  clearTrees?: boolean;
  phaseId: string;
  operationStart: number;
  operationEnd: number;
  projectId?: string;
  /** Maximum operations inspected in this invocation. Defaults to the range size. */
  maxOperations?: number;
  /** Wall-clock budget for this invocation. Defaults to five minutes. */
  maxElapsedMs?: number;
}

export interface DesignVerificationData {
  operationStart: number;
  operationEnd: number;
  inspected: number;
  verified: number;
  mismatches: Array<{ operationId: string; expected: string; actual?: string }>;
}

/**
 * Deterministic `build_base` skill: measure the shed, gather the missing
 * planks, place the walls, roof, and door in dependency order, and re-measure.
 * One run at a time; a paused build resumes from the same measurement.
 */
export class BaseBuilderRunner {
  private running = false;
  private signals: TaskSignals | null = null;
  private stopRequested = false;
  private interruptions = 0;

  /** Identical game-chat lines repeat at most once per window (spam-kick guard). */
  private readonly chatThrottle: ChatThrottle;

  constructor(private readonly opts: BaseBuilderOptions) {
    const throttleSeconds = opts.config.background?.announce_throttle_seconds ?? 30;
    this.chatThrottle = new ChatThrottle(throttleSeconds * 1000);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Build (or repair) the base shell. Idempotent: existing walls, roof, and
   * door are measured and skipped, so a half-built shed is finished by the
   * next run instead of rebuilt.
   */
  async run(options: BaseRunOptions = {}): Promise<SkillResult<BaseBuildData>> {
    if (this.running) {
      return {
        ok: false,
        status: "blocked",
        errorCode: "ALREADY_RUNNING",
        message: "already building the base",
      };
    }
    this.running = true;
    this.signals = options.signals ?? null;
    this.interruptions = options.resumeState?.interruptions ?? 0;
    this.stopRequested = false;
    try {
      return await this.execute();
    } finally {
      this.running = false;
      this.signals = null;
    }
  }

  /** Build a validated simple blueprint persisted in a build_structure task. */
  async runSimple(spec: SimpleStructureSpec, options: BaseRunOptions = {}): Promise<SkillResult<BaseBuildData>> {
    if (this.running) return { ok: false, status: "blocked", errorCode: "ALREADY_RUNNING", message: "another build is already running" };
    this.running = true;
    this.signals = options.signals ?? null;
    this.interruptions = options.resumeState?.interruptions ?? 0;
    this.stopRequested = false;
    const data: BaseBuildData = { missingBefore: 0, placedWalls: 0, placedRoof: 0, doorPlaced: false, decorated: 0, remaining: 0, interruptions: this.interruptions };
    try {
      // A `current` anchor is intentionally resolved when the task starts,
      // not when chat enqueues it. A foreground request may wait behind an
      // interrupt or a world-action cleanup, so the position captured by the
      // chat handler can already be stale by the time this runner owns the
      // bot. Staying at the task-start position also avoids an unnecessary
      // path back through terrain that may have changed meanwhile.
      const effectiveSpec: SimpleStructureSpec = spec.anchor === "current" && this.opts.bot.entity !== null
        ? {
          ...spec,
          origin: {
            x: this.opts.bot.entity.position.x,
            y: this.opts.bot.entity.position.y,
            z: this.opts.bot.entity.position.z,
            dimension: String(this.opts.bot.game.dimension ?? spec.origin.dimension).replace(/^minecraft:/, ""),
          },
        }
        : spec;
      let cells: Vec3[];
      try { cells = simpleStructureCells(effectiveSpec); }
      catch (err) { return this.fail(data, "NOT_READY", String(err instanceof Error ? err.message : err)); }
      const doorCells = simpleStructureDoorCells(effectiveSpec);
      const decorations = simpleStructureDecorations(effectiveSpec);
      const targetCells = [...cells, ...doorCells];
      const doorKeySet = new Set(doorCells.map(cellKey));
      if (this.opts.bot.entity === null) return this.fail(data, "NOT_READY", "bot is not spawned");
      const currentDimension = String(this.opts.bot.game.dimension ?? "").replace(/^minecraft:/, "");
      if (currentDimension !== effectiveSpec.origin.dimension.replace(/^minecraft:/, "")) {
        return this.fail(data, "PATH_UNREACHABLE", `structure is anchored in dimension '${effectiveSpec.origin.dimension}'`);
      }
      this.signals?.checkpoint({ interruptions: this.interruptions, phase: "traveling", placed: options.resumeState?.placed ?? 0, total: cells.length });
      if (effectiveSpec.anchor !== "current") {
        const approach: Location = { x: effectiveSpec.origin.x - 2, y: effectiveSpec.origin.y, z: effectiveSpec.origin.z - 2 };
        const travel = await this.travelToSimpleAnchor(approach, effectiveSpec.origin.dimension);
        if (this.stopRequested) return this.interrupted(data);
        if (travel.status !== "arrived" && travel.status !== "already_there") {
          return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not reach structure anchor: ${travel.status}`), travel);
        }
      }

      const blockedTarget = (cell: Vec3): boolean => {
        const block = this.opts.bot.blockAt(cell);
        if (block === null) return true;
        if (doorKeySet.has(cellKey(cell))) return !isAir(block) && !isDoorBlock(block);
        return !isAir(block) && !isPlanksItemName(block.name);
      };
      let blocked = targetCells.filter(blockedTarget);
      // A requested creative build owns its blueprint cells. Clear trees,
      // dirt, stone, or remnants of a previous structure in those cells so
      // one obstruction cannot abort the entire build. Unloaded cells remain
      // blocked because destroying an unknown block is unsafe.
      if (isCreativeMode(this.opts.bot)) {
        for (const cell of blocked) {
          const obstruction = this.opts.bot.blockAt(cell);
          if (obstruction === null || isAir(obstruction)) continue;
          await digBlock(this.opts.bot, obstruction, this.signals?.signal);
        }
        blocked = targetCells.filter(blockedTarget);
      }
      if (blocked.length > 0) {
        const first = blocked[0]!;
        return this.fail(data, "NOT_READY", `${blocked.length} blueprint cells are unloaded or occupied; first blocked cell is ${first.x},${first.y},${first.z}`);
      }
      let missing = targetCells.filter((cell) => !targetHasExpectedBlock(this.opts.bot.blockAt(cell), doorKeySet.has(cellKey(cell))));
      const missingPlanks = (): Vec3[] => cells.filter((cell) => !targetHasExpectedBlock(this.opts.bot.blockAt(cell), false));
      const missingDoors = (): Vec3[] => doorCells.filter((cell) => !targetHasExpectedBlock(this.opts.bot.blockAt(cell), true));
      data.missingBefore = missing.length;
      if (missing.length === 0 && missingDoors().length === 0) {
        const decorated = await this.decorateSimpleRoom(effectiveSpec, decorations, data);
        const message = decorated > 0
          ? `${spec.shape} is complete and decorated with ${decorated} house details.`
          : `${spec.shape} is already complete (${targetCells.length} blocks).`;
        this.announce(message);
        return { ok: true, status: "completed", data, message };
      }
      if (isCreativeMode(this.opts.bot)) {
        const supplied = await ensureCreativeItem(this.opts.bot, "oak_planks", missingPlanks().length, this.signals?.signal, this.opts.logger);
        if (supplied === null) {
          return this.fail(data, "INSUFFICIENT_MATERIALS", "creative mode did not provide enough oak planks");
        }
        if (missingDoors().length > 0 && await ensureCreativeItem(this.opts.bot, "oak_door", 1, this.signals?.signal, this.opts.logger) === null) {
          return this.fail(data, "INSUFFICIENT_MATERIALS", "creative mode did not provide an oak door");
        }
      } else if (missingPlanks().length > countPlanks(this.opts.bot)) {
        const shortfall = missingPlanks().length - countPlanks(this.opts.bot);
        const logsNeeded = Math.max(0, Math.ceil(shortfall / 4) - countLogs(this.opts.bot));
        if (logsNeeded > 0) {
          const gathered = await this.gatherLogs(logsNeeded);
          if (this.stopRequested) return this.interrupted(data);
          if (!gathered.ok) return this.failShortOfPlanks(data, missingPlanks().length, "RESOURCE_NOT_FOUND", gathered.reason);
        }
        const crafted = await craftPlanks(this.opts.bot, missingPlanks().length, this.signals?.signal);
        if (!crafted.ok) return this.failShortOfPlanks(data, missingPlanks().length, "INSUFFICIENT_MATERIALS", crafted.reason);
      }

      const placed = new Set<string>();
      let completed = targetCells.length - missing.length;
      let placedThisPass = 0;
      // A placement can be accepted by the server while its block update is
      // still in flight. Re-measure and retry each cell independently for a
      // bounded number of passes; every retry gets a fresh target and support
      // lookup rather than reusing stale block-cache state.
      for (let pass = 0; pass < 3; pass++) {
        let progressThisPass = 0;
        for (const cell of cells) {
          this.checkInterrupt({ phase: "placing", placed: completed, total: targetCells.length });
          if (this.stopRequested) return this.interrupted(data);
          if (targetHasExpectedBlock(this.opts.bot.blockAt(cell), false)) continue;
          const plank = isCreativeMode(this.opts.bot)
          ? await ensureCreativeItem(this.opts.bot, "oak_planks", 1, this.signals?.signal, this.opts.logger)
            : findPlanksItem(this.opts.bot);
          if (plank === null) break;
          if (await this.placeSimpleTarget(cell, plank, false, placed)) {
            placed.add(cellKey(cell));
            data.placedWalls += 1;
            placedThisPass += 1;
            progressThisPass += 1;
            completed += 1;
            this.signals?.checkpoint({ interruptions: this.interruptions, phase: "placing", placed: completed, total: targetCells.length });
          }
        }
        const doorItem = this.opts.bot.inventory.items().find((item) => bareName(item.name) === "oak_door") ?? null;
        if (doorItem !== null) {
          for (const cell of doorCells) {
            if (targetHasExpectedBlock(this.opts.bot.blockAt(cell), true)) continue;
            if (await this.placeSimpleTarget(cell, doorItem, true, placed)) {
              data.doorPlaced = true;
              placedThisPass += 1;
              progressThisPass += 1;
              completed += 1;
            }
          }
        }
        missing = targetCells.filter((cell) => !targetHasExpectedBlock(this.opts.bot.blockAt(cell), doorKeySet.has(cellKey(cell))));
        if (missing.length === 0 || progressThisPass === 0) break;
      }
      data.remaining = missing.length;
      data.remainingCells = missing.map((cell) => ({ x: cell.x, y: cell.y, z: cell.z }));
      if (placedThisPass === 0 && missing.length > 0) {
        this.opts.logger.warn({ remaining: data.remainingCells }, "simple build stopped with unverified blueprint cells");
        return this.fail(data, "NOT_READY", `could not place any of the ${missing.length} remaining ${spec.shape} blocks from the current area`);
      }
      const decorated = await this.decorateSimpleRoom(effectiveSpec, decorations, data);
      const message = missing.length === 0
        ? `Finished ${spec.shape}: ${cells.length} blocks plus ${decorated} windows, lights, and interior details.`
        : `${spec.shape} partially built: placed ${data.placedWalls}; ${missing.length}/${targetCells.length} blocks remain.`;
      this.announce(message);
      return { ok: true, status: missing.length === 0 ? "completed" : "partial", data, message };
    } finally {
      this.running = false;
      this.signals = null;
    }
  }

  /** Verify an exact operation range against the authoritative live world. */
  verifyDesignOperations(blueprint: Blueprint, operationStart = 0, operationEnd = blueprint.operations.length, maxMismatchSamples = 32): DesignVerificationData {
    const start = Math.max(0, Math.min(operationStart, blueprint.operations.length));
    const end = Math.max(start, Math.min(operationEnd, blueprint.operations.length));
    const mismatches: DesignVerificationData["mismatches"] = [];
    let verified = 0;
    for (let index = start; index < end; index += 1) {
      const operation = blueprint.operations[index]!;
      const superseded = blueprint.operations.slice(index + 1, end).some((candidate) =>
        (candidate.absolute?.x ?? blueprint.origin.x + candidate.x) === (operation.absolute?.x ?? blueprint.origin.x + operation.x)
        && (candidate.absolute?.y ?? blueprint.origin.y + candidate.y) === (operation.absolute?.y ?? blueprint.origin.y + operation.y)
        && (candidate.absolute?.z ?? blueprint.origin.z + candidate.z) === (operation.absolute?.z ?? blueprint.origin.z + operation.z));
      if (superseded) continue;
      const cell = new Vec3(operation.absolute?.x ?? blueprint.origin.x + operation.x, operation.absolute?.y ?? blueprint.origin.y + operation.y, operation.absolute?.z ?? blueprint.origin.z + operation.z);
      const block = this.opts.bot.blockAt(cell);
      const actual = block === null ? undefined : bareName(block.name);
      if (actual !== undefined && materialMatches(actual, operation.material)) verified += 1;
      else if (mismatches.length < maxMismatchSamples) mismatches.push({ operationId: operation.id, expected: operation.material, actual });
    }
    const inspected = blueprint.operations.slice(start, end).filter((operation, offset, range) => !range.slice(offset + 1).some((candidate) =>
      (candidate.absolute?.x ?? blueprint.origin.x + candidate.x) === (operation.absolute?.x ?? blueprint.origin.x + operation.x)
      && (candidate.absolute?.y ?? blueprint.origin.y + candidate.y) === (operation.absolute?.y ?? blueprint.origin.y + operation.y)
      && (candidate.absolute?.z ?? blueprint.origin.z + candidate.z) === (operation.absolute?.z ?? blueprint.origin.z + operation.z))).length;
    return { operationStart: start, operationEnd: end, inspected, verified, mismatches };
  }

  /** Execute one bounded, resumable range from an already-frozen blueprint. */
  async runDesignSlice(blueprint: Blueprint, options: DesignSliceOptions): Promise<SkillResult<DesignSliceData>> {
    // Navigation must not refill a cleared blueprint cell with a dirt pillar
    // between clearance and the intended placement. Explicit build support
    // remains owned and verified by this runner.
    return withoutPathfinderScaffolding(this.opts.bot, () => this.runDesignSliceWork(blueprint, options));
  }

  private async runDesignSliceWork(blueprint: Blueprint, options: DesignSliceOptions): Promise<SkillResult<DesignSliceData>> {
    if (this.running) return { ok: false, status: "blocked", errorCode: "ALREADY_RUNNING", message: "another build is already running" };
    const operationStart = Math.max(0, Math.min(options.operationStart, blueprint.operations.length));
    const operationEnd = Math.max(operationStart, Math.min(options.operationEnd, blueprint.operations.length));
    const resume = options.resumeState as Partial<DesignSliceResumeState> | undefined;
    const resumeCursor = resume?.operationStart === operationStart && resume.operationEnd === operationEnd
      ? Math.max(operationStart, Math.min(resume.currentOperationIndex ?? operationStart, operationEnd))
      : operationStart;
    const data: DesignSliceData = {
      projectId: options.projectId,
      phaseId: options.phaseId,
      operationStart,
      operationEnd,
      inspected: 0,
      verified: resume?.verified ?? 0,
      placed: resume?.placed ?? 0,
      remaining: operationEnd - resumeCursor,
      shortages: [],
      mismatchSamples: [],
      currentOperationIndex: resumeCursor,
      interruptions: resume?.interruptions ?? 0,
      estimate: blueprint.estimates.materials,
    };
    const startedAt = Date.now();
    const maxOperations = options.maxOperations ?? operationEnd - operationStart;
    const maxElapsedMs = options.maxElapsedMs ?? 5 * 60_000;
    const limits = { ...DEFAULT_BUILDING_LIMITS, allowedMaterials: this.opts.config.building?.allowed_materials ?? DEFAULT_BUILDING_LIMITS.allowedMaterials, allowDemolition: this.opts.config.building?.allow_demolition ?? false };
    const checkpoint = (operation: Blueprint["operations"][number]): boolean => {
      data.remaining = operationEnd - data.currentOperationIndex;
      const state: DesignSliceResumeState = {
        interruptions: this.interruptions,
        phase: operation.phase,
        placed: data.placed,
        total: operationEnd - operationStart,
        operationStart,
        operationEnd,
        currentOperationIndex: data.currentOperationIndex,
        inspected: data.inspected,
        verified: data.verified,
        projectId: options.projectId,
        phaseId: options.phaseId,
      };
      return this.signals?.checkpoint(state) ?? true;
    };
    this.running = true;
    this.signals = options.signals ?? null;
    this.stopRequested = false;
    this.interruptions = resume?.interruptions ?? 0;
    try {
      if (this.opts.bot.entity === null) return { ok: false, status: "failed", errorCode: "NOT_READY", message: "bot is not spawned", data };
      // A composed design may start above its anchor (an upstairs extension),
      // and later slices may be higher still. Approach the pending work's
      // elevation rather than returning to the ground-floor anchor each time.
      const pending = blueprint.operations[resumeCursor];
      const approachY = pending?.absolute?.y ?? blueprint.origin.y + (pending?.y ?? 0);
      const travel = await this.travelToSimpleAnchor(new Vec3(blueprint.origin.x - 2, approachY, blueprint.origin.z - 2), blueprint.origin.dimension);
      // Each placement walks into reach itself; the anchor only brings the
      // bot to the site. Standing on the windmill site 3.8 blocks from an
      // anchor it could not step to blocked the build (17:41, 2026-10-05).
      const self = this.opts.bot.entity?.position;
      const nearSite = self !== undefined && self !== null && Math.hypot(self.x - blueprint.origin.x, self.z - blueprint.origin.z) <= DESIGN_SITE_NEAR;
      if (travel.status !== "arrived" && travel.status !== "already_there" && !nearSite) return withTravel({ ok: false, status: "blocked", errorCode: "PATH_UNREACHABLE", message: `could not reach design anchor: ${travel.status}`, data }, travel);
      // A persisted cursor is historical evidence, not proof the world still
      // matches it. Refuse drift before making new changes, especially when
      // an owner has installed fixtures in a previously completed wall.
      if (resumeCursor > 0) {
        // A later operation in THIS slice may already have cut or replaced
        // its own structural cell before an interruption. Permit only those
        // exact cells in the old/air/new transition. Keep final verification
        // strict, and inspect every mismatch before filtering so a fixture
        // beyond the sample limit cannot be hidden by allowed transitions.
        const previous = this.verifyDesignOperations(blueprint, 0, resumeCursor, blueprint.operations.length);
        const replacements = blueprint.operations.slice(resumeCursor, operationEnd).filter((operation) => operation.replaceExisting);
        previous.mismatches = previous.mismatches.filter((mismatch) => {
          const original = blueprint.operations.find((operation) => operation.id === mismatch.operationId);
          if (original === undefined || !original.structural || original.replaceExisting || mismatch.actual === undefined) return true;
          const cell = new Vec3(original.absolute?.x ?? blueprint.origin.x + original.x, original.absolute?.y ?? blueprint.origin.y + original.y, original.absolute?.z ?? blueprint.origin.z + original.z);
          const transitioning = replacements.some((replacement) => sameOperationCell(blueprint, replacement, cell)
            && (["air", "cave_air", "void_air"].includes(mismatch.actual!) || materialMatches(mismatch.actual!, replacement.material)));
          if (transitioning) previous.verified += 1;
          return !transitioning;
        });
        if (previous.verified !== previous.inspected) {
          data.mismatchSamples.push(...previous.mismatches.slice(0, 32));
          data.firstUnresolvedOperationId = previous.mismatches[0]?.operationId;
          return { ok: false, status: "blocked", errorCode: "PROJECT_WORLD_CHANGED", retryable: false,
            message: `design completed prefix no longer matches the world (${previous.verified}/${previous.inspected}); inspect ${previous.mismatches.map((m) => `${m.operationId}: expected ${m.expected}, observed ${m.actual ?? "unloaded"}`).join("; ")}; preserve fixtures and reconcile before resuming`, data };
        }
      }
      // Keep a local record for the survival-mode delayed-cache fallback.
      // Creative mode still requires an authoritative server block, so this
      // never turns an unobserved placement into a success.
      const placed = new Set<string>();
      for (let index = resumeCursor; index < operationEnd; index += 1) {
        if (data.inspected >= maxOperations || Date.now() - startedAt >= maxElapsedMs) {
          data.currentOperationIndex = index;
          data.remaining = operationEnd - index;
          return { ok: false, status: "partial", retryable: true, message: `design slice yielded with ${data.remaining} operations remaining`, data };
        }
        const operation = blueprint.operations[index]!;
        data.currentOperationIndex = index;
        data.inspected += 1;
        const cell = new Vec3(operation.absolute?.x ?? blueprint.origin.x + operation.x, operation.absolute?.y ?? blueprint.origin.y + operation.y, operation.absolute?.z ?? blueprint.origin.z + operation.z);
        this.checkInterrupt({ phase: operation.phase, placed: data.placed, total: operationEnd - operationStart });
        if (this.stopRequested) return { ok: false, status: "interrupted", retryable: true, message: "design slice paused", data };
        // Placing the lower door fills both cells, but its acknowledgement
        // can reach Mineflayer before the upper block update. Wait for that
        // paired operation instead of provisioning/placing a second door on
        // the interactable lower half (which has no valid placement face).
        const below = cell.offset(0, -1, 0);
        const pairedLower = operation.material.endsWith("_door")
          && blueprint.operations.slice(0, index).some((candidate) => candidate.material.endsWith("_door") && materialMatches(candidate.material, operation.material) && sameOperationCell(blueprint, candidate, below))
          && materialMatches(bareName(this.opts.bot.blockAt(below)?.name ?? ""), operation.material);
        const beforeHalf = pairedLower ? this.opts.bot.blockAt(cell) : null;
        if (pairedLower && (beforeHalf === null || isAir(beforeHalf)) && !await this.waitForDesignDoorHalf(cell, operation.material)) {
          data.firstUnresolvedOperationId = operation.id;
          data.mismatchSamples.push({ operationId: operation.id, expected: operation.material, actual: bareName(this.opts.bot.blockAt(cell)?.name ?? "") || undefined });
          data.remaining = operationEnd - index;
          return { ok: false, status: "partial", errorCode: "PLACEMENT_FAILED", retryable: true, message: `design slice could not observe paired door half ${operation.id}`, data };
        }
        const existing = this.opts.bot.blockAt(cell);
        if (materialMatches(bareName(existing?.name ?? ""), operation.material)) {
          data.verified += 1;
          data.currentOperationIndex = index + 1;
          if (!checkpoint(operation)) return { ok: false, status: "interrupted", retryable: true, message: "design slice paused", data };
          continue;
        }
        // The bot's own buildings also take up its own lighting: a torch
        // home lighting had set on the open site blocked the second cottage
        // (86,96,51, 2026-10-05); lighting re-plans once the building stands.
        // ...and its own scaffolding: the pathfinder towers up on cobblestone
        // to reach high cells and leaves it standing, and a block of it in
        // the roof blocked the third cottage (48,99,74, 19:49).
        const clearable = (name: string): boolean => isNaturalBlock(name) || (options.clearTrees === true && (TREE_TRUNK.test(bareName(name)) || /^(wall_)?torch$/.test(bareName(name)) || /^(cobblestone|cobbled_deepslate)$/.test(bareName(name))));
        if (existing !== null && !isAir(existing) && !isCreativeMode(this.opts.bot) && clearable(existing.name)) {
          // Grass, dirt, or a stone bump where a wall goes is just uneven
          // ground: dig it out rather than abandoning the build.
          await this.clearNaturalCell(cell, clearable);
        }
        if (operation.replaceExisting === true && !isCreativeMode(this.opts.bot)) {
          // A door/window cut into a wall this blueprint built: break our
          // own block (never anything else) and place the replacement.
          const current = this.opts.bot.blockAt(cell);
          const ours = current !== null && !isAir(current)
            && blueprint.operations.slice(0, index).some((candidate) => candidate.replaceExisting !== true && sameOperationCell(blueprint, candidate, cell) && materialMatches(bareName(current.name), candidate.material));
          if (ours && await this.reachCell(cell)) {
            try {
              await equipToolForBlock(this.opts.bot, current!, this.signals?.signal).catch(() => undefined);
              await digOwnBuildBlock(this.opts.bot, current!, this.signals?.signal);
            } catch (err) {
              this.opts.logger.warn({ at: cell, block: current!.name, err: String(err) }, "build: could not cut in replacement");
            }
          }
        }
        const obstruction = this.opts.bot.blockAt(cell);
        if (obstruction !== null && !isAir(obstruction)) {
          const existing = obstruction;
          if (!isCreativeMode(this.opts.bot) || !limits.allowDemolition) {
            data.mismatchSamples.push({ operationId: operation.id, expected: operation.material, actual: bareName(existing.name) });
            data.firstUnresolvedOperationId = operation.id;
            data.remaining = operationEnd - index;
            return { ok: false, status: "blocked", errorCode: "OBSTRUCTION", message: `design blocked at ${cell.x},${cell.y},${cell.z} (${blueprint.origin.dimension}) by ${existing.name}; operation ${operation.id} requires ${operation.material}; ${isProtectedFixtureName(existing.name) ? "protected fixture: preserve it; owner must choose a different design or explicitly reconcile the site" : TREE_TRUNK.test(bareName(existing.name)) && options.clearTrees !== true ? "log ownership is ambiguous; tree clearance is not authorized for this build; owner must inspect and approve removal or change the design" : "clearance was not authorized or could not be verified; inspect access and protection before retrying"}`, data };
          }
          await digBlock(this.opts.bot, existing, this.signals?.signal);
        }
        let item = this.opts.bot.inventory.items().find((candidate) => bareName(candidate.name) === operation.material)
          ?? this.opts.bot.inventory.items().find((candidate) => materialMatches(bareName(candidate.name), operation.material))
          ?? null;
        if (item === null && isCreativeMode(this.opts.bot)) {
          const provisioned = await provideCreativeItem(this.opts.bot, operation.material, 1, this.signals?.signal, { approvedMaterials: limits.allowedMaterials });
          if (provisioned.ok) item = provisioned.item;
        }
        if (item === null) {
          const available = this.opts.bot.inventory.items().filter((candidate) => materialMatches(bareName(candidate.name), operation.material)).reduce((sum, candidate) => sum + candidate.count, 0);
          const required = blueprint.operations.slice(index, operationEnd).filter((candidate) => materialMatches(candidate.material, operation.material)).length;
          data.shortages = [{ material: operation.material, required, available }];
          data.firstUnresolvedOperationId = operation.id;
          data.remaining = operationEnd - index;
          return { ok: false, status: "blocked", errorCode: "INSUFFICIENT_MATERIALS", message: `missing approved material ${operation.material} at operation ${operation.id}`, data };
        }
        // A door is placed from its lower cell and fills both halves. For the
        // upper-half operation, (re)place the door at the lower cell when it
        // is not already there (e.g. a leaf block sat under the doorway).
        let placeCell = cell;
        if (operation.material.endsWith("_door") && !isCreativeMode(this.opts.bot)) {
          const below = cell.offset(0, -1, 0);
          const belowIsDoor = blueprint.operations.some((candidate) => candidate.material.endsWith("_door")
            && (candidate.absolute?.x ?? blueprint.origin.x + candidate.x) === below.x
            && (candidate.absolute?.y ?? blueprint.origin.y + candidate.y) === below.y
            && (candidate.absolute?.z ?? blueprint.origin.z + candidate.z) === below.z);
          const lower = this.opts.bot.blockAt(below);
          if (belowIsDoor && !materialMatches(bareName(lower?.name ?? ""), operation.material)) {
            if (lower !== null && !isAir(lower) && isNaturalBlock(lower.name)) await this.clearNaturalCell(below);
            placeCell = below;
          }
        }
        const upperDoorHalf = operation.material.endsWith("_door")
          && materialMatches(bareName(this.opts.bot.blockAt(placeCell.offset(0, -1, 0))?.name ?? ""), operation.material);
        if (operation.material.endsWith("_door") && !upperDoorHalf && !isCreativeMode(this.opts.bot)) {
          // Doors need a sturdy block underneath; leaves or air there make the
          // server refuse the placement. Swap in a solid block first.
          const supportCell = placeCell.offset(0, -1, 0);
          const support = this.opts.bot.blockAt(supportCell);
          if (support !== null && (isAir(support) || /_leaves$/.test(support.name))) {
            if (!isAir(support)) await this.clearNaturalCell(supportCell);
            await this.buildSupportColumn(placeCell, placed, true);
          }
          // The door's upper half needs air too: cut in our own wall block
          // or clear natural terrain there before placing the lower half.
          const headCell = placeCell.offset(0, 1, 0);
          const head = this.opts.bot.blockAt(headCell);
          if (head !== null && !isAir(head) && !materialMatches(bareName(head.name), operation.material)) {
            if (isNaturalBlock(head.name)) await this.clearNaturalCell(headCell);
            else if (blueprint.operations.slice(0, index).some((candidate) => candidate.replaceExisting !== true && sameOperationCell(blueprint, candidate, headCell) && materialMatches(bareName(head.name), candidate.material)) && await this.reachCell(headCell)) {
              try {
                await equipToolForBlock(this.opts.bot, head, this.signals?.signal).catch(() => undefined);
                await digOwnBuildBlock(this.opts.bot, head, this.signals?.signal);
              } catch (err) {
                this.opts.logger.warn({ at: headCell, block: head.name, err: String(err) }, "build: could not clear the door's upper cell");
              }
            }
          }
        }
        let placedBlock = await this.placeSimpleTarget(placeCell, item, operation.material.endsWith("door"), placed, (candidate) => materialMatches(bareName(candidate?.name ?? ""), operation.material));
        if (placedBlock && placeCell !== cell) placedBlock = materialMatches(bareName(this.opts.bot.blockAt(cell)?.name ?? ""), operation.material);
        if (!placedBlock && findReferenceFor(this.opts.bot, cell, placed) === null) {
          // Frozen compiler-1.0 projects may have deferred door/window cells
          // where this structural column needs support. Install only that
          // explicitly-deferred vertical chain, bottom-up, then retry. These
          // recovery blocks are observed placements but are not counted as
          // verified blueprint operations; their later replacement ops still
          // have to be observed independently.
          const recovered = await this.installDeferredReplacementSupports(blueprint, index, cell, item, operation.material, placed);
          if (recovered) placedBlock = await this.placeSimpleTarget(cell, item, false, placed, (candidate) => materialMatches(bareName(candidate?.name ?? ""), operation.material));
        }
        if (!placedBlock && findReferenceFor(this.opts.bot, cell, placed) === null && !isCreativeMode(this.opts.bot)) {
          // A wall cell over a dip: fill down to the ground with throwaway
          // blocks so the wall has something to stand on.
          if (await this.buildSupportColumn(cell, placed)) {
            placedBlock = await this.placeSimpleTarget(cell, item, operation.material.endsWith("door"), placed, (candidate) => materialMatches(bareName(candidate?.name ?? ""), operation.material));
          }
        }
        if (!placedBlock) {
          data.firstUnresolvedOperationId = operation.id;
          data.mismatchSamples.push({ operationId: operation.id, expected: operation.material, actual: bareName(this.opts.bot.blockAt(cell)?.name ?? "") || undefined });
          data.remaining = operationEnd - index;
          if (findReferenceFor(this.opts.bot, cell, placed) === null) {
            return { ok: false, status: "blocked", errorCode: "UNSUPPORTED_OPERATION", retryable: false, message: `design operation ${operation.id} has no authoritative support block at ${cell.x},${cell.y},${cell.z}`, data };
          }
          return { ok: false, status: "partial", errorCode: "PLACEMENT_FAILED", retryable: true, message: `design slice could not verify operation ${operation.id}`, data };
        }
        placed.add(cellKey(cell));
        data.placed += 1;
        data.verified += 1;
        data.currentOperationIndex = index + 1;
        if (!checkpoint(operation)) return { ok: false, status: "interrupted", retryable: true, message: "design slice paused", data };
      }
      data.remaining = 0;
      return { ok: true, status: "completed", message: `design slice verified ${data.verified} operations`, data };
    } finally {
      this.running = false;
      this.signals = null;
    }
  }

  /** Bounded authoritative observation; a lower-half acknowledgement is not proof of the upper half. */
  private async waitForDesignDoorHalf(cell: Vec3, material: string): Promise<boolean> {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (this.signals?.signal.aborted || this.stopRequested) return false;
      const block = this.opts.bot.blockAt(cell);
      if (materialMatches(bareName(block?.name ?? ""), material)) return true;
      if (block !== null && !isAir(block)) return false;
      if (attempt < 5) await new Promise<void>((resolve) => setTimeout(resolve, 150));
    }
    return false;
  }

  /** Get within reach of a cell (natural-terrain digging allowed on the way). */
  private async reachCell(cell: Vec3): Promise<boolean> {
    const bot = this.opts.bot;
    const center = cell.offset(0.5, 0.5, 0.5);
    const inReach = (): boolean => (bot.entity?.position.offset(0, 1.62, 0).distanceTo(center) ?? Infinity) <= 4.3;
    if (!inReach()) await travelAndWait(bot, cell, { range: 3, timeoutMs: 30_000, signal: this.signals?.signal });
    return inReach();
  }

  /** Dig natural terrain out of a blueprint cell (re-digging sand/gravel refills). */
  private async clearNaturalCell(cell: Vec3, clearable: (name: string) => boolean = isNaturalBlock): Promise<boolean> {
    const bot = this.opts.bot;
    if (!await this.reachCell(cell)) return false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const block = bot.blockAt(cell);
      if (block === null || isAir(block)) return true;
      if (!clearable(block.name)) return false;
      try {
        await equipToolForBlock(bot, block, this.signals?.signal).catch(() => undefined);
        // A non-natural block cleared here (its own scaffolding, torches,
        // felled trunks) is the bot's own: the plain dig was refused inside
        // the protected home region ("protected digging requires an active
        // bounded terrain authorization", 20:06).
        if (isNaturalBlock(block.name)) await digBlock(bot, block, this.signals?.signal);
        else await digOwnBuildBlock(bot, block, this.signals?.signal);
      } catch (err) {
        this.opts.logger.warn({ at: cell, block: block.name, err: String(err) }, "build: could not clear obstruction");
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const final = bot.blockAt(cell);
    return final === null || isAir(final);
  }

  /** Stack throwaway blocks under an unsupported cell down to solid ground. */
  private async buildSupportColumn(cell: Vec3, placed: Set<string>, allowPlanks = false): Promise<boolean> {
    const bot = this.opts.bot;
    const column: Vec3[] = [];
    let probe = cell.offset(0, -1, 0);
    for (let depth = 0; depth < 6; depth += 1) {
      const block = bot.blockAt(probe);
      if (block === null) return false;
      if (isSolid(block)) break;
      if (!isAir(block) && !isPlaceableAir(block)) return false;
      column.push(probe);
      probe = probe.offset(0, -1, 0);
    }
    if (column.length === 0 || column.length >= 6) return false;
    for (const support of column.reverse()) {
      const filler = bot.inventory.items().find((candidate) => SUPPORT_FILL.includes(bareName(candidate.name)))
        ?? (allowPlanks ? bot.inventory.items().find((candidate) => bareName(candidate.name).endsWith("_planks")) : undefined);
      if (filler === undefined) return false;
      if (!await this.reachCell(support)) return false;
      const below = bot.blockAt(support.offset(0, -1, 0));
      if (below === null || !isSolid(below)) return false;
      const result = await placeItemAt(bot, filler, { position: support, reference: below, face: new Vec3(0, 1, 0) }, this.signals?.signal);
      if (result === null || isAir(result)) return false;
      placed.add(cellKey(support));
    }
    return true;
  }

  private async installDeferredReplacementSupports(blueprint: Blueprint, operationIndex: number, target: Vec3, item: Item, material: string, placed: Set<string>): Promise<boolean> {
    const future = blueprint.operations.slice(operationIndex + 1);
    const supports: Vec3[] = [];
    let candidate = target.offset(0, -1, 0);
    for (let depth = 0; depth < 16; depth += 1) {
      const deferred = future.some((operation) => {
        const x = operation.absolute?.x ?? blueprint.origin.x + operation.x;
        const y = operation.absolute?.y ?? blueprint.origin.y + operation.y;
        const z = operation.absolute?.z ?? blueprint.origin.z + operation.z;
        return operation.replaceExisting && x === candidate.x && y === candidate.y && z === candidate.z;
      });
      if (!deferred) return false;
      supports.push(candidate);
      if (findReferenceFor(this.opts.bot, candidate, placed) !== null) break;
      candidate = candidate.offset(0, -1, 0);
    }
    for (const support of supports.reverse()) {
      const existing = this.opts.bot.blockAt(support);
      if (bareName(existing?.name ?? "") === material) {
        placed.add(cellKey(support));
        continue;
      }
      if (existing !== null && !isAir(existing)) return false;
      const installed = await this.placeSimpleTarget(support, item, false, placed, (block) => bareName(block?.name ?? "") === material);
      if (!installed) return false;
      placed.add(cellKey(support));
    }
    return supports.length > 0;
  }

  /** Compatibility wrapper for callers that still submit a complete design. */
  async runDesign(design: BuildingDesign, origin: HomeLocation, options: BaseRunOptions = {}): Promise<SkillResult<DesignBuildData>> {
    const data: DesignBuildData = { operations: 0, placed: 0, remaining: 0, estimate: {}, interruptions: options.resumeState?.interruptions ?? 0 };
    const limits = { ...DEFAULT_BUILDING_LIMITS, maxWidth: this.opts.config.building?.max_width ?? DEFAULT_BUILDING_LIMITS.maxWidth, maxDepth: this.opts.config.building?.max_depth ?? DEFAULT_BUILDING_LIMITS.maxDepth, maxHeight: this.opts.config.building?.max_height ?? DEFAULT_BUILDING_LIMITS.maxHeight, maxOperations: this.opts.config.building?.max_operations ?? DEFAULT_BUILDING_LIMITS.maxOperations, maxComponents: this.opts.config.building?.max_components ?? DEFAULT_BUILDING_LIMITS.maxComponents, allowedMaterials: this.opts.config.building?.allowed_materials ?? DEFAULT_BUILDING_LIMITS.allowedMaterials, allowDemolition: this.opts.config.building?.allow_demolition ?? false };
    const home = this.opts.state.home;
    if (home !== null && origin.dimension.replace(/^minecraft:/, "") === home.dimension.replace(/^minecraft:/, "") && Math.hypot(origin.x - home.x, origin.z - home.z) > (this.opts.config.building?.max_anchor_distance ?? DEFAULT_BUILDING_LIMITS.maxAnchorDistance)) return { ok: false, status: "blocked", errorCode: "ANCHOR_TOO_FAR", message: "design anchor is outside the configured build distance", data };
    let blueprint: Blueprint;
    try { blueprint = compileBuildingDesign(design, origin, limits); }
    catch (err) { return { ok: false, status: "failed", errorCode: "INVALID_DESIGN", message: String(err instanceof Error ? err.message : err), data }; }
    data.operations = blueprint.operations.length;
    data.estimate = blueprint.estimates.materials;
    const result = await this.runDesignSlice(blueprint, { ...options, phaseId: "legacy-design", operationStart: 0, operationEnd: blueprint.operations.length, maxOperations: blueprint.operations.length, maxElapsedMs: Number.MAX_SAFE_INTEGER });
    const slice = result.data;
    if (slice !== undefined) {
      data.placed = slice.verified;
      data.remaining = slice.remaining;
      data.interruptions = slice.interruptions;
    }
    return { ok: result.ok, status: result.status, errorCode: result.errorCode, retryable: result.retryable, message: result.message, data };
  }

  private async decorateSimpleRoom(
    spec: SimpleStructureSpec,
    decorations: SimpleStructureDecoration[],
    data: BaseBuildData,
  ): Promise<number> {
    if (spec.shape !== "room") return 0;
    const placed = new Set<string>();
    let count = 0;
    for (const decoration of decorations) {
      this.checkInterrupt({ phase: "decorating", placed: count, total: decorations.length });
      if (this.stopRequested) return count;
      const target = this.opts.bot.blockAt(decoration.position);
      let item: Item | null = null;
      for (const name of decoration.itemNames) {
        item = this.opts.bot.inventory.items().find((candidate) => bareName(candidate.name) === name) ?? null;
        if (item === null && isCreativeMode(this.opts.bot)) {
          item = await ensureCreativeItem(this.opts.bot, name, 1, this.signals?.signal, this.opts.logger);
        }
        if (item !== null) break;
      }
      if (item === null) continue;
      const expectedName = bareName(item.name);
      if (target !== null && bareName(target.name) === expectedName) {
        count += 1;
        continue;
      }
      if (target !== null && !isAir(target)) {
        if (!decoration.replaceExisting) continue;
        await digBlock(this.opts.bot, target, this.signals?.signal);
      }
      const block = await this.placeSimpleTarget(
        decoration.position,
        item,
        false,
        placed,
        (candidate) => candidate !== null && bareName(candidate.name) === expectedName,
      );
      if (block !== null) {
        placed.add(cellKey(decoration.position));
        count += 1;
        data.decorated += 1;
      }
    }
    return count;
  }

  private withinSimplePlaceReach(cell: Vec3, placed: ReadonlySet<string>): boolean {
    const support = findReferenceFor(this.opts.bot, cell, placed);
    return support !== null && isPlacementWithinReach(this.opts.bot, support.reference, support.face);
  }

  private async placeSimpleTarget(
    cell: Vec3,
    item: Item,
    door: boolean,
    placed: ReadonlySet<string>,
    expected: (block: Block | null) => boolean = (block) => targetHasExpectedBlock(block, door),
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = this.opts.bot.blockAt(cell);
      if (expected(before)) return true;
      let travel: { ok: boolean; status: string; destination: Vec3 | null };
      if (attempt === 0 && !isCreativeMode(this.opts.bot) && this.withinSimplePlaceReach(cell, placed)) {
        travel = { ok: true, status: "already_there", destination: this.opts.bot.entity?.position?.clone() ?? null };
      } else {
        travel = await this.moveWithinSimpleBuildReach(cell, attempt);
        if (!travel.ok) {
          if (!isCreativeMode(this.opts.bot) && !this.stopRequested && this.withinSimplePlaceReach(cell, placed)) {
            this.opts.logger.info({ target: { x: cell.x, y: cell.y, z: cell.z }, approachIndex: attempt, travelStatus: travel.status }, "simple build travel failed but target is within reach; placing anyway");
          } else {
            this.opts.logger.warn({ target: { x: cell.x, y: cell.y, z: cell.z }, targetBefore: blockName(before), approachIndex: attempt, destination: travel.destination, travelStatus: travel.status, finalReason: "travel failed" }, "simple build placement failed");
            continue;
          }
        }
      }
      if (this.stopRequested) return false;
      if (!isCreativeMode(this.opts.bot)) await this.stepOutOfCell(cell, placed);
      const placedBlock = await placeAtCell(this.opts.bot, item, cell, placed, this.signals?.signal, {
        logger: this.opts.logger,
        approachIndex: attempt,
        destination: travel.destination ?? undefined,
        travelStatus: travel.status,
      }, expected);
      if (placedBlock !== null && expected(this.opts.bot.blockAt(cell))) return true;
    }
    return false;
  }

  /** The server refuses a placement that would intersect the bot's own hitbox. */
  private botOccupies(cell: Vec3): boolean {
    const p = this.opts.bot.entity?.position;
    if (p === undefined) return false;
    return bodyOverlapsCell(p, cell);
  }

  /**
   * Step out of the way so the target cell is free to place into: walk to
   * the nearest footing the reference face is reachable from; failing that,
   * drop off the bot's own fill block it stands on; then try two blocks aside
   * at the bot's own height.
   */
  private async stepOutOfCell(cell: Vec3, placed: ReadonlySet<string> = new Set()): Promise<void> {
    const bot = this.opts.bot;
    if (!this.botOccupies(cell)) return;
    const support = findReferenceFor(bot, cell, placed);
    const ready = (): boolean => !this.botOccupies(cell) && (support === null || isPlacementWithinReach(bot, support.reference, support.face));
    const spots = placementStandSpots(bot, cell, support);
    this.opts.logger.info({ cell: { x: cell.x, y: cell.y, z: cell.z }, position: bot.entity?.position, spots: spots.length }, "build: stepping out of the target cell");
    for (const spot of spots.slice(0, STAND_SPOT_TRIES)) {
      await travelAndWait(bot, spot, { range: 0, timeoutMs: 8_000, shouldAbort: this.travelAbort, signal: this.signals?.signal });
      if (ready() || this.signals?.signal.aborted || this.stopRequested) return;
    }
    const fill = ownFillUnderfoot(bot, cell, support);
    if (fill !== null) {
      // The pathfinder digs it, as when the bot is walled in by its own fill
      // (`digOutThroughOwnFill`): a skill dig of a non-terrain block inside
      // the protected home region is refused by policy.
      this.opts.logger.info({ cell: { x: cell.x, y: cell.y, z: cell.z }, fill: fill.position, block: fill.name }, "build: no footing to walk to; dropping off own fill out of the target cell");
      // Cobblestone by hand takes 10 s; the bot may have no pickaxe.
      const drop = await withOwnFillDigging(bot, () => travelAndWait(bot, fill.position.offset(0.5, 0, 0.5), { range: 0, timeoutMs: OWN_FILL_DROP_TIMEOUT_MS, shouldAbort: this.travelAbort, signal: this.signals?.signal }));
      // The pathfinder counts the floored landing cell as arrival mid-fall.
      const settle = Date.now() + 1_000;
      while (!ready() && Date.now() < settle && this.signals?.signal.aborted !== true) await new Promise((resolve) => setTimeout(resolve, 50));
      if (ready() || this.signals?.signal.aborted || this.stopRequested) return;
      this.opts.logger.warn({ at: fill.position, block: fill.name, travel: drop.status }, "build: could not drop off own fill out of the target cell");
    }
    const feetY = Math.floor(bot.entity?.position.y ?? cell.y);
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, -2], [2, -2], [-2, 2]] as const) {
      await travelAndWait(bot, { x: cell.x + dx + 0.5, y: feetY, z: cell.z + dz + 0.5 }, { range: 1, timeoutMs: 8_000, signal: this.signals?.signal });
      if (!this.botOccupies(cell) || this.signals?.signal.aborted) return;
    }
  }

  /** Creative players can fly directly; pathfinder is unreliable in void/sky builds. */
  private async travelToSimpleAnchor(approach: Location, dimension: string): Promise<TravelWaitResult> {
    const bot = this.opts.bot;
    if (isCreativeMode(bot) && bot.creative !== undefined) {
      if (this.signals?.signal.aborted) return { status: "aborted" };
      return creativeFlyToAndWait(bot, approach, { timeoutMs: TRAVEL_TIMEOUT_MS, signal: this.signals?.signal });
    }
    return travelAndWait(bot, approach, {
      dimension,
      timeoutMs: TRAVEL_TIMEOUT_MS,
      range: 3,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
  }

  /** Move close enough to a simple-build target for a placement packet. */
  /**
   * Place one base shell cell, walking into reach first. Placing from where
   * the bot stood worked for a fresh shell built from inside; a repair after
   * "home" put the bot on the roof was 7 blocks from a ground-level wall cell,
   * and the server ignored it twice (2026-10-06 05:34, 06:00). Being in reach
   * is not enough either: standing in the cell (head in the last roof cell
   * over home, 2026-11-17 to 11-23) made the server refuse every plank, so
   * step out of it first, as `placeSimpleTarget` does.
   */
  private async placeShellCell(item: Item, cell: Vec3, placed: ReadonlySet<string>): Promise<Block | null> {
    const approach = await this.moveWithinSimpleBuildReach(cell);
    if (this.stopRequested || !approach.ok) return null;
    if (!isCreativeMode(this.opts.bot)) await this.stepOutOfCell(cell, placed);
    if (this.stopRequested) return null;
    return placeAtCell(this.opts.bot, item, cell, placed, this.signals?.signal, { logger: this.opts.logger, travelStatus: approach.status, destination: approach.destination ?? undefined });
  }

  private async moveWithinSimpleBuildReach(cell: Vec3, approachIndex = 0): Promise<{ ok: boolean; status: string; destination: Vec3 | null }> {
    const bot = this.opts.bot;
    const self = bot.entity;
    if (self === null) return { ok: false, status: "no_entity", destination: null };
    const distance = Math.hypot(self.position.x - cell.x, self.position.y - cell.y, self.position.z - cell.z);
    const currentSupport = findReferenceFor(bot, cell, new Set<string>());
    const currentReferenceInReach = currentSupport === null || isPlacementWithinReach(bot, currentSupport.reference, currentSupport.face);
    if (distance <= SIMPLE_BUILD_PLACE_REACH && currentReferenceInReach) return { ok: true, status: "already_there", destination: null };

    // Ground-level approaches work for the first wall layer, but leave a
    // creative builder too far below the upper walls and roof. Fly to the
    // block's elevation (one block below the target) before placing it.
    if (isCreativeMode(bot) && bot.creative !== undefined) {
      const approaches = creativePlacementApproaches(cell);
      const destination = approaches[approachIndex % approaches.length]!;
      if (this.signals?.signal.aborted || this.stopRequested) return { ok: false, status: "aborted", destination };
      const travel = await creativeFlyToAndWait(bot, destination, { timeoutMs: CREATIVE_FLIGHT_TIMEOUT_MS, signal: this.signals?.signal });
      if (travel.status === "aborted" || this.stopRequested) return { ok: false, status: travel.status, destination };
      const arrived = bot.entity !== null && bot.entity.position.distanceTo(destination) <= SIMPLE_BUILD_PLACE_REACH;
      if (arrived && (travel.status === "arrived" || travel.status === "already_there")) {
        return { ok: true, status: travel.status, destination };
      }
      this.opts.logger.warn({ cell, destination, status: travel.status, distance: bot.entity?.position.distanceTo(destination), approachIndex }, "creative build approach failed; trying another side");
      return { ok: false, status: travel.status, destination };
    }

    // Build bottom-up: the block below the target is either terrain or an
    // already-placed lower layer, giving pathfinder a climbable standing
    // position for upper walls without creative flight. An interior roof
    // cell has only air below it, 4 blocks over the floor: retries stand on
    // top of a solid neighbour (a wall top, a roof cell already placed)
    // instead. The windmill's roof at 489,72,373 failed every retry from the
    // cell below until the slice was blocked (2026-12-14).
    const approaches = simpleBuildApproaches(bot, cell);
    const approach: Location = approaches[approachIndex % approaches.length]!;
    const travel = await travelAndWait(bot, approach, {
      dimension: String(bot.game.dimension ?? "overworld").replace(/^minecraft:/, ""),
      timeoutMs: TRAVEL_TIMEOUT_MS,
      range: SIMPLE_BUILD_APPROACH_RANGE,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return { ok: false, status: "stopped", destination: new Vec3(approach.x, approach.y, approach.z) };
    if (travel.status !== "arrived" && travel.status !== "already_there") {
      this.opts.logger.warn({ cell, status: travel.status }, "simple build could not reach placement area");
    }
    return { ok: travel.status === "arrived" || travel.status === "already_there", status: travel.status, destination: new Vec3(approach.x, approach.y, approach.z) };
  }

  /**
   * A goal's "base verified" check: every wall, roof, and door cell of the
   * shed reads in place right now. Stricter than `needsAttention` — a foreign
   * block in a gap or an unloaded cell is not complete — and false when there
   * is no home or the shed was displaced (nothing to verify against).
   */
  verifiedComplete(): boolean {
    const home = this.opts.state.home;
    if (home === null || displacedBaseAt(this.opts.bot, home) !== null) return false;
    return !measureStructure(this.opts.bot, baseLayoutFor(home)).needsWork;
  }

  /** Lightweight background probe: is the stockpile shed incomplete? */
  async needsAttention(): Promise<{ needsWork: boolean; reason: string | null }> {
    const home = this.opts.state.home;
    if (home === null) return { needsWork: false, reason: "no home configured" };
    if (displacedBaseAt(this.opts.bot, home) !== null) return { needsWork: false, reason: null };
    const measurement = measureStructure(this.opts.bot, baseLayoutFor(home));
    this.opts.bus.emit("structure.checked", {
      missingWalls: measurement.missingWalls,
      missingRoof: measurement.missingRoof,
      doorMissing: measurement.doorMissing,
      needsWork: measurement.needsWork,
    });
    // Only placeable work starts a build: blocked cells alone (a foreign
    // block in the gap) cannot be fixed by building and looped every
    // cooldown from 10:10 on 2026-10-05.
    const actionable = measurement.planksNeeded > 0 || measurement.doorTurned === true;
    return {
      needsWork: actionable,
      reason: actionable
        ? `${measurement.missingWalls} wall, ${measurement.missingRoof} roof, ${measurement.missingFloor} floor blocks, door ${measurement.doorMissing ? "missing" : measurement.doorTurned === true ? "turned" : "ok"}`
        : null,
    };
  }

  private async execute(): Promise<SkillResult<BaseBuildData>> {
    const bot = this.opts.bot;
    const startedAt = Date.now();
    const baseline = itemsSummary(bot);
    const data: BaseBuildData = {
      missingBefore: 0,
      placedWalls: 0,
      placedRoof: 0,
      doorPlaced: false,
      decorated: 0,
      remaining: 0,
      interruptions: this.interruptions,
    };

    if (bot.entity === null) {
      return this.fail(data, "NOT_READY", "bot is not spawned");
    }
    const home = this.opts.state.home;
    if (home === null) {
      return this.fail(data, "NOT_READY", "no home coordinate configured");
    }
    const travel = await travelHomeAndWait(bot, home, {
      dimension: home.dimension,
      timeoutMs: TRAVEL_TIMEOUT_MS,
      shouldAbort: this.travelAbort,
      signal: this.signals?.signal,
    });
    if (this.stopRequested) return this.interrupted(data);
    // A house with a hole in its floor is no arrival: the home cell has
    // nothing to stand on. Beside it, mend the floor from where it stands.
    if (travel.status !== "arrived" && travel.status !== "already_there"
      && !(nearHome(bot, home) && ((m) => m.missingFloor > 0 || m.doorTurned === true)(measureStructure(bot, baseLayoutFor(home))))) {
      return withTravel(this.fail(data, "PATH_UNREACHABLE", `could not reach home: ${travel.status}`), travel);
    }

    const displaced = displacedBaseAt(bot, home);
    if (displaced !== null) {
      const vertical = displaced.dy === 0 ? "" : `${Math.abs(displaced.dy)} block${Math.abs(displaced.dy) === 1 ? "" : "s"} ${displaced.dy > 0 ? "above" : "below"}`;
      const horizontal = displaced.dx === 0 && displaced.dz === 0 ? "" : `offset (${displaced.dx}, ${displaced.dz}) from`;
      const where = [vertical, horizontal].filter(Boolean).join(", ");
      const message = `a base already stands ${where} home; not starting a second shell`;
      this.opts.logger.warn({ home, displaced }, "base build skipped: existing base nearby");
      return { ok: false, status: "blocked", data, errorCode: "BLOCKED", message, retryable: false };
    }
    const layout = baseLayoutFor(home);
    const before = measureStructure(bot, layout);
    data.missingBefore = before.planksNeeded;
    if (!before.needsWork) {
      const complete = "The base structure is complete.";
      this.announce(complete);
      this.recordSuccess(data, startedAt, baseline, complete);
      return { ok: true, status: "completed", data, message: complete };
    }

    // 1. Planks for every missing wall, roof cell, and the door recipe.
    if (isCreativeMode(bot)) {
      const supplied = await ensureCreativeItem(bot, "oak_planks", before.planksNeeded, this.signals?.signal, this.opts.logger);
      if (supplied === null) {
        return this.fail(data, "INSUFFICIENT_MATERIALS", "creative mode did not provide enough oak planks");
      }
    } else if (before.planksNeeded > countPlanks(bot)) {
      const shortfall = before.planksNeeded - countPlanks(bot);
      const logsNeeded = Math.max(0, Math.ceil(shortfall / 4) - countLogs(bot));
      if (logsNeeded > 0) {
        const gathered = await this.gatherLogs(logsNeeded);
        if (this.stopRequested) return this.interrupted(data);
        if (!gathered.ok) return this.failShortOfPlanks(data, before.planksNeeded, "RESOURCE_NOT_FOUND", gathered.reason);
      }
      const planks = await craftPlanks(bot, before.planksNeeded, this.signals?.signal);
      if (this.stopRequested) return this.interrupted(data);
      if (!planks.ok) return this.failShortOfPlanks(data, before.planksNeeded, "INSUFFICIENT_MATERIALS", planks.reason);
    }

    // 2. A door item, when the gap is empty. The door recipe needs the home
    // crafting table; without one the door waits for the next run (bootstrap
    // re-establishes the table, and the probe keeps reporting the gap).
    if (before.doorMissing && findDoorItem(bot) === null) {
      if (isCreativeMode(bot)) await ensureCreativeItem(bot, "oak_door", 1, this.signals?.signal, this.opts.logger);
      const table = findBlockNear(bot, "crafting_table", TABLE_SCAN_RADIUS);
      if (findDoorItem(bot) !== null) {
        // Creative mode supplied the door directly.
      } else if (table !== null) {
        const door = await craftItem(bot, doorForPlanks(bot.inventory.items()), { craftingTable: table, signal: this.signals?.signal });
        if (!door.ok) {
          this.opts.logger.warn({ reason: door.reason }, "build_base: could not craft a door; leaving the gap");
        }
      } else {
        this.opts.logger.warn({}, "build_base: no crafting table at home; leaving the door gap");
      }
    }

    // 3. Place: floor holes, bottom wall layer, top wall layer, roof (ring
    // then inner), then the door — the last block, so the shed encloses the
    // build. A floor cell over a pit leans on one placed before it, so a
    // second pass picks up any that had no neighbour yet.
    const placedCells = new Set<string>();
    for (let pass = 0; pass < 2 && !this.stopRequested; pass++) {
      for (const cell of layout.floorCells) {
        this.checkInterrupt();
        if (this.stopRequested) break;
        const block = bot.blockAt(cell);
        if (block === null || !(isAir(block) || /water|lava/.test(block.name))) continue;
        const plank = findPlanksItem(bot);
        if (plank === null) break;
        if (await this.placeShellCell(plank, cell, placedCells) !== null) {
          placedCells.add(cellKey(cell));
          data.placedFloor = (data.placedFloor ?? 0) + 1;
        }
      }
    }
    for (const cell of layout.wallCells) {
      this.checkInterrupt();
      if (this.stopRequested) break;
      if (!isAir(bot.blockAt(cell))) continue;
      const plank = findPlanksItem(bot);
      if (plank === null) break;
      const block = await this.placeShellCell(plank, cell, placedCells);
      if (block !== null) {
        placedCells.add(cellKey(cell));
        data.placedWalls += 1;
      }
    }
    if (!this.stopRequested) {
      for (const cell of layout.roofCells) {
        this.checkInterrupt();
        if (this.stopRequested) break;
        if (!isAir(bot.blockAt(cell))) continue;
        const plank = isCreativeMode(bot)
          ? await ensureCreativeItem(bot, "oak_planks", 1, this.signals?.signal, this.opts.logger)
          : findPlanksItem(bot);
        if (plank === null) break;
        const block = await this.placeShellCell(plank, cell, placedCells);
        if (block !== null) {
          placedCells.add(cellKey(cell));
          data.placedRoof += 1;
        }
      }
    }
    if (this.stopRequested) return this.interrupted(data);

    // A door turned across its doorway comes down and goes back up in line
    // (2026-12-20: opened, it shut the bot in; shut, he stalled in it).
    let doorGap = before.doorMissing;
    if (before.doorTurned === true) {
      const turned = bot.blockAt(layout.doorCells[0]!);
      if (turned !== null && isDoorBlock(turned)) {
        try {
          if (await walkIntoReach(bot, turned, this.signals?.signal)) {
            await digBlock(bot, turned, this.signals?.signal);
            await pickUpDropsNear(bot, turned.position, this.signals?.signal);
            doorGap = isAir(bot.blockAt(layout.doorCells[0]!)) && isAir(bot.blockAt(layout.doorCells[1]!));
            this.opts.logger.info({ at: turned.position, gap: doorGap, carried: findDoorItem(bot) !== null }, "build_base: took down a turned door to hang it in line");
          }
        } catch (error) {
          if (this.signals?.signal.aborted === true) return this.interrupted(data);
          this.opts.logger.warn({ error: String(error) }, "build_base: could not take down the turned door");
        }
      }
    }
    if (doorGap) {
      const doorItem = findDoorItem(bot);
      if (doorItem !== null) {
        const lower = layout.doorCells[0]!;
        if (isAir(bot.blockAt(lower))) {
          const result = await placeStarterDoor(bot, doorItem, lower, placedCells, this.signals?.signal, this.opts.logger);
          if (this.stopRequested) return this.interrupted(data);
          const block = result.block;
          if (block !== null && isDoorBlock(block)) {
            data.doorPlaced = true;
            placedCells.add(cellKey(lower));
          } else {
            return this.fail(data, "PATH_UNREACHABLE", `Base doorway blocked at ${cellKey(lower)}: ${result.reason}`);
          }
        }
      }
    }
    if (this.stopRequested) return this.interrupted(data);

    // 4. Re-measure: a partial pass returns partial and resumes later.
    const after = measureStructure(bot, layout);
    data.remaining = after.planksNeeded;
    const message =
      data.remaining === 0
        ? "Base structure built: floor, walls, roof, and door at home."
        : `Base partially built: ${after.missingFloor} floor, ${after.missingWalls} wall, ${after.missingRoof} roof, door ${after.doorMissing ? "missing" : "ok"} still to go.`;
    this.announce(message);
    this.recordSuccess(data, startedAt, baseline, message);
    return {
      ok: true,
      status: data.remaining === 0 ? "completed" : "partial",
      data,
      message,
    };
  }

  /**
   * Gather raw logs until at least `targetTotal` are carried. Same search-
   * and-collect mechanics as the bootstrap WOOD stage and organize-storage;
   * a hard collection error aborts the search.
   */
  private async gatherLogs(targetTotal: number): Promise<{ ok: true; have: number } | { ok: false; reason: string }> {
    const bot = this.opts.bot;
    this.checkInterrupt();
    if (this.stopRequested) return { ok: false, reason: "interrupted" };
    // Structures accept the whole approved plank family. Do not force the
    // resource runner to search for oak when another wood species is already
    // available nearby (or is the only tree type in the area).
    const carriedPlank = bot.inventory.items().find((item) => isPlanksItemName(item.name));
    const carriedWood = carriedPlank === undefined
      ? null
      : `${bareName(carriedPlank.name).replace(/_planks$/, "")}_log`;
    const nearbyLog = findBlocksNear(bot, isRawLog, MAX_LOG_SEARCH_RADIUS, 1)
      .map((position) => bot.blockAt(position))
      .find((block): block is Block => block !== null);
    const logType = carriedWood ?? nearbyLog?.name ?? "oak_log";
    const gathered = await this.opts.collect.run(logType, targetTotal, {
      signals: this.signals ?? undefined,
      userRequested: true,
      deliver: false,
    });
    if (this.stopRequested) return { ok: false, reason: "interrupted" };
    const have = countLogs(bot);
    if (have >= targetTotal) return { ok: true, have };
    return { ok: false, reason: gathered.message ?? `only ${have}/${targetTotal} logs gathered` };
  }

  // --- Phase 8 cooperative interrupt plumbing (mirrors organize-storage) ---

  private checkInterrupt(progress: Partial<BaseResumeState> = {}): void {
    if (this.stopRequested || this.signals === null) return;
    const payload: BaseResumeState = { interruptions: this.interruptions + 1, ...progress };
    if (!this.signals.checkpoint(payload)) {
      this.stopRequested = true;
      this.interruptions += 1;
    }
  }

  /** Abort probe for travel waits: polls the signals while the bot walks. */
  private travelAbort = (): boolean => {
    this.checkInterrupt();
    return this.stopRequested;
  };

  /** Terminal result for a paused/cancelled run. */
  private interrupted(data: BaseBuildData): SkillResult<BaseBuildData> {
    data.interruptions = this.interruptions;
    this.opts.logger.info(
      { walls: data.placedWalls, roof: data.placedRoof, door: data.doorPlaced },
      "build_base interrupted",
    );
    return { ok: false, status: "interrupted", retryable: true, data, message: "interrupted" };
  }

  /**
   * A plank shortfall the run could not cover: name the planks the structure
   * needs and the logs still missing ("Need 40 planks; missing 6 logs"),
   * so the owner hears what to fetch instead of the gather's bare error.
   */
  private failShortOfPlanks(
    data: BaseBuildData,
    planksNeeded: number,
    errorCode: "RESOURCE_NOT_FOUND" | "INSUFFICIENT_MATERIALS",
    reason: string,
  ): SkillResult<BaseBuildData> {
    const bot = this.opts.bot;
    const planksShort = Math.max(0, planksNeeded - countPlanks(bot));
    const logsShort = Math.max(0, Math.ceil(planksShort / 4) - countLogs(bot));
    if (planksShort > 0 && logsShort > 0) {
      data.blocker = { need: { item: "planks", count: planksShort }, missing: [{ item: "log", count: logsShort, via: "gather" }], canFix: true, reason };
    }
    return this.fail(data, errorCode, reason);
  }

  private fail(
    data: BaseBuildData,
    errorCode: "NOT_READY" | "PATH_UNREACHABLE" | "RESOURCE_NOT_FOUND" | "INSUFFICIENT_MATERIALS",
    reason: string,
  ): SkillResult<BaseBuildData> {
    // An explained shortage is said once, with its next step, by the blocker desk.
    if (data.blocker === undefined) this.announce(`Stuck: ${reason}.`);
    return { ok: false, status: "failed", errorCode, message: reason, retryable: true, data };
  }

  private announce(message: string): void {
    this.opts.logger.info({ message }, "build_base status");
    if (this.opts.bot.entity === null) return;
    if (!this.chatThrottle.allow(message)) return;
    if (!gameChatBudgetAllows()) return;
    try {
      this.opts.bot.chat(message);
    } catch (err) {
      this.opts.logger.warn({ err: String(err) }, "build_base chat failed");
    }
  }

  /** Persist one SkillSuccess for a completed build run (spec 20.2). */
  private recordSuccess(
    data: BaseBuildData,
    startedAt: number,
    baseline: Record<string, number>,
    description: string,
  ): void {
    const worldId = this.opts.state.worldId;
    if (worldId === null) return;
    const home = this.opts.state.home;
    const self = this.opts.bot.entity;
    const summary = itemsSummary(this.opts.bot);
    const delta: Record<string, number> = {};
    for (const [name, count] of Object.entries(summary)) {
      const before = baseline[name] ?? 0;
      if (count !== before) delta[name] = count - before;
    }
    const distance =
      self !== null && home !== null
        ? Math.round(Math.hypot(self.position.x - home.x, self.position.y - home.y, self.position.z - home.z))
        : -1;
    this.opts.skills.record({
      skillName: "build_base",
      parameters: {
        wallsPlaced: data.placedWalls,
        roofPlaced: data.placedRoof,
        doorPlaced: data.doorPlaced,
        remaining: data.remaining,
      },
      startingConditions: {
        inventorySummary: baseline,
        homeDistance: distance,
        timeOfDay: this.opts.bot.time && this.opts.bot.time.isDay ? "day" : "night",
      },
      outcome: {
        durationMs: Math.max(0, Date.now() - startedAt),
        interruptions: data.interruptions,
        finalInventoryDelta: delta,
      },
      description,
    });
  }
}

/** Own-build replacement authority applies only to this exact frozen cell. */
function sameOperationCell(blueprint: Blueprint, operation: Blueprint["operations"][number], cell: Vec3): boolean {
  return (operation.absolute?.x ?? blueprint.origin.x + operation.x) === cell.x
    && (operation.absolute?.y ?? blueprint.origin.y + operation.y) === cell.y
    && (operation.absolute?.z ?? blueprint.origin.z + operation.z) === cell.z
    && (operation.absolute?.dimension ?? blueprint.origin.dimension) === blueprint.origin.dimension;
}

/**
 * Place a fill block (cobblestone, dirt) at `cell`: walk to a standing spot
 * that reaches its support, then place. Used by tidy_home to put back the
 * ground around the house. True when the cell ends up solid.
 */
export async function placeFillBlock(bot: Bot, item: Item, cell: Vec3, logger: Logger, signal?: AbortSignal): Promise<boolean> {
  const targetName = bareName(item.name);
  const carry = (): Item | undefined => bot.inventory?.items?.().find((candidate) => bareName(candidate.name) === targetName && candidate.count > 0);
  if (carry() === undefined) return false;
  const support = findReferenceFor(bot, cell, new Set());
  if (support === null) return false;
  const ready = (): boolean => isPlacementWithinReach(bot, support.reference, support.face)
    && !(bot.entity !== null && bodyOverlapsCell(bot.entity.position, cell));
  if (!ready()) {
    const self = bot.entity?.position;
    const spots = placementStandSpots(bot, cell, support, 2)
      .sort((a, b) => b.y - a.y || (self ? a.distanceTo(self) - b.distanceTo(self) : 0));
    for (const spot of spots.slice(0, 2)) {
      const travel = await travelAndWait(bot, spot, { range: 0.5, timeoutMs: 20_000, signal });
      if (travel.status === "aborted") return false;
      if (ready()) break;
    }
    if (!ready()) return false;
  }
  const currentItem = carry();
  if (currentItem === undefined) return false;
  const placed = await placeAtCell(bot, currentItem, cell, new Set(), signal, { logger }, (block) => isSolid(block));
  return placed !== null;
}

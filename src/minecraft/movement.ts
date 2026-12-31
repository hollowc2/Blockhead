import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type * as Pathfinder from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import { logger } from "../logger.js";
import { digBudgetMs, raceAbort, registerWorldActionTeardown, requireWorldActionLease, throwIfAborted } from "../agent/world-actions.js";
import type { WorldActionLease } from "../agent/world-actions.js";
import { enableCreativeFlight, isCreativeMode } from "./mode.js";
import { isNaturalBlock } from "./natural-blocks.js";
import { digBedExit } from "./primitives.js";
import { dangerZones } from "./danger-zones.js";
import type { Reason, ReasonCode } from "../trace/reasons.js";
import { withSpan } from "../trace/span.js";

// Node's cjs-module-lexer fails to detect the `goals` named export of this CJS
// package, so named ESM imports would resolve to undefined at runtime.
// Require() it directly; the cast re-checks the shape against the published types.
const require = createRequire(import.meta.url);
const pathfinder = require("mineflayer-pathfinder") as {
  Movements: new (bot: Bot) => Pathfinder.Movements;
  goals: {
    GoalNear: new (x: number, y: number, z: number, range: number) => Pathfinder.goals.GoalNear;
    GoalFollow: new (entity: Entity, range: number) => Pathfinder.goals.GoalFollow;
    GoalCompositeAny: new (goals: Pathfinder.goals.Goal[]) => Pathfinder.goals.GoalCompositeAny<Pathfinder.goals.Goal>;
  };
};
const { goals, Movements } = pathfinder;

/** A block-space world coordinate. */
export interface Location {
  x: number;
  y: number;
  z: number;
}

/** Home location including the dimension it lives in. */
export interface HomeLocation extends Location {
  dimension: string;
}

/** Distance (in blocks) at which a destination counts as reached. */
export const ARRIVE_RANGE = 2;
/** GoalNear can settle a fraction outside the nominal horizontal radius. */
// Entity coordinates are block-centred (.5) while configured anchors are
// commonly integer block coordinates. A bot at (-43.5, 0.5) relative to
// home (-46, 0) is 2.55 blocks away even though GoalNear(2) considers its
// occupied block within range. Cover that coordinate convention explicitly.
const HOME_ARRIVAL_GRACE = 0.75;
/** Distance kept from the player while following. */
const FOLLOW_RANGE = 3;

export type MovementStatus =
  | "started"
  | "done"
  | "already_there"
  | "not_ready"
  | "player_not_found"
  | "wrong_dimension";

export type MovementResult =
  | { ok: true; status: "started" | "done" | "already_there" }
  | { ok: false; status: "not_ready" | "player_not_found" | "wrong_dimension" };

const movementsByBot = new WeakMap<Bot, Pathfinder.Movements>();
interface DynamicGoalOwnership { generation: number; owner: string; removeAbort: () => void; removeTeardown: () => void; }
const dynamicGoals = new WeakMap<Bot, DynamicGoalOwnership>();
const dynamicGoalGenerations = new WeakMap<Bot, number>();

function ownsDynamicGoal(bot: Bot, ownership: DynamicGoalOwnership): boolean {
  return dynamicGoals.get(bot) === ownership && dynamicGoalGenerations.get(bot) === ownership.generation;
}

function invalidateDynamicGoal(bot: Bot): void {
  const current = dynamicGoals.get(bot);
  if (!current) return;
  current.removeAbort();
  current.removeTeardown();
  dynamicGoals.delete(bot);
}

function installDynamicGoal(bot: Bot, owner: string, signal: AbortSignal, goal: Pathfinder.goals.Goal): void {
  invalidateDynamicGoal(bot);
  const generation = (dynamicGoalGenerations.get(bot) ?? 0) + 1;
  dynamicGoalGenerations.set(bot, generation);
  const ownership: DynamicGoalOwnership = { generation, owner, removeAbort: () => undefined, removeTeardown: () => undefined };
  const stopIfOwned = (): void => {
    if (!ownsDynamicGoal(bot, ownership)) return;
    invalidateDynamicGoal(bot);
    try { bot.pathfinder.stop(); } catch { /* disconnect cleanup */ }
    try { bot.pathfinder.setGoal(null); } catch { /* disconnect cleanup */ }
  };
  ownership.removeAbort = () => signal.removeEventListener("abort", stopIfOwned);
  ownership.removeTeardown = registerWorldActionTeardown(bot, () => {
    if (ownsDynamicGoal(bot, ownership)) invalidateDynamicGoal(bot);
  });
  signal.addEventListener("abort", stopIfOwned, { once: true });
  throwIfAborted(signal);
  bot.pathfinder.setGoal(goal, true);
  dynamicGoals.set(bot, ownership);
}

/**
 * Lazy pathfinder setup. `Movements` reads `bot.registry`, which is only
 * populated after login, so it is created on first use rather than at boot.
 */
function getMovements(bot: Bot): Pathfinder.Movements | null {
  // Movements reads `bot.registry`, which is only populated after login (and
  // absent from minimal test mocks). Without it there is nothing to build;
  // callers must tolerate a null return (e.g. during early boot or cleanup).
  if ((bot as { registry?: unknown }).registry === undefined) return null;
  let movements = movementsByBot.get(bot);
  if (!movements) {
    movements = new Movements(bot);
    configureMovements(bot, movements);
    bot.pathfinder.setMovements(movements);
    // The stock 5 s planning budget covers ~12k nodes here; a 30-45 block
    // route through forest canopy or broken terrain needs more, and every
    // trunk 20+ blocks out failed "Took to long to decide path".
    bot.pathfinder.thinkTimeout = PATH_THINK_TIMEOUT_MS;
    // collectblock builds its own Movements in its constructor and calls
    // `setMovements` on every collect(), clobbering this config. Point it at
    // the shared instance so digging costs/avoid rules stay consistent.
    try {
      bot.collectBlock.movements = movements;
    } catch {
      // collectBlock plugin absent; nothing to sync.
    }
    movementsByBot.set(bot, movements);
    logger.debug("pathfinder movements initialized");
  }
  // mineflayer-pvp installs its own stock Movements (17 unbreakable block
  // types against our 948, no danger zones) on every attack() and nothing
  // put ours back: every trip after a fight could dig beds, chests and the
  // bot's builds. On 2026-12-13 a route after a creeper fight was planned
  // with the stock set and the bot fell 20 blocks to its death; on a local
  // server the stock set stays installed after the fight ends. Point every
  // plugin at the configured instance, and re-install it on each use.
  try {
    if (bot.pvp !== undefined && bot.pvp.movements !== movements) bot.pvp.movements = movements;
  } catch { /* pvp plugin absent in minimal mocks */ }
  try {
    if (bot.collectBlock !== undefined && bot.collectBlock.movements !== movements) bot.collectBlock.movements = movements;
  } catch { /* collectBlock plugin absent; nothing to sync */ }
  try {
    if (bot.pathfinder.movements !== movements) bot.pathfinder.setMovements(movements);
  } catch { /* pathfinder absent in minimal mocks */ }
  return movements;
}

/**
 * What the bot believes it is standing in, for stall reports: a frozen
 * position in open terrain has been seen at the world spawn, and the server
 * shows open ground there, so record the client's view (null = unloaded).
 */
function standingDiagnostics(bot: Bot): Record<string, unknown> {
  try {
    return readStandingDiagnostics(bot);
  } catch {
    return {};
  }
}

function readStandingDiagnostics(bot: Bot): Record<string, unknown> {
  const entity = bot.entity;
  if (entity === null || entity === undefined) return {};
  const feet = entity.position.floored();
  const around: Record<string, string | null> = {};
  for (const [label, dx, dy, dz] of [["below", 0, -1, 0], ["feet", 0, 0, 0], ["head", 0, 1, 0], ["n", 0, 0, -1], ["s", 0, 0, 1], ["e", 1, 0, 0], ["w", -1, 0, 0]] as const) {
    around[label] = bot.blockAt(feet.offset(dx, dy, dz))?.name ?? null;
  }
  return {
    onGround: entity.onGround,
    velocity: { x: Number(entity.velocity.x.toFixed(3)), y: Number(entity.velocity.y.toFixed(3)), z: Number(entity.velocity.z.toFixed(3)) },
    controls: Object.entries(bot.controlState ?? {}).filter(([, on]) => on).map(([key]) => key),
    physicsEnabled: (bot as { physicsEnabled?: boolean }).physicsEnabled,
    around,
  };
}

/** Wall-clock planning budget per pathfinder search. */
const PATH_THINK_TIMEOUT_MS = 12_000;

/** Throwaway blocks the pathfinder may place to tower or bridge. */
// Cobblestone and its deepslate/stone forms are crafting stock (tools,
// furnace): towering to an acacia canopy once burned all 31 cobblestone the
// bot had just mined for stone tools. Dirt and filler stones only.
const SCAFFOLD_ITEMS = ["dirt", "coarse_dirt", "netherrack", "andesite", "diorite", "granite", "tuff"];

/**
 * Cells a trip got physically stuck stepping into (a jump the pathfinder
 * thinks is possible but physics cannot make: a one-high step under a low
 * ceiling). Steps into them cost extra for a few minutes so the next plan
 * routes around instead of retrying the same jump forever.
 */
const stuckCells: Array<{ x: number; y: number; z: number; until: number }> = [];
const STUCK_CELL_COST = 40;
const STUCK_CELL_TTL_MS = 3 * 60_000;

export function avoidStuckCell(cell: { x: number; y: number; z: number }, now = Date.now()): void {
  for (let i = stuckCells.length - 1; i >= 0; i--) if (stuckCells[i]!.until <= now) stuckCells.splice(i, 1);
  stuckCells.push({ x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z), until: now + STUCK_CELL_TTL_MS });
}

export function stuckCellCost(position: { x: number; y: number; z: number }, now = Date.now()): number {
  for (const cell of stuckCells) {
    if (cell.until <= now) continue;
    if (Math.abs(position.x - cell.x) <= 1 && Math.abs(position.z - cell.z) <= 1 && position.y >= cell.y - 1 && position.y <= cell.y + 2) return STUCK_CELL_COST;
  }
  return 0;
}

/**
 * Extra path cost per block swum. At 4 a 40-block lake was cheaper than a
 * short walk round it: drowned with tridents killed the bot in open water on
 * a wood trip and a food trip (2026-10-06 09:06, 09:21; three trips attacked
 * in the water that morning). At 20 a swim is taken only when the way round
 * is some twenty times longer.
 */
export const SWIM_COST = 20;

const doorwayPathBots = new WeakSet<Bot>();

/** Pathfinder's postprocessor mistakes an open door panel for a platform. */
function correctDoorwayPath(bot: Bot): void {
  if (doorwayPathBots.has(bot) || typeof bot.on !== "function") return;
  doorwayPathBots.add(bot);
  bot.on("path_update", (result: { path: Array<{ x: number; y: number; z: number; toBreak: unknown[]; toPlace: unknown[] }> }) => {
    for (const node of result.path) {
      if (node.toBreak.length > 0 || node.toPlace.length > 0) continue;
      const at = new Vec3(Math.floor(node.x), Math.floor(node.y), Math.floor(node.z));
      const panel = bot.blockAt(at);
      if (!panel?.name.endsWith("_door") || panel.getProperties().open !== true) continue;
      const feet = panel.getProperties().half === "upper" ? at.offset(0, -1, 0) : at;
      const lower = bot.blockAt(feet), upper = bot.blockAt(feet.offset(0, 1, 0));
      if (lower?.name !== panel.name || upper?.name !== panel.name
        || lower.getProperties().open !== true || upper.getProperties().open !== true
        || bot.blockAt(feet.offset(0, -1, 0))?.boundingBox !== "block") continue;
      node.x = feet.x + 0.5;
      node.y = feet.y;
      node.z = feet.z + 0.5;
    }
  });
}

/** Where the current route starts and ends, horizontally: the bot and the goal's points. */
export function routeEnds(bot: Bot): { x: number; z: number }[] {
  const ends: { x: number; z: number }[] = [];
  const self = bot.entity?.position;
  if (self !== undefined && self !== null) ends.push(self);
  type GoalShape = { x?: unknown; z?: unknown; goals?: GoalShape[]; entity?: { position?: { x: number; z: number } } };
  const collect = (goal: GoalShape | null | undefined, depth: number): void => {
    if (goal === null || goal === undefined || ends.length > 16) return;
    if (typeof goal.x === "number" && typeof goal.z === "number") ends.push({ x: goal.x, z: goal.z });
    else if (goal.entity?.position !== undefined) ends.push(goal.entity.position);
    if (Array.isArray(goal.goals) && depth < 2) for (const inner of goal.goals) collect(inner, depth + 1);
  };
  collect((bot.pathfinder as { goal?: GoalShape | null } | undefined)?.goal, 0);
  return ends;
}

/** Built (non-natural, non-air) blocks a planned path would break, or occupy with a placed block. */
export function plannedFixtureTouches(bot: Pick<Bot, "blockAt">, path: ReadonlyArray<{ toBreak?: Array<{ x: number; y: number; z: number }>; toPlace?: Array<{ x: number; y: number; z: number }> }>): Array<{ at: string; name: string; action: "break" | "place" }> {
  const out: Array<{ at: string; name: string; action: "break" | "place" }> = [];
  for (const node of path.slice(0, 64)) {
    for (const [action, list] of [["break", node.toBreak ?? []], ["place", node.toPlace ?? []]] as const) {
      for (const at of list) {
        const name = bot.blockAt?.(new Vec3(Math.floor(at.x), Math.floor(at.y), Math.floor(at.z)))?.name ?? null;
        if (name === null || /^(air|cave_air|void_air|water|lava)$/.test(name) || isNaturalBlock(name)) continue;
        out.push({ at: `${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`, name, action });
        if (out.length >= 8) return out;
      }
    }
  }
  return out;
}

/**
 * Which Movements planned a route that breaks a built block, and whether its
 * rules forbid that break: a dark oak log (not natural, so unbreakable) was
 * planned for breaking on 2026-12-13 with the cause unknown.
 */
function breakPolicy(bot: Bot, touched: ReadonlyArray<{ name: string; action: "break" | "place" }>): Record<string, unknown> {
  try {
    const active = bot.pathfinder.movements as Pathfinder.Movements | undefined;
    const forbidden = touched.filter((t) => t.action === "break").map((t) => {
      const id = bot.registry?.blocksByName[t.name]?.id;
      return { name: t.name, cantBreak: id === undefined ? null : active?.blocksCantBreak.has(id) ?? null };
    });
    return { configured: active !== undefined && active === movementsByBot.get(bot), canDig: active?.canDig, cantBreakSize: active?.blocksCantBreak.size, forbidden };
  } catch {
    return {};
  }
}

const LIQUID_NAME = /^(water|lava|flowing_water|flowing_lava|bubble_column)$/;
const FALLING_NAME = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$|concrete_powder$/;

/** Cells a planned path would dig that touch a liquid or hold up sand or gravel. */
export function plannedHazardDigs(bot: Pick<Bot, "blockAt">, path: ReadonlyArray<{ toBreak?: Array<{ x: number; y: number; z: number }> }>): Array<{ at: string; hazard: string }> {
  const out: Array<{ at: string; hazard: string }> = [];
  const nameAt = (x: number, y: number, z: number): string => bot.blockAt?.(new Vec3(x, y, z))?.name ?? "";
  for (const node of path.slice(0, 64)) {
    for (const at of node.toBreak ?? []) {
      const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
      const liquid = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([dx, dy, dz]) => nameAt(x + dx!, y + dy!, z + dz!)).find((name) => LIQUID_NAME.test(name));
      const above = nameAt(x, y + 1, z);
      const hazard = liquid !== undefined ? liquid : FALLING_NAME.test(above) ? `${above} above` : null;
      if (hazard === null) continue;
      out.push({ at: `${x},${y},${z}`, hazard });
      if (out.length >= 8) return out;
    }
  }
  return out;
}

export function configureMovements(bot: Bot, movements: Pathfinder.Movements): void {
  correctDoorwayPath(bot);
  // Routes go around where the bot recently died or was overrun.
  // A throw here runs inside the pathfinder's tick and takes the whole
  // process down: a block with no position crash-looped the bot 15 times in
  // three minutes (2026-12-13 19:36). Unknown means no penalty.
  (movements as unknown as { exclusionAreasStep?: Array<(block: { position?: { x: number; y: number; z: number } } | null | undefined) => number> }).exclusionAreasStep?.push((block) => {
    const position = block?.position;
    if (position === undefined || position === null) return 0;
    try {
      return dangerZones.stepPenalty(position, routeEnds(bot));
    } catch {
      return 0;
    }
  });
  const registry = bot.registry;
  // Pathfinder treats every door shape as a full obstruction, even after
  // the server reports it open. An open door's panel leaves the cell centre
  // clear, but is neither a standing surface nor a replaceable block.
  const getBlock = movements.getBlock.bind(movements);
  movements.getBlock = (pos, dx, dy, dz) => {
    const block = getBlock(pos, dx, dy, dz);
    // Any wooden door, open or shut: what blocks a step is where its panel
    // lies, which `restrictDoorwayMoves` checks. A door set in turned a
    // quarter leaves its doorway clear when shut and blocks it when open;
    // treated as a wall when shut, the bot was shut in its house with the
    // door open across the way (2026-12-20 13:49).
    if (block.name?.endsWith("_door") && (block.name !== "iron_door" || block.getProperties().open === true)) {
      block.safe = true;
      block.physical = false;
      block.height = pos.y + dy;
    }
    return block;
  };
  restrictDoorwayMoves(movements);
  // A door pops off when the block under it goes. A route tunnelling under a
  // hut dug out the grass beneath its door and left the house without one
  // (door-closed-behind: the door and the block under it gone, 9/10 on main).
  const safeToBreak = movements.safeToBreak.bind(movements);
  movements.safeToBreak = (block) => {
    if (movements.getBlock(block.position, 0, 1, 0).name?.endsWith("_door") === true) return false;
    const position0 = block.position as Vec3 | undefined;
    if (position0 !== undefined && protectedBreakCells?.(bot)?.has(`${position0.x},${position0.y},${position0.z}`) === true) return false;
    // Cells an escape may cut through: the bot's own blocks around its pocket
    // (see `withOwnBlockEscape`). Lift the type ban for this one cell only.
    const pass = ownBreakCells.get(bot);
    const position = block.position as Vec3 | undefined;
    if (pass !== undefined && position !== undefined && block.type !== undefined && movements.blocksCantBreak.has(block.type)
      && pass.has(`${position.x},${position.y},${position.z}`)) {
      movements.blocksCantBreak.delete(block.type);
      try { return safeToBreak(block); } finally { movements.blocksCantBreak.add(block.type); }
    }
    return safeToBreak(block);
  };
  (movements as unknown as { exclusionAreasStep: Array<(block: { position?: Vec3 } | null | undefined) => number> }).exclusionAreasStep.push((block) => (block?.position === undefined || block.position === null ? 0 : stuckCellCost(block.position)));
  for (const block of registry.blocksArray) {
    if (!isNaturalBlock(block.name) || !block.diggable) movements.blocksCantBreak.add(block.id);
  }
  applyScaffolding(bot, movements);
  // Parkour jumps and long drops are the main source of falls and of
  // getting wedged in terrain; a companion can afford the longer route.
  movements.allowParkour = false;
  movements.maxDropDown = 3;
  // Water is no free landing: with the pathfinder's default (any drop into
  // water allowed) a retreat dropped 19 blocks from y=13 into a flooded cave
  // at -67,-6,-51 and the bot died there in the water (death 560, 2026-12-12).
  (movements as unknown as { infiniteLiquidDropdownDistance: boolean }).infiniteLiquidDropdownDistance = false;
  // Swim only when the way round is much longer. Routes straight across the
  // drowned lake west of home cost five deaths on 2026-10-04.
  (movements as unknown as { liquidCost: number }).liquidCost = SWIM_COST;
}

type MoveGenerator = (node: Vec3, dir: { x: number; z: number }, neighbors: unknown[]) => void;

/** Door shapes by cell (null: no door), dropped every second so opened and closed doors are re-read. */
const doorCellCache = new WeakMap<Pathfinder.Movements, { at: number; cells: Map<string, number[][] | null> }>();
const DOOR_CACHE_MS = 1_000;

/** Doors in the given columns at feet or head height; every door within a step up or down has a half there. */
function doorsOnMove(movements: Pathfinder.Movements, node: Vec3, cells: Array<[number, number]>): number[][][] {
  const now = Date.now();
  let cache = doorCellCache.get(movements);
  if (cache === undefined || now - cache.at > DOOR_CACHE_MS) {
    cache = { at: now, cells: new Map() };
    doorCellCache.set(movements, cache);
  }
  const doors: number[][][] = [];
  for (const [dx, dz] of cells) {
    for (let dy = 0; dy <= 1; dy++) {
      const key = `${node.x + dx},${node.y + dy},${node.z + dz}`;
      let shapes = cache.cells.get(key);
      if (shapes === undefined) {
        const block = movements.getBlock(node, dx, dy, dz) as { name?: string; shapes?: number[][] };
        shapes = block.name?.endsWith("_door") === true ? block.shapes ?? [] : null;
        cache.cells.set(key, shapes);
      }
      if (shapes !== null) doors.push(shapes);
    }
  }
  return doors;
}

/**
 * The open-door override above makes the whole door cell look like air, but
 * the panel still fills one edge of it. 18:13-18:37 2026-10-18 the bot
 * stalled at 65,103,53 every trip out of the house: the plan went through
 * the doorway and then diagonally to 66,103,55, straight into the open panel
 * on the cell's east edge. Only straight moves along the doorway's open axis
 * get through, so drop diagonals near doors and side-on crossings.
 */
function restrictDoorwayMoves(movements: Pathfinder.Movements): void {
  const moves = movements as unknown as Record<string, MoveGenerator>;
  const diagonal = moves.getMoveDiagonal!.bind(movements);
  moves.getMoveDiagonal = (node, dir, neighbors) => {
    if (doorsOnMove(movements, node, [[0, 0], [dir.x, 0], [0, dir.z], [dir.x, dir.z]]).length > 0) return;
    // A diagonal past a solid corner clips the player's 0.6-block hitbox.
    // The upstream planner accepts either open side, although its controller
    // steers directly to the diagonal centre. Take cardinal steps around it.
    for (const [dx, dz] of [[dir.x, 0], [0, dir.z]]) {
      for (const dy of [0, 1]) {
        if (movements.getBlock(node, dx!, dy, dz!).physical) return;
      }
    }
    diagonal(node, dir, neighbors);
  };
  for (const name of ["getMoveForward", "getMoveJumpUp", "getMoveDropDown", "getMoveParkourForward"]) {
    const original = moves[name]?.bind(movements);
    if (original === undefined) continue;
    moves[name] = (node, dir, neighbors) => {
      const blocked = doorsOnMove(movements, node, [[0, 0], [dir.x, dir.z]]).some(shapes => shapes.some(([x0, , z0, x1, , z1]) =>
        // A panel thin along the travel axis lies across the path.
        dir.x !== 0 ? x1! - x0! < 1 : z1! - z0! < 1));
      if (!blocked) original(node, dir, neighbors);
    };
  }
}

/** Bots whose pathfinder must not place scaffolding (nesting depth). */
const scaffoldFrozen = new WeakMap<Bot, number>();

function applyScaffolding(bot: Bot, movements: Pathfinder.Movements): void {
  const frozen = (scaffoldFrozen.get(bot) ?? 0) > 0;
  (movements as unknown as { scafoldingBlocks: number[] }).scafoldingBlocks = frozen
    ? []
    : SCAFFOLD_ITEMS.map((name) => bot.registry.itemsByName[name]?.id).filter((id): id is number => id !== undefined);
  movements.allow1by1towers = !frozen;
}

/**
 * Run terrain work with pathfinder scaffolding switched off. Walking to a
 * work pose inside a freshly dug mineshaft let the pathfinder drop dirt back
 * into the corridor, which then failed the route check ("route is blocked
 * at segment 4"). The terrain runner places its own blocks deliberately.
 */
export async function withoutPathfinderScaffolding<T>(bot: Bot, action: () => Promise<T>): Promise<T> {
  scaffoldFrozen.set(bot, (scaffoldFrozen.get(bot) ?? 0) + 1);
  const movements = getMovements(bot);
  if (movements !== null) applyScaffolding(bot, movements);
  try {
    return await action();
  } finally {
    scaffoldFrozen.set(bot, Math.max(0, (scaffoldFrozen.get(bot) ?? 1) - 1));
    const current = getMovements(bot);
    if (current !== null) applyScaffolding(bot, current);
  }
}

/** Temporarily control whether pathfinder/collectblock may alter terrain. */
export async function withPathfinderDigging<T>(bot: Bot, allowDig: boolean, action: () => Promise<T>): Promise<T> {
  const movements = getMovements(bot);
  const previous = movements?.canDig;
  if (movements !== null) movements.canDig = allowDig;
  try {
    return await action();
  } finally {
    // A timeout can rebuild Movements; restore the live object as well as the
    // one captured above so the policy cannot leak into later work.
    if (movements !== null && previous !== undefined) movements.canDig = previous;
    const current = getMovements(bot);
    if (current !== null && previous !== undefined) current.canDig = previous;
  }
}

/**
 * The bot's own throwaway fill (shelter seals, pillars, perches). Not
 * natural, so the pathfinder never digs it, and the protected home region
 * forbids it too: after a night shelter refilled its shaft with cobblestone
 * under the base, every trip out failed NoPath from a 13-cell pocket and the
 * bot ignored the owner's orders for hours (2026-11-03).
 */
const OWN_FILL_BLOCKS = ["cobblestone", "cobbled_deepslate"];

/** True for a block the bot uses as throwaway fill (see `OWN_FILL_BLOCKS`). */
export function isOwnFillBlock(name: string): boolean {
  return OWN_FILL_BLOCKS.includes(name.replace(/^minecraft:/, ""));
}

/** Run `action` with the pathfinder allowed to dig the bot's own fill blocks. */
export async function withOwnFillDigging<T>(bot: Bot, action: () => Promise<T>): Promise<T> {
  const ids = OWN_FILL_BLOCKS.map((name) => bot.registry?.blocksByName[name]?.id).filter((id): id is number => id !== undefined);
  const movements = getMovements(bot);
  for (const id of ids) movements?.blocksCantBreak.delete(id);
  try {
    return await action();
  } finally {
    for (const id of ids) movements?.blocksCantBreak.add(id);
    const current = getMovements(bot);
    for (const id of ids) current?.blocksCantBreak.add(id);
  }
}

/**
 * Whether the bot may cut through the block at `cell` to escape a pocket:
 * one it placed itself that is not a container, bed, door or part of the
 * home base. Wired to the placed-block ledger at boot; null allows none.
 */
export type OwnBlockOracle = (bot: Bot, cell: { x: number; y: number; z: number }, blockName: string) => boolean;
let ownBlockOracle: OwnBlockOracle | null = null;

export function setOwnBlockOracle(oracle: OwnBlockOracle | null): void {
  ownBlockOracle = oracle;
}

/**
 * Cells no route may dig whatever their block: the home base's floor. Its
 * ground is natural dirt, so routes in and out of the house dug it away a
 * block at a time until home floated over a five-deep pit (2026-12-19).
 */
let protectedBreakCells: ((bot: Bot) => ReadonlySet<string> | null) | null = null;

export function setProtectedBreakCells(provider: ((bot: Bot) => ReadonlySet<string> | null) | null): void {
  protectedBreakCells = provider;
}

/** Per-bot cells the pathfinder may break despite their block type (escape only). */
const ownBreakCells = new WeakMap<Bot, Set<string>>();
/** How far around the bot an escape may cut through its own blocks. */
const OWN_ESCAPE_RADIUS = 3;

/** The bot's own breakable blocks within `OWN_ESCAPE_RADIUS` of its feet (feet-1 up to the roof line). */
export function ownEscapeCells(bot: Bot, feet: Vec3, oracle: OwnBlockOracle | null = ownBlockOracle): Vec3[] {
  if (oracle === null || typeof bot.blockAt !== "function") return [];
  const cells: Vec3[] = [];
  for (let dx = -OWN_ESCAPE_RADIUS; dx <= OWN_ESCAPE_RADIUS; dx++) for (let dz = -OWN_ESCAPE_RADIUS; dz <= OWN_ESCAPE_RADIUS; dz++) {
    for (let dy = 0; dy <= 2; dy++) {
      const cell = feet.offset(dx, dy, dz);
      const block = bot.blockAt(cell);
      if (block === null || block.boundingBox !== "block" || isNaturalBlock(block.name)) continue;
      try { if (oracle(bot, cell, block.name)) cells.push(cell); } catch { /* unknown is not ours */ }
    }
  }
  return cells;
}

/**
 * Run `action` with the pathfinder allowed to break the bot's own placed
 * blocks around it. 2026-12-19 02:03 the bot sealed a night shelter in the
 * one-block gap between its house wall and a stray second plank shell; the
 * planks were its own, but only cobblestone fill was ever diggable, and it
 * sat there 34 hours retrying the same route home.
 */
export async function withOwnBlockEscape<T>(bot: Bot, cells: readonly Vec3[], action: () => Promise<T>): Promise<T> {
  if (cells.length === 0) return action();
  const previous = ownBreakCells.get(bot);
  ownBreakCells.set(bot, new Set([...(previous ?? []), ...cells.map(c => `${c.x},${c.y},${c.z}`)]));
  try {
    return await action();
  } finally {
    if (previous === undefined) ownBreakCells.delete(bot);
    else ownBreakCells.set(bot, previous);
  }
}

/**
 * A trip that found no route from under cover may be walled in by the
 * bot's own fill: retry it once with that fill diggable. Out in the open a
 * NoPath is the terrain's, and digging cobblestone would only cut through
 * someone's wall.
 */
async function digOutThroughOwnFill(bot: Bot, result: TravelWaitResult, options: TravelWaitOptions, retry: () => Promise<TravelWaitResult>): Promise<TravelWaitResult> {
  // Beside home the home route reports a blocked entrance, not NoPath. Boxed
  // into one cell there, no entrance repair can help: 2026-12-08 the bot sat
  // 7 hours in a 1x1 pocket two blocks from home, cobblestone fill between.
  if ((!isNoPath(result) && !entranceBlocked(result)) || options.signal?.aborted === true || options.shouldAbort?.() === true) return result;
  const self = bot.entity?.position;
  if (self === undefined) return result;
  // In the open a NoPath is the terrain's, unless the bot's own blocks are
  // what wall its cell: 2026-12-20 a stray shell's roof was gone but its
  // planks, the bed and a six-block drop still boxed the bot in a doorway.
  const boxed = boxedInByOwnFill(bot, self) || boxedInByOwnBlocks(bot, self);
  if (!hasRoof(bot, self) && !boxed) return result;
  if (!isNoPath(result) && !boxed) return result;
  const own = ownEscapeCells(bot, self.floored());
  logger.warn({ at: { x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) }, ownBlocks: own.length, error: result.status === "failed" ? result.error : undefined }, "no route out from under cover; retrying through the bot's own cobblestone fill");
  return withOwnFillDigging(bot, () => withOwnBlockEscape(bot, own, () => withPathfinderDigging(bot, true, retry)));
}

/** A doorway descent may need four blocks to the support floor (three air). */
export function doorwayDropLimit(health: number): number { return health < 14 ? 3 : Math.min(5, health - 14 + 4); }

export async function withPathfinderDropLimit<T>(bot: Bot, limit: number, action: () => Promise<T>): Promise<T> {
  const movements = getMovements(bot);
  const previous = movements?.maxDropDown;
  if (movements !== null) movements.maxDropDown = Math.max(3, Math.min(5, limit));
  try { return await action(); }
  finally {
    if (movements !== null && previous !== undefined) movements.maxDropDown = previous;
    const current = getMovements(bot);
    if (current !== null && previous !== undefined) current.maxDropDown = previous;
  }
}

/**
 * Force-reinitialize the pathfinder after a stall or timeout. Stale internal
 * state (wedged A*, a never-settling goal, a corrupted Movements object) can
 * persist across task boundaries and make every subsequent trip fail
 * identically. Clearing the cache and rebuilding Movements gives the next
 * route a clean start.
 */
function resetPathfinder(bot: Bot): void {
  try { invalidateDynamicGoal(bot); } catch { /* disconnect cleanup */ }
  try { bot.pathfinder.stop(); } catch { /* disconnect cleanup */ }
  try { bot.pathfinder.setGoal(null); } catch { /* disconnect cleanup */ }
  movementsByBot.delete(bot);
  logger.warn("pathfinder forcefully reset after stall/timeout");
  // Rebuild fresh movements so the next trip starts clean.
  getMovements(bot);
}

function getPlayerEntity(bot: Bot, playerName: string): Entity | null {
  // `Player.entity` is typed non-null but is absent until the player is
  // within render distance of the bot.
  return bot.players[playerName]?.entity ?? null;
}

/** Start a one-shot pathfinder goal and return its settlement promise.
 *
 * This deliberately does not detach the Mineflayer promise. Callers that own
 * a world lease must keep awaiting this promise so a replacement action cannot
 * overlap a still-running pathfinder operation.
 */
async function startGoto(bot: Bot, goal: Pathfinder.goals.Goal, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const removeAbort = stopOnAbort(bot, signal);
  try {
    await bot.pathfinder.goto(goal);
  } catch (err) {
    logger.debug({ err: String(err) }, "movement goal ended");
    throw err;
  } finally {
    removeAbort();
  }
}

function stopOnAbort(bot: Bot, signal?: AbortSignal): () => void {
  if (!signal) return () => undefined;
  const stop = (): void => { try { bot.pathfinder.stop(); } catch { /* disconnect cleanup */ } };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return () => signal.removeEventListener("abort", stop);
}

/** Walk to a player's current position, then stop. */
export async function comeToPlayer(bot: Bot, playerName: string, signal?: AbortSignal): Promise<MovementResult> {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { ok: false, status: "not_ready" };
  getMovements(bot);

  const target = getPlayerEntity(bot, playerName);
  if (!target) return { ok: false, status: "player_not_found" };

  const p = target.position;
  const here = self.position;
  if (Math.hypot(here.x - p.x, here.y - p.y, here.z - p.z) <= ARRIVE_RANGE) {
    return { ok: true, status: "already_there" };
  }

  await startGoto(bot, new goals.GoalNear(p.x, p.y, p.z, ARRIVE_RANGE), signal);
  return { ok: true, status: "done" };
}

/** Keep within follow range of a player, re-pathing as they move. */
export async function followPlayer(bot: Bot, playerName: string, signal?: AbortSignal): Promise<MovementResult> {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { ok: false, status: "not_ready" };
  getMovements(bot);

  const target = getPlayerEntity(bot, playerName);
  if (!target) return { ok: false, status: "player_not_found" };

  // Dynamic goal: pathfinder re-computes the path as the target moves.
  throwIfAborted(signal);
  installDynamicGoal(bot, lease.owner, signal, new goals.GoalFollow(target, FOLLOW_RANGE));
  return { ok: true, status: "started" };
}

/** Cancel any active movement goal, including a follow. */
export function stopFollowing(bot: Bot, signal?: AbortSignal): MovementResult {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  throwIfAborted(signal);
  invalidateDynamicGoal(bot);
  bot.pathfinder.stop();
  bot.pathfinder.setGoal(null);
  return { ok: true, status: "done" };
}

/** Stop in place wherever the bot currently is. */
export function waitHere(bot: Bot, signal?: AbortSignal): MovementResult {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  throwIfAborted(signal);
  invalidateDynamicGoal(bot);
  bot.pathfinder.stop();
  bot.pathfinder.setGoal(null);
  return { ok: true, status: "done" };
}

/**
 * Fallback movement when the pathfinder is wedged: turn to face a target
 * position and walk forward for up to `budgetMs`, periodically polling
 * whether the bot is getting closer. When forward progress stalls, the
 * bot punches through soft blocks in front of it (dirt, sand, gravel,
 * grass, leaves, wood, etc.) so it can escape small terrain pockets.
 * Returns true when the bot reaches the destination (within `range`),
 * false when the budget runs out.
 */
/**
 * Face and dig one cell for emergency movement. Both calls are raced against
 * the task's abort signal and a time bound: a bare `bot.dig` that straddles a
 * death never settles and would wedge the task (see raceAbort).
 */
async function digCell(bot: Bot, block: import("prismarine-block").Block, signal: AbortSignal | undefined): Promise<void> {
  await quietPathfinder(bot);
  await raceAbort(bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true), signal, { timeoutMs: 2_000, label: "look" });
  await raceAbort(bot.dig(block, true), signal, {
    timeoutMs: digBudgetMs(bot, block) ?? 30_000,
    label: "dig",
    onStop: () => bot.stopDigging(),
  });
}

/** Longest wait for an interrupted pathfinder dig to let go. */
const PATHFINDER_DIG_SETTLE_MS = 1_000;

/**
 * Stop the pathfinder and let its own dig settle before an emergency dig.
 * While its `digging` flag is set, every path reset calls bot.stopDigging()
 * and cancels whatever dig is in flight, ours included: a climb out of a
 * branch mine at 512,51,333 failed "Digging aborted" 112 times in two
 * minutes on the same stone, and 220 times in four such episodes on
 * 2026-12-15. A flag left set with no dig in flight is cleared through the
 * pathfinder's own listener.
 */
export async function quietPathfinder(bot: Bot): Promise<void> {
  const pathfinder = (bot as { pathfinder?: { goal?: unknown; isMoving?: () => boolean; isMining?: () => boolean; setGoal?: (goal: null) => void } }).pathfinder;
  // A goal left from a failed trip keeps planning and digging the same
  // cell: idle when checked, mining again a second into our dig (19:25:42,
  // "pathfinderMining": true on each abort, 2026-12-15).
  if (pathfinder === undefined) return;
  if (pathfinder.isMining?.() !== true && pathfinder.isMoving?.() !== true && (pathfinder.goal ?? null) === null) return;
  pathfinder.setGoal?.(null);
  const until = Date.now() + PATHFINDER_DIG_SETTLE_MS;
  while (pathfinder.isMining?.() === true && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 50));
  if (pathfinder.isMining?.() === true && (bot as { targetDigBlock?: unknown }).targetDigBlock == null) {
    logger.warn("pathfinder still flagged as mining with no dig in flight; clearing it");
    bot.emit("diggingAborted", null as never);
  }
}

/** Blocks that fall when the cell under them opens. */
const CLIMB_FALLING = /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;

/**
 * One step of an upward staircase: clear the block over the bot's head and
 * the two cells of the next step (feet+1, feet+2 one block ahead), then jump
 * onto it. Returns false when a cell cannot be cleared or there is no floor.
 */
async function climbStep(
  bot: Bot,
  feet: Vec3,
  dx: number,
  dz: number,
  isDiggable: (block: import("prismarine-block").Block | null) => boolean,
  equip: (block: import("prismarine-block").Block) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<boolean> {
  const floor = bot.blockAt(new Vec3(feet.x + dx, feet.y, feet.z + dz));
  if (floor === null || floor.boundingBox !== "block") return false;
  const cells = [new Vec3(feet.x, feet.y + 2, feet.z), new Vec3(feet.x + dx, feet.y + 1, feet.z + dz), new Vec3(feet.x + dx, feet.y + 2, feet.z + dz)];
  // Opening a cell next to lava (or under water) floods the stair.
  if (cells.some((cell) => cellTouchesLiquid(bot, cell))) return false;
  // Opening a cell under gravel or sand drops it into the stair: a climb
  // home dug under gravel at -3,51,-107, it fell into the bot's own cells,
  // and the bot suffocated (death 547, 2026-12-11).
  if (cells.some((cell) => !cells.some((other) => other.equals(cell.offset(0, 1, 0))) && CLIMB_FALLING.test(bot.blockAt(cell.offset(0, 1, 0))?.name ?? ""))) return false;
  for (const cell of cells) {
    const block = bot.blockAt(cell);
    if (block === null) return false;
    if (block.boundingBox !== "block") continue;
    if (!isDiggable(block)) return false;
    if (signal?.aborted) return false;
    try {
      await equip(block);
      logger.warn({ at: cell, name: block.name }, "walkToward climbing: clearing a stair cell");
      await digCell(bot, block, signal);
    } catch (err) {
      logger.warn({ at: cell, err: String(err), pathfinderMining: bot.pathfinder?.isMining?.() === true, onGround: bot.entity?.onGround === true }, "walkToward climb dig failed");
      return false;
    }
  }
  // Let the pathfinder take the one-block step: it centres the bot, which a
  // blind jump in a one-wide tunnel does not (the hitbox catches the wall).
  const startY = bot.entity?.position.y ?? feet.y;
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(feet.x + dx, feet.y + 1, feet.z + dz, 0)),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("step timed out")), 4_000)),
    ]);
  } catch {
    bot.pathfinder.setGoal(null);
    await bot.lookAt(new Vec3(feet.x + dx + 0.5, feet.y + 1.6, feet.z + dz + 0.5), true);
    bot.setControlState("jump", true);
    bot.setControlState("forward", true);
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
    bot.setControlState("jump", false);
    bot.setControlState("forward", false);
  }
  return (bot.entity?.position.y ?? startY) > startY + 0.5;
}

/**
 * Hold the best carried tool for digging `block`, and wait for the swap: dig
 * time is fixed from the held item when the dig starts, so an un-awaited
 * equip dug the first cell with whatever was in hand. Checks the real held
 * item rather than a cached kind, which went stale when anything else
 * swapped the hand. (The 7.5 s-per-cell climb of 2026-10-04 18:20 was a
 * broken pickaxe; see craftPickaxeInField.)
 */
export async function equipDigTool(bot: Bot, block: import("prismarine-block").Block, signal?: AbortSignal): Promise<void> {
  const want = digToolKind(block);
  const bestTool = (): import("prismarine-item").Item | null => {
    const thrifty = thriftyPickaxe(bot.inventory?.items() ?? [], block);
    if (thrifty !== null) return thrifty;
    let best: import("prismarine-item").Item | null = null;
    let bestTier = 0;
    for (const item of bot.inventory?.items() ?? []) {
      const name = item.name.replace(/^minecraft:/, "");
      // Exact family: "axe" must not match "pickaxe".
      if (!name.endsWith(`_${want}`)) continue;
      const tier = TOOL_TIERS[name.slice(0, -want.length - 1)] ?? 0;
      if (tier > bestTier) { best = item; bestTier = tier; }
    }
    return best;
  };
  let best = bestTool();
  // A pickaxe that broke mid-climb left every later stone cell dug by hand
  // at 7.5 s (23:28:32, 55 cobblestone and a table carried): make one here.
  if (best === null && want === "pickaxe" && pickaxeFallback !== null && Date.now() - (lastPickaxeFallback.get(bot) ?? 0) >= PICKAXE_FALLBACK_COOLDOWN_MS) {
    lastPickaxeFallback.set(bot, Date.now());
    await pickaxeFallback(bot, signal).catch(() => undefined);
    best = bestTool();
  }
  if (best === null || bot.heldItem?.name === best.name) return;
  await raceAbort(bot.equip(best, "hand"), signal, { timeoutMs: 2_000, label: "equip" }).catch(() => undefined);
}

/**
 * The stone pickaxe for a pickaxe block it can harvest, so plain stone never
 * wears down the iron one. Each iron pickaxe costs 3 of the iron the armor
 * needs: 11 were crafted and 7 broken in one world, more iron than a
 * helmet, chestplate and boots, and no armor was ever made (2026-10-22).
 * Null when no stone pickaxe is carried or the block needs a better one
 * (diamond, gold, redstone).
 */
export function thriftyPickaxe<T extends { name: string; type?: number }>(
  items: readonly T[],
  block: { name: string; material?: string | null; canHarvest?: (type: number | null) => boolean },
): T | null {
  if (digToolKind(block) !== "pickaxe") return null;
  const stone = items.find((item) => item.name.replace(/^minecraft:/, "") === "stone_pickaxe");
  if (stone === undefined) return null;
  if (typeof block.canHarvest === "function" && stone.type !== undefined && !block.canHarvest(stone.type)) return null;
  return stone;
}

const TOOL_TIERS: Record<string, number> = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 };

/** Makes a pickaxe where the bot stands (the skills layer's field craft). */
export type PickaxeFallback = (bot: Bot, signal?: AbortSignal) => Promise<unknown>;
let pickaxeFallback: PickaxeFallback | null = null;
let homingRecovery: PickaxeFallback | null = null;
const lastHomingRecovery = new WeakMap<Bot, number>();
/** Local survival work after a failed return; must never call homing recursively. */
export function setHomingRecovery(recovery: PickaxeFallback | null): void { homingRecovery = recovery; }
const lastPickaxeFallback = new WeakMap<Bot, number>();
/** One field-craft try per minute: with no wood it cannot succeed, and each try scans the inventory. */
const PICKAXE_FALLBACK_COOLDOWN_MS = 60_000;

/** Register how a dig with no pickaxe gets one (wired at startup; null clears it). */
export function setPickaxeFallback(fallback: PickaxeFallback | null): void {
  pickaxeFallback = fallback;
}

/**
 * Tool family that digs `block` fastest, from its registry material
 * ("mineable/pickaxe", ...). Name guessing sent andesite, diorite, tuff and
 * ores to the shovel, digging them at hand speed.
 */
export function digToolKind(block: { name: string; material?: string | null }): "pickaxe" | "axe" | "shovel" {
  const material = block.material ?? "";
  if (/pickaxe/.test(material)) return "pickaxe";
  if (/(^|\/)axe/.test(material)) return "axe";
  if (/shovel/.test(material)) return "shovel";
  const name = block.name.replace(/^minecraft:/, "");
  if (/_log$|_wood$|_planks$/.test(name)) return "axe";
  if (/^(dirt|grass_block|sand|red_sand|gravel|clay|coarse_dirt|rooted_dirt|mud|podzol|mycelium|snow_block|soul_sand|soul_soil)$/.test(name)) return "shovel";
  return "pickaxe";
}

/**
 * True when digging `cell` would let lava in from any side or water from
 * above or beside it. A staircase dug into an aquifer's side at y=13 flooded
 * and drowned the bot (2026-10-22 12:53); water below cannot flow up.
 */
export function cellTouchesLiquid(bot: Bot, cell: Vec3): boolean {
  const offsets = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const;
  for (const [ox, oy, oz] of offsets) {
    const name = bot.blockAt(cell.offset(ox, oy, oz))?.name ?? "";
    if (/lava/.test(name)) return true;
    if (oy !== -1 && /water/.test(name)) return true;
  }
  return false;
}

/** Head underwater with the air bar at or below half: leave the controls to the breath watch. */
function drowningRisk(bot: Bot): boolean {
  const self = bot.entity;
  if (self === null || self === undefined) return false;
  const head = bot.blockAt(self.position.offset(0, 1.62, 0).floored());
  return head !== null && /water|bubble_column/.test(head.name) && (bot.oxygenLevel ?? 20) <= 10;
}

/** True when at least 3 of the 4 cells beside the bot's feet are solid (a shaft or pit). */
function enclosedAtFeet(bot: Bot, feet: Vec3): boolean {
  let solid = 0;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    if (bot.blockAt(feet.offset(dx, 0, dz))?.boundingBox === "block") solid += 1;
  }
  return solid >= 3;
}

/** How far up `hasRoof` looks for a ceiling. */
const ROOF_SCAN = 24;

/** True when a solid block hangs over the bot's head: it is in a cave, not in the open. */
export function hasRoof(bot: Bot, position: Vec3): boolean {
  const head = position.floored().offset(0, 2, 0);
  for (let dy = 0; dy < ROOF_SCAN; dy++) {
    const block = bot.blockAt(head.offset(0, dy, 0));
    if (block === null) return false;
    if (block.boundingBox === "block") return true;
  }
  return false;
}

/** Legs a trip home re-plans after a reflex took the pathfinder's goal. */
const MAX_GOAL_CHANGES = 3;
/** Perch rescues one trip may make before it reports no progress. */
const MAX_PERCH_RESCUES = 2;
/** Replans after `raceTrip` marks a stalled move avoided before falling back to blind walking. */
const MAX_STALL_RETRIES = 3;
/** Hard cap for a perch rescue; fall damage still has to leave the bot above RESCUE_MIN_HEALTH. */
const RESCUE_MAX_DROP = 13;
/** Health a perch rescue must retain after its predicted fall damage. */
const RESCUE_MIN_HEALTH = 10;

/**
 * Get down from a perch the pathfinder will not leave. Steps toward `toward`
 * onto the nearest supported neighboring cell, including same-height ledges,
 * and allows only drops within the health-gated limit. Never steps into lava.
 * Returns true when the bot moved onto the landing.
 */
export async function stepOffPerch(bot: Bot, toward: { x: number; z: number }, signal?: AbortSignal): Promise<boolean> {
  const self = bot.entity;
  if (self === null || self === undefined || typeof bot.blockAt !== "function") return false;
  if ((bot.health ?? 20) < RESCUE_MIN_HEALTH) return false;
  // Fall damage is max(0, drop - 3), in half-hearts. Keep at least half
  // health after the landing and cap the drop even when the bot is full.
  const maxDrop = Math.min(RESCUE_MAX_DROP, Math.max(3, (bot.health ?? 20) - RESCUE_MIN_HEALTH + 3));
  const feet = self.position.floored();
  const landings: { dx: number; dz: number; depth: number }[] = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const side = feet.offset(dx, 0, dz);
    if (bot.blockAt(side)?.boundingBox !== "empty" || bot.blockAt(side.offset(0, 1, 0))?.boundingBox !== "empty") continue;
    for (let depth = 1; depth <= maxDrop + 1; depth++) {
      const block = bot.blockAt(side.offset(0, -depth, 0));
      if (block === null) break;
      if (/lava/.test(block.name)) break;
      if (block.boundingBox === "block" || /water/.test(block.name)) {
        // The pathfinder measures a drop from the feet to the floor block
        // (`depth`), not the air between, and refuses more than MAX_SAFE_DROP.
        if (depth >= 1 && depth - 1 <= maxDrop) landings.push({ dx, dz, depth: depth - 1 });
        break;
      }
    }
  }
  if (landings.length === 0) return false;
  const towardX = toward.x - self.position.x;
  const towardZ = toward.z - self.position.z;
  landings.sort((a, b) => Number(a.depth === 0) - Number(b.depth === 0)
    || a.depth - b.depth
    || (b.dx * towardX + b.dz * towardZ) - (a.dx * towardX + a.dz * towardZ));
  const pick = landings[0]!;
  logger.warn({ at: { x: feet.x, y: feet.y, z: feet.z }, step: [pick.dx, pick.dz], drop: pick.depth }, "stranded on a perch; stepping off");
  return withSpan("movement", "step_off_perch", () => stepOff(bot, feet, pick, signal), {
    attrs: { from: flooredPoint(feet), drop: pick.depth },
    settle: (stepped) => stepped ? { status: "ok" } : { status: "failed", reason: { code: "path.perch_stranded" } },
  });
}

async function stepOff(bot: Bot, feet: Vec3, pick: { dx: number; dz: number; depth: number }, signal?: AbortSignal): Promise<boolean> {
  const self = bot.entity;
  if (self === null || self === undefined) return false;
  const startPosition = self.position.clone();
  const startY = startPosition.y;
  bot.clearControlStates();
  await raceAbort(bot.lookAt(new Vec3(feet.x + pick.dx + 0.5, self.position.y + 1.6, feet.z + pick.dz + 0.5), true), signal, { timeoutMs: 2_000, label: "look" });
  bot.setControlState("forward", true);
  try {
    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      if (signal?.aborted) break;
      const now = bot.entity;
      if (now === null || now === undefined) break;
      const moved = Math.hypot(now.position.x - startPosition.x, now.position.z - startPosition.z);
      if (now.onGround === true && (now.position.y < startY - 0.5 || moved >= 0.8)) break;
    }
  } finally {
    bot.setControlState("forward", false);
  }
  // Let the fall finish before the next leg plans from mid-air.
  const settle = Date.now() + 2_000;
  while (Date.now() < settle && bot.entity?.onGround === false) await new Promise<void>((resolve) => setTimeout(resolve, 100));
  const final = bot.entity?.position;
  return final !== undefined && (final.y < startY - 0.5 || Math.hypot(final.x - startPosition.x, final.z - startPosition.z) >= 0.5);
}

/** How far a swimming bot looks for a bank to climb out onto. */
const SHORE_SCAN = 6;
const SHORE_SWIM_MS = 8_000;

/** A cell the bot can stand in: solid floor, two non-liquid open cells. */
function standable(bot: Bot, cell: Vec3): boolean {
  const open = (pos: Vec3): boolean => {
    const block = bot.blockAt(pos);
    return block !== null && block.boundingBox === "empty" && !/water|lava/.test(block.name);
  };
  return bot.blockAt(cell.offset(0, -1, 0))?.boundingBox === "block" && open(cell) && open(cell.offset(0, 1, 0));
}

/** A cell the bot can swim through. */
function swimmable(bot: Bot, cell: Vec3): boolean {
  const block = bot.blockAt(cell);
  return block !== null && block.boundingBox === "empty" && /^(?:water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/.test(block.name);
}

/**
 * A water route from the bot's cell to a reachable bank, ending on the
 * standable cell. A straight line toward the nearest bank hits the corner
 * between a pool and the bank: 2026-12-24 the bot pressed into gravel at
 * (508,342) for twelve hours, four swum cells from the bank.
 */
export function reachableShorePath(bot: Bot, toward: { x: number; z: number }, scan = SHORE_SCAN): Vec3[] | null {
  const self = bot.entity;
  if (self === null || self === undefined) return null;
  const start = self.position.floored();
  if (!swimmable(bot, start)) return null;
  const keyOf = (cell: Vec3): string => `${cell.x},${cell.y},${cell.z}`;
  const prev = new Map<string, Vec3 | null>([[keyOf(start), null]]);
  const depth = new Map<string, number>([[keyOf(start), 0]]);
  const queue: Vec3[] = [start];
  let best: { cell: Vec3; parent: Vec3; score: number } | null = null;
  const startGoal = Math.hypot(toward.x - start.x, toward.z - start.z);
  for (let i = 0; i < queue.length && i < 1000; i++) {
    const at = queue[i]!;
    const d = depth.get(keyOf(at))!;
    // A bank is one block sideways and level with the water, or one above
    // it when the bot jumps out.
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      for (const dy of [0, 1]) {
        const next = at.offset(dx, dy, dz);
        if (prev.has(keyOf(next))) continue;
        if (Math.abs(next.x - start.x) > scan || Math.abs(next.z - start.z) > scan || next.y > start.y + 3 || next.y < start.y - 2) continue;
        if (!standable(bot, next)) continue;
        prev.set(keyOf(next), at);
        const score = d + 1 + (Math.hypot(toward.x - next.x, toward.z - next.z) - startGoal) * 0.25;
        if (best === null || score < best.score) best = { cell: next, parent: at, score };
      }
    }
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const next = at.offset(dx, dy, dz);
      const key = keyOf(next);
      if (prev.has(key)) continue;
      if (Math.abs(next.x - start.x) > scan || Math.abs(next.z - start.z) > scan || next.y > start.y + 3 || next.y < start.y - 2) continue;
      if (!swimmable(bot, next)) continue;
      prev.set(key, at);
      depth.set(key, d + 1);
      queue.push(next);
    }
  }
  if (best === null) return null;
  const path: Vec3[] = [best.cell];
  let cur: Vec3 | null = best.parent;
  while (cur !== null) {
    path.push(cur);
    cur = prev.get(keyOf(cur)) ?? null;
  }
  return path.reverse();
}

/** Nearest standable bank cell within SHORE_SCAN of a swimming bot, preferring the side toward `toward`. */
export function nearestShore(bot: Bot, toward: { x: number; z: number }, scan = SHORE_SCAN): Vec3 | null {
  const self = bot.entity;
  if (self === null || self === undefined) return null;
  const feet = self.position.floored();
  let best: Vec3 | null = null;
  let bestScore = Infinity;
  for (let dx = -scan; dx <= scan; dx++) {
    for (let dz = -scan; dz <= scan; dz++) {
      for (let dy = -1; dy <= 2; dy++) {
        const cell = feet.offset(dx, dy, dz);
        if (!standable(bot, cell)) continue;
        const reach = Math.hypot(dx, dz) + Math.max(0, dy) * 2;
        const goal = Math.hypot(toward.x - cell.x, toward.z - cell.z) - Math.hypot(toward.x - feet.x, toward.z - feet.z);
        const score = reach + goal * 0.25;
        if (score < bestScore) { bestScore = score; best = cell; }
      }
    }
  }
  return best;
}

/**
 * Swim out of water the pathfinder will not plan from: in a cave pool its
 * start node has no floor and every leg ends "noPath" after one node, so the
 * bot treaded water until the trip gave up (18:59 2026-10-04, coal haul
 * stranded). Swims to the nearest bank, holding jump to stay up. Returns true
 * once the bot stands out of the water.
 */
export async function swimToShore(bot: Bot, toward: { x: number; z: number }, signal?: AbortSignal, scan = SHORE_SCAN): Promise<boolean> {
  const self = bot.entity;
  if (self === null || self === undefined || typeof bot.blockAt !== "function") return false;
  if (!/water/.test(bot.blockAt(self.position.floored())?.name ?? "")) return false;
  const route = reachableShorePath(bot, toward, scan);
  const shore = route?.at(-1) ?? null;
  if (route === null || shore === null || route.length < 2) {
    logger.warn({ from: self.position.floored(), scan }, "swimming with no bank in sight");
    return false;
  }
  logger.warn({ from: self.position.floored(), shore }, "stuck swimming; heading for the bank");
  bot.clearControlStates();
  bot.setControlState("jump", true);
  bot.setControlState("forward", true);
  let index = 1;
  try {
    // About 2 blocks/s swimming: a far bank needs longer than a near one.
    const deadline = Date.now() + Math.max(SHORE_SWIM_MS, self.position.distanceTo(shore) * 700);
    while (Date.now() < deadline) {
      if (signal?.aborted) break;
      const now = bot.entity;
      if (now === null || now === undefined) break;
      if (now.onGround && !/water/.test(bot.blockAt(now.position.floored())?.name ?? "")) return true;
      while (index < route.length - 1) {
        const wp = route[index]!;
        const feetY = Math.floor(now.position.y);
        const headY = Math.floor(now.position.y + 1.62);
        if (Math.floor(now.position.x) === wp.x && Math.floor(now.position.z) === wp.z
          && (feetY === wp.y || headY === wp.y)
          && Math.abs(now.position.x - (wp.x + 0.5)) <= 0.25
          && Math.abs(now.position.z - (wp.z + 0.5)) <= 0.25) index += 1;
        else break;
      }
      const wp = route[index]!;
      await raceAbort(bot.lookAt(new Vec3(wp.x + 0.5, wp.y + 0.8, wp.z + 0.5), true), signal, { timeoutMs: 1_000, label: "look" }).catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
    }
  } finally {
    bot.clearControlStates();
  }
  const final = bot.entity;
  return final !== null && final !== undefined && !/water/.test(bot.blockAt(final.position.floored())?.name ?? "");
}

/** Get unstuck when route legs make no progress: off a perch, or out of water. */
async function rescueStranded(bot: Bot, toward: { x: number; z: number }, signal?: AbortSignal): Promise<boolean> {
  if (await swimToShore(bot, toward, signal)) return true;
  return stepOffPerch(bot, toward, signal);
}

/**
 * Close a door this bot opened once it has walked through, as a player
 * would, so mobs cannot wander into the house. It only happens while the
 * task that opened it still holds its world lease; a door already out of
 * reach or left behind by a finished task stays open.
 */
function closeDoorBehind(bot: Bot, at: Vec3, lease: WorldActionLease): void {
  if (typeof bot.on !== "function" || typeof bot.removeListener !== "function") return;
  const centre = at.offset(0.5, 0.5, 0.5);
  const crossing = doorCrossing(bot, at);
  let done = false;
  const stop = (): void => { done = true; bot.removeListener("physicsTick", tick); };
  const tick = (): void => {
    if (done) return;
    const self = bot.entity;
    const lower = bot.blockAt(at);
    if (lease.signal.aborted || self === null || self === undefined
      || !lower?.name.endsWith("_door") || lower.getProperties().open !== true) { stop(); return; }
    const feet = self.position;
    const eye = feet.offset(0, 1.62, 0);
    if (eye.distanceTo(centre) > 4.5) { logger.info({ at }, "left door open: walked out of reach"); stop(); return; }
    // Only once through: a door opened from across the room was shut in
    // the bot's face before it took a step, and the route failed at the
    // closed door (door-closed-behind-level, 0/3 on main).
    if (crossing !== null && Math.sign(feet[crossing.axis] - centre[crossing.axis]) === crossing.side) return;
    // Wait until clear of the doorway so the panel cannot swing into the bot.
    if (Math.max(Math.abs(feet.x - centre.x), Math.abs(feet.z - centre.z)) < 1.8 && Math.abs(feet.y - at.y) < 2) return;
    // No line-of-sight check: an open panel hugs the cell edge, so a ray at
    // the cell centre misses it and canSeeBlock stays false all the way down
    // the stairs (13:40 2026-10-21).
    stop();
    try { lease.beforeMutation?.({ action: "interact", point: at, blockName: lower.name }); }
    catch { return; }
    void bot.activateBlock(lower).then(
      () => logger.info({ at, name: lower.name }, "closed door behind"),
      (err: unknown) => logger.warn({ at, err: String(err) }, "could not close door behind"),
    );
  };
  bot.on("physicsTick", tick);
  void lease.acknowledged.then(stop, stop);
}

/**
 * The axis a door is walked through and the side of it the bot opened it
 * from (null: opened from inside the doorway, where neither side is known).
 * A door's facing names its passage axis; without it, the axis the bot is
 * farther off along.
 */
function doorCrossing(bot: Bot, at: Vec3): { axis: "x" | "z"; side: number } | null {
  const feet = bot.entity?.position;
  if (feet === undefined || feet === null) return null;
  const dx = feet.x - (at.x + 0.5), dz = feet.z - (at.z + 0.5);
  const facing = bot.blockAt(at)?.getProperties().facing;
  const axis = facing === "north" || facing === "south" ? "z"
    : facing === "east" || facing === "west" ? "x"
      : Math.abs(dx) >= Math.abs(dz) ? "x" : "z";
  const offset = axis === "x" ? dx : dz;
  return Math.abs(offset) < 0.5 ? null : { axis, side: Math.sign(offset) };
}

/** Closed doors farther than this are not walked to; the room's own door is well inside it. */
const DOOR_APPROACH_DISTANCE = 12;

/**
 * Open one visible wooden door, walking up to the nearest closed one first
 * when none is within interaction reach, then verify both halves. 2026-10-21
 * the bot sat in the new 7x7 upstairs room for hours: its only door, at
 * 67,106,54, was five blocks from the bot's eye at 64,106,50, just past
 * reach, so every trip home ended NoPath inside the sealed room.
 */
export async function openReachableDoor(bot: Bot, signal?: AbortSignal): Promise<boolean> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  throwIfAborted(signal);
  const self = bot.entity;
  if (self === null || typeof bot.findBlocks !== "function" || typeof bot.canSeeBlock !== "function") return false;
  const ids = bot.registry.blocksArray.filter(block => block.name.endsWith("_door") && block.name !== "iron_door").map(block => block.id);
  const closedDoors = (maxDistance: number) => bot.findBlocks({ matching: ids, maxDistance, count: 16 }).map(pos => bot.blockAt(pos))
    .filter((block): block is NonNullable<typeof block> => block !== null)
    .filter(block => block.getProperties().half === "lower" && doorBlocksPassage(bot, block));
  const inReach = () => {
    const eye = self.position.offset(0, 1.62, 0);
    return closedDoors(6)
      .filter(block => eye.distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= 4.5 && bot.canSeeBlock(block))
      .sort((a, b) => eye.distanceTo(a.position) - eye.distanceTo(b.position));
  };
  let door = inReach()[0];
  if (door === undefined) {
    const feet = self.position;
    const target = closedDoors(DOOR_APPROACH_DISTANCE)
      .filter(block => Math.abs(block.position.y - Math.floor(feet.y)) <= 2
        && feet.distanceTo(block.position.offset(0.5, 0, 0.5)) <= DOOR_APPROACH_DISTANCE)
      .sort((a, b) => feet.distanceTo(a.position) - feet.distanceTo(b.position))[0];
    if (target === undefined) return false;
    logger.info({ at: target.position, from: feet }, "walking to closed door for navigation");
    const trip = bot.pathfinder.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2))
      .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
    await raceTrip(bot, trip, { timeoutMs: 15_000, signal });
    throwIfAborted(signal);
    door = inReach()[0];
    if (door === undefined) return false;
  }
  lease.beforeMutation?.({ action: "interact", point: door.position, blockName: door.name });
  const wasOpen = door.getProperties().open === true;
  await raceAbort(bot.activateBlock(door), signal, { timeoutMs: 2_000, label: "open door" });
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const lower = bot.blockAt(door.position);
    const upper = bot.blockAt(door.position.offset(0, 1, 0));
    if (lower?.name === door.name && upper?.name === door.name
      && lower.getProperties().open !== wasOpen && upper.getProperties().open !== wasOpen) {
      // A turned door clears its way by shutting: leave it so.
      if (wasOpen) { logger.info({ at: door.position, name: door.name }, "shut a turned door that lay across its doorway"); return true; }
      logger.info({ at: door.position, name: door.name }, "opened door for navigation");
      closeDoorBehind(bot, door.position, lease);
      return true;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }
  logger.warn({ at: door.position, name: door.name }, "door did not open; navigation remains blocked");
  return false;
}

/**
 * True when the door's panel, as it stands, lies across its doorway: the
 * cell between two walls is crossed along the open axis, and a panel thin
 * along that axis blocks it. With no clear doorway (no two facing walls),
 * a shut door is the obstacle, as before.
 */
export function doorBlocksPassage(bot: Bot, door: { position: Vec3; getProperties(): Record<string, unknown>; shapes?: number[][] }): boolean {
  const solid = (dx: number, dz: number): boolean => bot.blockAt(door.position.offset(dx, 0, dz))?.boundingBox === "block";
  const alongZ = solid(1, 0) && solid(-1, 0);
  const alongX = solid(0, 1) && solid(0, -1);
  const shapes = door.shapes ?? [];
  if (alongZ === alongX || shapes.length === 0) return door.getProperties().open === false;
  return shapes.some(([x0, , z0, x1, , z1]) => alongZ ? z1! - z0! < 1 && x1! - x0! > 0.9 : x1! - x0! < 1 && z1! - z0! > 0.9);
}

/** Consecutive failed steps before a staircase climb gives up. */
const CLIMB_MAX_FAILURES = 4;

/**
 * Staircase straight up toward `destination` until the bot is within 2
 * blocks of its height. One tight loop: dig the step, take it, repeat — no
 * forward walking in between, which dropped the bot back off the stair it had
 * just cut. Climbing out of a y=37 cave through the walkToward stall detector
 * managed ~1 block per 8 s and was cancelled by the task watchdog every 5 min
 * (2026-10-04). Returns the height gained.
 */
export async function climbToward(
  bot: Bot,
  destination: { x: number; y: number; z: number },
  isDiggable: (block: import("prismarine-block").Block | null) => boolean,
  equip: (block: import("prismarine-block").Block) => Promise<void> | void,
  options: { deadline: number; signal?: AbortSignal },
): Promise<number> {
  const startY = bot.entity?.position.y ?? 0;
  let failures = 0;
  while (Date.now() < options.deadline && failures < CLIMB_MAX_FAILURES) {
    if (options.signal?.aborted) break;
    const self = bot.entity;
    if (self === null || self === undefined) break;
    const feet = self.position.floored();
    // Near the target height, stop only once out in the open: a climb that
    // ended at y=61 still buried in its own shaft (surface y=62) then
    // tunnelled sideways toward home and timed out (2026-10-22 11:11).
    if (destination.y - self.position.y < 3 && (destination.y - self.position.y < 1 || !enclosedAtFeet(bot, feet))) break;
    const towardX = destination.x - self.position.x;
    const towardZ = destination.z - self.position.z;
    const directions = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as [number, number][])
      .sort((a, b) => (b[0] * towardX + b[1] * towardZ) - (a[0] * towardX + a[1] * towardZ));
    let stepped = false;
    // With no pickaxe, each stone cell takes ~7.5 seconds by hand. Inside
    // an enclosed shaft a supported pillar clears one cell per level;
    // stairs clear three and repeatedly exhausted the return-home budget.
    const hasPickaxe = bot.inventory?.items?.().some(item => item.count > 0 && item.name.endsWith("_pickaxe")) ?? false;
    if (!hasPickaxe && enclosedAtFeet(bot, feet)) stepped = await pillarStep(bot, feet, isDiggable, equip, options.signal);
    for (const [dx, dz] of directions) {
      if (stepped) break;
      if (options.signal?.aborted) break;
      stepped = await climbStep(bot, feet, dx, dz, isDiggable, equip, options.signal);
      if (stepped) break;
    }
    // Tower straight up only inside a shaft. In the open, a pillar strands
    // the bot on a column it may not dig and cannot drop from (18:31
    // 2026-10-04: three blocks of cobblestone with a 4-block fall around).
    if (!stepped && !options.signal?.aborted && enclosedAtFeet(bot, feet)) stepped = await pillarStep(bot, feet, isDiggable, equip, options.signal);
    failures = stepped ? 0 : failures + 1;
  }
  const gained = (bot.entity?.position.y ?? startY) - startY;
  logger.info({ gained: Number(gained.toFixed(1)), y: Math.floor(bot.entity?.position.y ?? 0), targetY: destination.y }, "staircase climb finished");
  return gained;
}

/** Throwaway blocks a trapped bot may stand on while towering up. */
const PILLAR_ITEMS = ["cobblestone", "dirt", "cobbled_deepslate", "andesite", "diorite", "granite", "netherrack"];
/** Feet blocks a pillar placement can replace (excludes torches and fixtures). */
const REPLACEABLE_AT_FEET = /^(?:air|cave_air|void_air|water|flowing_water|short_grass|grass|tall_grass|fern|large_fern|dead_bush|snow|vine|glow_lichen)$/;

/** Clear the block overhead, jump, and place a block where the bot stood. */
async function pillarStep(
  bot: Bot,
  feet: Vec3,
  isDiggable: (block: import("prismarine-block").Block | null) => boolean,
  equip: (block: import("prismarine-block").Block) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const atFeet = bot.blockAt(feet);
  if (atFeet !== null && !REPLACEABLE_AT_FEET.test(atFeet.name.replace(/^minecraft:/, ""))) return false;
  const item = bot.inventory.items().find((candidate) => PILLAR_ITEMS.includes(candidate.name.replace(/^minecraft:/, "")));
  if (item === undefined) return false;
  const below = bot.blockAt(feet.offset(0, -1, 0));
  if (below === null || below.boundingBox !== "block") return false;
  for (const cell of [feet.offset(0, 2, 0)]) {
    if (cellTouchesLiquid(bot, cell)) return false;
    if (CLIMB_FALLING.test(bot.blockAt(cell.offset(0, 1, 0))?.name ?? "")) return false;
    const block = bot.blockAt(cell);
    if (block === null) return false;
    if (block.boundingBox !== "block") continue;
    if (!isDiggable(block)) return false;
    try {
      await equip(block);
      await digCell(bot, block, signal);
    } catch { return false; }
  }
  const autoEat = (bot as unknown as { autoEat?: { disableAuto?: () => void; enableAuto?: () => void; cancelEat?: () => Promise<void> | void } }).autoEat;
  autoEat?.disableAuto?.();
  try {
    await Promise.resolve(autoEat?.cancelEat?.()).catch(() => undefined);
    await bot.equip(item, "hand");
    await bot.lookAt(feet.offset(0.5, -0.5, 0.5), true);
    const startY = bot.entity?.position.y ?? feet.y;
    bot.setControlState("jump", true);
    const deadline = Date.now() + 800;
    while ((bot.entity?.position.y ?? startY) < startY + 1 && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 50));
    await bot.placeBlock(below, new Vec3(0, 1, 0));
    bot.setControlState("jump", false);
    // Mining starts with the airborne penalty baked into its duration.
    // Starting the next overhead dig before landing took ~37.5s instead
    // of 7.5s per stone cell in the survival smoke test.
    const settle = Date.now() + 2_000;
    while (bot.entity?.onGround === false && Date.now() < settle) {
      if (signal?.aborted) return false;
      await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    if (bot.entity?.onGround !== true || bot.entity.position.y < startY + 0.5) return false;
    logger.warn({ at: feet }, "walkToward climbing: towered up one block");
    return true;
  } catch (err) {
    logger.warn({ at: feet, err: String(err) }, "walkToward tower step failed");
    return false;
  } finally {
    bot.setControlState("jump", false);
    autoEat?.enableAuto?.();
  }
}

/**
 * Tower straight up `steps` blocks on throwaway blocks, digging natural
 * headroom as needed. Returns the steps taken. Used as a combat perch: a
 * zombie crowd cannot reach a bot two blocks up (2026-10-22: three cave
 * zombies took it from 20 to 0 in 11 seconds while it tried to run).
 */
export async function towerUp(bot: Bot, steps: number, signal?: AbortSignal): Promise<number> {
  const isDiggable = (block: import("prismarine-block").Block | null): boolean => {
    if (block === null || block.boundingBox !== "block") return false;
    const name = block.name.replace(/^minecraft:/, "");
    return isNaturalBlock(name) && name !== "bedrock" && block.hardness !== undefined && block.hardness >= 0;
  };
  const equip = (block: import("prismarine-block").Block): Promise<void> => equipDigTool(bot, block, signal);
  let taken = 0;
  for (; taken < steps; taken++) {
    const feet = bot.entity?.position.floored();
    if (feet === undefined || signal?.aborted) break;
    if (!await pillarStep(bot, feet, isDiggable, equip, signal)) break;
  }
  return taken;
}

/** Throwaway blocks carried for pillaring. */
export function pillarBlockCount(bot: Bot): number {
  return bot.inventory.items().filter((item) => PILLAR_ITEMS.includes(item.name.replace(/^minecraft:/, ""))).reduce((sum, item) => sum + item.count, 0);
}

/** The deepest fall a blind fallback walk may take (the pathfinder's own limit). */
const MAX_SAFE_DROP = 3;

/** Blocks of open air under the cell one step toward `target` (0 = level or rising ground). */
export function dropAhead(bot: Bot, from: Vec3, target: Vec3): number {
  if (typeof bot.blockAt !== "function") return 0;
  const dx = target.x - from.x;
  const dz = target.z - from.z;
  const length = Math.hypot(dx, dz);
  if (length < 0.5) return 0;
  const step = new Vec3(Math.floor(from.x + dx / length), Math.floor(from.y), Math.floor(from.z + dz / length));
  // Rising ground or a wall ahead: no drop.
  if (bot.blockAt(step)?.boundingBox === "block") return 0;
  for (let depth = 1; depth <= MAX_SAFE_DROP + 2; depth++) {
    const block = bot.blockAt(step.offset(0, -depth, 0));
    if (block === null) return 0;
    if (block.boundingBox === "block" || /water/.test(block.name)) return depth - 1;
  }
  return MAX_SAFE_DROP + 2;
}

export async function walkToward(
  bot: Bot,
  destination: Location,
  options: { range?: number; timeoutMs?: number; signal?: AbortSignal; allowDig?: boolean } = {},
): Promise<{ arrived: boolean; distance: number }> {
  const range = options.range ?? ARRIVE_RANGE;
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  await waitForMovementHold(options);
  const self = bot.entity;
  if (self === null) return { arrived: false, distance: -1 };

  bot.clearControlStates();
  let arrived = false;
  let lastDistance = self.position.distanceTo(new Vec3(destination.x, destination.y, destination.z));
  let stuckTicks = 0;
  let lastDigAt = 0;
  let lastStrafeAt = 0;
  let strafeSide = false;
  let barrenStalls = 0;

  const destinationVec = new Vec3(destination.x, destination.y, destination.z);

  const equipBestForDig = (block: import("prismarine-block").Block): Promise<void> => equipDigTool(bot, block, options.signal);

  // Blocks the bot is allowed to punch through during emergency movement.
  const isDiggable = (block: import("prismarine-block").Block | null): boolean => {
    if (block === null || block.boundingBox !== "block") return false;
    const name = block.name.replace(/^minecraft:/, "");
    if (name === "bedrock" || name === "obsidian" || name === "water" || name === "lava") return false;
    // Never dig placed chests, furnaces, crafting tables, or beds at home.
    // Only natural terrain: never tunnel through something a player built.
    if (!isNaturalBlock(name)) return false;
    return block.hardness !== undefined && block.hardness >= 0;
  };

  try {
    // Far below the destination (a cave or mine): climb out first, in one
    // go, rather than waiting for the stall detector to cut each step.
    if (options.allowDig !== false && destinationVec.y - self.position.y >= 3 && hasRoof(bot, self.position)) {
      await climbToward(bot, destinationVec, isDiggable, equipBestForDig, { deadline, signal: options.signal });
    }
    let yieldedToBreath = false;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) break;
      const current = bot.entity;
      if (current === null) break;

      const distance = current.position.distanceTo(destinationVec);
      if (distance <= range) { arrived = true; break; }

      // Out of air underwater: stop digging and steering, and let the breath
      // watch swim for air. The walk kept digging stairs while the bot drowned.
      if (drowningRisk(bot)) {
        if (!yieldedToBreath) bot.clearControlStates();
        yieldedToBreath = true;
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
        lastDistance = distance;
        continue;
      }
      yieldedToBreath = false;

      // If we are not making progress, try to clear obstacles.
      if (distance >= lastDistance - 0.5) {
        stuckTicks += 1;

        // Every few stuck ticks, try strafing side to side to get around
        // obstacles the digger can't reach.
        if (stuckTicks >= 4 && stuckTicks % 3 === 0) {
          strafeSide = !strafeSide;
          const now = Date.now();
          if (now - lastStrafeAt > 800) {
            lastStrafeAt = now;
            bot.setControlState(strafeSide ? "left" : "right", true);
            await new Promise<void>((resolve) => setTimeout(resolve, 600));
            bot.setControlState(strafeSide ? "left" : "right", false);
          }
        }

        // Check blocks directly ahead (toward destination) at foot and head level.
        if (stuckTicks >= 2 && options.allowDig !== false) {
          const footY = Math.floor(current.position.y);
          const headY = footY + 1;
          const feet = current.position.floored();

          // Compute the direction toward the goal and sort offsets so
          // the blocks closest to the goal are mined first.
          const towardX = destinationVec.x - current.position.x;
          const towardZ = destinationVec.z - current.position.z;
          const scoreOffset = (dx: number, dz: number): number =>
            dx * towardX + dz * towardZ; // dot product with goal direction

          const offsets: [number, number][] = ([
            [1, 0], [-1, 0], [0, 1], [0, -1],
            [1, 1], [1, -1], [-1, 1], [-1, -1],
          ] as [number, number][]).sort((a, b) => scoreOffset(b[0], b[1]) - scoreOffset(a[0], a[1]));

          let dug = false;
          // Destination well above (trapped in a cave or tunnel): climb a
          // staircase toward it. Digging straight ahead at the current depth
          // only lengthens the tunnel.
          if (destinationVec.y - current.position.y >= 3) {
            for (const [dx, dz] of offsets.filter(([ox, oz]) => ox === 0 || oz === 0)) {
              dug = await climbStep(bot, feet, dx, dz, isDiggable, equipBestForDig, options.signal);
              if (dug) break;
            }
            // No step to climb onto in any direction: tower straight up, but
            // only when trapped (under a roof or walled in). Out in the open a
            // failed route home re-ran this fallback until a five-block dirt
            // pillar stood beside home, and the bot stood on top of it for
            // most of two hours "refusing to step off a drop" (2026-12-13).
            if (!dug && (hasRoof(bot, current.position) || enclosedAtFeet(bot, feet))) dug = await pillarStep(bot, feet, isDiggable, equipBestForDig, options.signal);
            if (dug) { stuckTicks = 0; lastDistance = distance; continue; }
          }
          for (const [dx, dz] of offsets) {
            if (dug || options.signal?.aborted) break;
            for (const y of [footY, headY]) {
              if (options.signal?.aborted) break;
              const pos = new Vec3(feet.x + dx, y, feet.z + dz);
              const block = bot.blockAt(pos);
              if (block === null || !isDiggable(block) || cellTouchesLiquid(bot, pos)) continue;
              try {
                const now = Date.now();
                if (now - lastDigAt < 300) continue;
                lastDigAt = now;
                await equipBestForDig(block);
                logger.warn({ at: pos, name: block.name, distance: Number(distance.toFixed(1)), stuckTicks }, "walkToward clearing obstacle");
                await digCell(bot, block, options.signal);
                dug = true;
                stuckTicks = 0;
              } catch (err) {
                logger.warn({ at: pos, name: block.name, err: String(err) }, "walkToward dig failed");
              }
              if (dug) break;
            }
          }

          barrenStalls = dug ? 0 : barrenStalls + 1;
          if (barrenStalls >= 12) {
            logger.warn({ position: current.position, destination }, "walkToward blocked by protected or unsafe terrain; yielding to recovery");
            break;
          }
          if (!dug && stuckTicks % 20 === 0) {
            logger.warn({ position: current.position, distance: Number(distance.toFixed(1)), stuckTicks, ...standingDiagnostics(bot) }, "walkToward stalled, no diggable blocks found in adjacency");
          }

          // Much more patient — give the bot time to mine through obstacles.
          if (stuckTicks > 240) {
            logger.warn({ position: current.position, stuckTicks }, "walkToward giving up after sustained stall");
            break;
          }
        }
      } else {
        stuckTicks = 0;
        barrenStalls = 0;
        lastDistance = distance;
      }

      if (options.signal?.aborted) break;
      // Re-aim toward the destination and walk forward. A smooth look waits
      // on physics ticks, which stall while the bot is dead.
      try {
        await raceAbort(bot.lookAt(destinationVec.offset(0, 1, 0), true), options.signal, { timeoutMs: 2_000, label: "look" });
      } catch {
        if (options.signal?.aborted) break;
      }
      // Never walk off an edge: this fallback stepped off a dirt bridge the
      // pathfinder had built over a valley (25-block fall, death 3).
      if (dropAhead(bot, current.position, destinationVec) > MAX_SAFE_DROP) {
        logger.warn({ position: current.position, destination }, "walkToward refusing to step off a drop");
        break;
      }
      bot.setControlState("forward", true);
      bot.setControlState("jump", true); // helps with small obstacles

      await new Promise<void>((resolve) => {
        const abort = (): void => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { options.signal?.removeEventListener("abort", abort); resolve(); }, 250);
        options.signal?.addEventListener("abort", abort, { once: true });
      });
    }
  } finally {
    bot.clearControlStates();
  }

  const final = bot.entity;
  const finalDistance = final === null ? -1 : final.position.distanceTo(destinationVec);
  return { arrived, distance: finalDistance };
}

/** Navigate to the configured home location. */
export async function goHome(bot: Bot, home: HomeLocation, signal?: AbortSignal): Promise<MovementResult> {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { ok: false, status: "not_ready" };
  getMovements(bot);

  const homeDimension = (home.dimension ?? "").replace(/^minecraft:/, "");
  const currentDimension = (bot.game.dimension ?? "").replace(/^minecraft:/, "");
  if (currentDimension !== homeDimension) {
    return { ok: false, status: "wrong_dimension" };
  }

  const p = self.position;
  if (Math.hypot(p.x - home.x, p.y - home.y, p.z - home.z) <= ARRIVE_RANGE) {
    return { ok: true, status: "already_there" };
  }

  await startGoto(bot, new goals.GoalNear(home.x, home.y, home.z, ARRIVE_RANGE), signal);
  return { ok: true, status: "done" };
}

/** Navigate to an arbitrary location in the current dimension. */
export async function travelTo(bot: Bot, location: Location, signal?: AbortSignal): Promise<MovementResult> {
  const lease = requireWorldActionLease(signal);
  signal ??= lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { ok: false, status: "not_ready" };
  getMovements(bot);

  const p = self.position;
  if (Math.hypot(p.x - location.x, p.y - location.y, p.z - location.z) <= ARRIVE_RANGE) {
    return { ok: true, status: "already_there" };
  }

  await startGoto(bot, new goals.GoalNear(location.x, location.y, location.z, ARRIVE_RANGE), signal);
  return { ok: true, status: "done" };
}

export type TravelWaitStatus =
  | "arrived"
  | "already_there"
  | "not_ready"
  | "wrong_dimension"
  | "timed_out"
  | "aborted"
  | "failed";

export type TravelWaitResult =
  | { status: "arrived" | "already_there" | "not_ready" | "wrong_dimension" | "timed_out" | "aborted" }
  | { status: "failed"; error: string; reason?: TravelFailureReason };

/**
 * Why a trip failed, from the closed reason list (src/trace/reasons.ts).
 * Every `status: "failed"` built in this file sets one (movement-reasons
 * test); `travelReason` classifies results that lack it by their error text.
 * Callers used to keep only the status and report "could not return home:
 * failed", discarding which of these it was.
 */
export type TravelFailureReason = Extract<ReasonCode, `path.${string}`>;

/** A rejected pathfinder `goto`, classified by the error it threw. */
export function pathfinderFailure(err: unknown): { status: "failed"; error: string; reason: TravelFailureReason } {
  const error = String(err);
  return { status: "failed", error, reason: classifyTravelError(error) };
}

function classifyTravelError(error: string): TravelFailureReason {
  if (/NoPath|no path/i.test(error)) return "path.no_route";
  if (/GoalChanged/.test(error)) return "path.goal_changed";
  if (/stalled/i.test(error)) return "path.stalled";
  if (/entrance needs repair/.test(error)) return "path.entrance_blocked";
  if (/no progress/i.test(error)) return "path.no_progress";
  if (/arrival precondition/.test(error)) return "path.arrival_precondition";
  if (/reported arrival/.test(error)) return "path.false_arrival";
  if (/timed? ?out|Timeout/i.test(error)) return "path.timeout";
  return "path.pathfinder_error";
}

/** A route that stopped short: in water that is the lake/river, not the route. */
function noProgressReason(bot: Bot): TravelFailureReason {
  return (bot.entity as { isInWater?: boolean } | null)?.isInWater === true ? "path.water_blocked" : "path.no_progress";
}

/** The closed-list reason for a trip that did not arrive; null when it did. */
export function travelReason(result: TravelWaitResult): Reason | null {
  switch (result.status) {
    case "arrived":
    case "already_there":
      return null;
    case "not_ready": return { code: "path.not_ready" };
    case "wrong_dimension": return { code: "path.wrong_dimension" };
    case "timed_out": return { code: "path.timeout" };
    case "aborted": return { code: "interrupt.aborted" };
    case "failed": return { code: result.reason ?? classifyTravelError(result.error), detail: { error: result.error.slice(0, 500) } };
  }
}

// One block per server tick is still comfortably below vanilla's movement
// validation threshold, and halves the dead travel time between build cells.
const CREATIVE_FLIGHT_STEP = 1;
const CREATIVE_FLIGHT_TICK_MS = 50;
const CREATIVE_FLIGHT_REACH = 0.75;

type ClientPositionBot = Bot & {
  _client?: { write: (packet: string, data: Record<string, unknown>) => void };
};

/**
 * Move a creative bot without Mineflayer's creative.flyTo promise.
 *
 * creative.flyTo optimistically mutates bot.entity.position and waits for a
 * `move` event. Mineflayer physics does not emit/send that event while the
 * current block is unloaded, which is common in void-like or deep builds.
 * Send the same position packets explicitly and use the observed local
 * entity position only as the bounded step/arrival state. No synthetic event
 * is used to settle the operation.
 */
export async function creativeFlyToAndWait(
  bot: Bot,
  location: Location,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TravelWaitResult> {
  const lease = requireWorldActionLease(options.signal);
  const signal = options.signal ?? lease.signal;
  const self = bot.entity;
  const client = (bot as ClientPositionBot)._client;
  if (!self || client === undefined) return { status: "not_ready" };
  if (signal.aborted) return { status: "aborted" };

  enableCreativeFlight(bot);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRAVEL_TIMEOUT_MS);
  const destination = new Vec3(location.x, location.y, location.z);
  let commanded = self.position.clone();
  const stop = (): void => bot.creative?.stopFlying?.();
  try {
    while (true) {
      if (signal.aborted) return { status: "aborted" };
      const current = bot.entity;
      if (!current) return { status: "not_ready" };
      const distance = commanded.distanceTo(destination);
      if (distance <= CREATIVE_FLIGHT_REACH) {
        // Publish the exact endpoint once more immediately before the caller
        // performs its reach check; a server correction may have replaced the
        // entity position during the final flight tick.
        current.position = destination.clone();
        const packet = bot.supportFeature("positionPacketHasBitflags")
          ? { x: destination.x, y: destination.y, z: destination.z, flags: { onGround: false, hasHorizontalCollision: false } }
          : { x: destination.x, y: destination.y, z: destination.z, onGround: false };
        client.write("position", packet);
        return { status: "arrived" };
      }
      if (Date.now() >= deadline) return { status: "timed_out" };

      const step = Math.min(CREATIVE_FLIGHT_STEP, distance);
      const next = commanded.plus(destination.minus(commanded).scaled(step / distance));
      commanded = next;
      current.position = next;
      const packet = bot.supportFeature("positionPacketHasBitflags")
        ? { x: next.x, y: next.y, z: next.z, flags: { onGround: false, hasHorizontalCollision: false } }
        : { x: next.x, y: next.y, z: next.z, onGround: false };
      client.write("position", packet);

      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout;
        const abort = (): void => { clearTimeout(timer); signal.removeEventListener("abort", abort); resolve(); };
        timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, CREATIVE_FLIGHT_TICK_MS);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  } finally {
    stop();
  }
}

export interface TravelWaitOptions {
  /** Expected dimension; a mismatch aborts before any movement starts. */
  dimension?: string;
  /** Wall-clock budget for one trip, in milliseconds. */
  timeoutMs?: number;
  /**
   * Arrival tolerance in blocks (default 2). Pass `0` to land in the exact
   * cell (used by dig-trench primitives that advance one block at a time).
   */
  range?: number;
  /** Action-specific arrival: null means actual action preconditions hold. */
  arrivalCheck?: () => string | null;
  /**
   * Polled every ~250ms during the trip (Phase 8 cooperative interrupts).
   * When it returns true the trip resolves `"aborted"` and the pathfinder
   * goal is cancelled, so a preempted skill stops within a quarter second
   * instead of waiting out the travel timeout.
   */
  shouldAbort?: () => boolean;
  signal?: AbortSignal;
  /** Disable all pathfinder and fallback obstacle digging for safe exploration. */
  allowDig?: boolean;
}

const DEFAULT_TRAVEL_TIMEOUT_MS = 120_000;

/** Keep long home routes from turning into one expensive, fragile A* search. */
const HOME_LEG_LENGTH = 48;
/** Give each route leg a bounded budget so one bad leg cannot consume the trip. */
const HOME_LEG_TIMEOUT_MS = 60_000;
/** Further below the home floor than this, a failed approach is a climb, not a blocked door. */
const HOME_ENTRANCE_DEPTH = 6;
/** Further above the home floor than this, a failed approach is a perch to step off, not a blocked door. */
const HOME_ENTRANCE_HEIGHT = 6;
/** General travel also uses leg decomposition above this threshold. */
const TRAVEL_LEG_LENGTH = 48;
const TRAVEL_LEG_TIMEOUT_MS = 60_000;
/** A buried bot should use the surface as a transit corridor when possible. */
const SURFACE_SCAN_UP = 128;
const SURFACE_SCAN_DOWN = 32;

/** How often the travel loop re-checks `shouldAbort`. */
const ABORT_POLL_MS = 250;
/** Do not hold the world-action lease forever if pathfinder ignores stop(). */
const TRIP_SETTLE_GRACE_MS = 2_000;
/** If the pathfinder stays active this long without settling, force-reinitialize it. */
const PATHFINDER_STALL_MS = 30_000;
/** How often the stall detector polls `bot.pathfinder.goal` / `isMoving`. */
const PATHFINDER_STALL_POLL_MS = 5_000;

/**
 * Find a plausible standing Y in the currently loaded column. This is only a
 * route hint: unloaded columns return the fallback and the pathfinder remains
 * responsible for validating the actual path.
 */
function surfaceStandingY(bot: Bot, x: number, z: number, fallback: number): number {
  const currentY = Math.floor(bot.entity?.position.y ?? fallback);
  if (typeof bot.blockAt !== "function") return currentY;
  // The bot's own standing cell is ground truth for a reachable surface.
  // A wide sky-window scan can otherwise pick an overhang or a canopy ridge
  // many blocks above the bot (e.g. a ledge at y+16), producing route goals
  // the pathfinder cannot honor from the bot's actual altitude.
  const self = bot.entity;
  if (self !== null) {
    const feet = self.position.floored();
    if (Math.abs(feet.x - x) <= 4 && Math.abs(feet.z - z) <= 4) {
      const below = bot.blockAt(new Vec3(feet.x, feet.y - 1, feet.z));
      const at = bot.blockAt(new Vec3(feet.x, feet.y, feet.z));
      if (at?.boundingBox !== "block" && below?.boundingBox === "block") return feet.y;
    }
  }
  const minY = currentY - SURFACE_SCAN_DOWN;
  const maxY = currentY + SURFACE_SCAN_UP;
  // Prefer the standing level nearest the bot's own altitude: the bot's Y
  // is reachable by definition, while "highest solid with air above" can be
  // an overhang or canopy ridge the pathfinder cannot climb to. Ties break
  // toward the higher level (a short climb beats a long drop).
  let best: { y: number; dist: number } | null = null;
  for (let y = minY; y <= maxY; y++) {
    const block = bot.blockAt(new Vec3(Math.floor(x), y, Math.floor(z)));
    if (block?.boundingBox !== "block") continue;
    const above = bot.blockAt(new Vec3(Math.floor(x), y + 1, Math.floor(z)));
    // Any non-solid cell above counts as open: `cave_air`/`void_air` (e.g. a
    // shaft with open space above its floor) is standable open space, and
    // requiring literal "air" skips every cave/shaft floor.
    if (above !== null && above.boundingBox === "block") continue;
    // A lake bed under water is not a standing surface: picked as "ground"
    // it sent every home leg from a lake to y=44, deep under the land.
    if (above !== null && /water|lava/.test(above.name)) continue;
    const stand = y + 1;
    const dist = Math.abs(stand - currentY);
    if (best === null || dist < best.dist || (dist === best.dist && stand > best.y)) {
      best = { y: stand, dist };
    }
  }
  return best?.y ?? fallback;
}

/**
 * The topmost standing level in a loaded column (open cell over solid, with
 * no ground above), ignoring leaves so a tree canopy is not "the surface".
 * Returns null when the column is not loaded.
 */
export function skySurfaceY(bot: Bot, x: number, z: number): number | null {
  if (typeof bot.blockAt !== "function") return null;
  const bx = Math.floor(x);
  const bz = Math.floor(z);
  let sawLoaded = false;
  for (let y = 319; y >= -63; y--) {
    const block = bot.blockAt(new Vec3(bx, y, bz));
    if (block === null) { if (sawLoaded) return null; continue; }
    sawLoaded = true;
    if (block.boundingBox !== "block") continue;
    const name = block.name.replace(/^minecraft:/, "");
    if (name.endsWith("_leaves") || name.endsWith("_log")) continue;
    return y + 1;
  }
  return null;
}

/** Placed building materials: a ceiling made of these is a roof, not a cave. */
export function isBuildingBlockName(blockName: string): boolean {
  const name = blockName.replace(/^minecraft:/, "");
  return name.endsWith("_planks") || name.endsWith("_stairs") || name.endsWith("_slab") || name.endsWith("glass") ||
    name.endsWith("_glass_pane") || name.endsWith("bricks") || name === "cobblestone" || name.endsWith("_wool");
}

/** True when a built block sits in the home column between the head and the sky surface. */
function builtRoofOver(bot: Bot, home: HomeLocation, y: number, skyY: number): boolean {
  for (let ry = y + 2; ry < skyY; ry++) {
    const block = bot.blockAt(new Vec3(Math.floor(home.x), ry, Math.floor(home.z)));
    if (block !== null && isBuildingBlockName(block.name)) return true;
  }
  return false;
}

/** A home roof is shelter overhead, not the desired arrival floor. */
function homeStandingY(bot: Bot, home: HomeLocation, skyY: number | null): number {
  const y = Math.floor(home.y);
  // Keep the sky fallback for stale buried anchors; only a roof (a small gap,
  // or any height when it is built) plus server-observed standing space can
  // establish the interior floor. The base's roof is five blocks up.
  if (skyY !== null && skyY >= y && (skyY - y <= 4 || builtRoofOver(bot, home, y, skyY))) {
    // The stored Y may be the floor block itself rather than the cell above
    // it: then the interior is one up. Falling through to the sky surface
    // put "home" on the roof and the bot climbed onto it (eval scenario
    // home-entrance-blocked).
    for (const level of [y, y + 1]) {
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const feet = new Vec3(Math.floor(home.x) + dx, level, Math.floor(home.z) + dz);
        const floor = bot.blockAt(feet.offset(0, -1, 0));
        const lower = bot.blockAt(feet);
        const upper = bot.blockAt(feet.offset(0, 1, 0));
        if (floor?.boundingBox === "block" && lower?.boundingBox === "empty" && upper?.boundingBox === "empty"
          && !/water|lava/.test(lower.name) && !/water|lava/.test(upper.name)) return level;
      }
    }
    // Open home cell under a built roof, but no floor anywhere: the house
    // stands over a dug-out pit. Its interior is still home; the sky
    // surface is the roof, and on 2026-12-19 every trip home aimed there.
    const feet = new Vec3(Math.floor(home.x), y, Math.floor(home.z));
    const lower = bot.blockAt(feet);
    const upper = bot.blockAt(feet.offset(0, 1, 0));
    if (lower?.boundingBox === "empty" && upper?.boundingBox === "empty"
      && !/water|lava/.test(lower.name) && !/water|lava/.test(upper.name) && builtRoofOver(bot, home, y, skyY)) return y;
  }
  return skyY ?? surfaceStandingY(bot, home.x, home.z, y);
}

/** Closed doors and gates are the way in, not a wall. */
const HOME_PASSAGE = /_door$|_fence_gate$/;

/**
 * True when solid blocks stand between `from` and the home column at both
 * feet and head height: the bot is on the other side of a wall. Distance and
 * height alone accepted the cell just outside a sealed hut as home (2.55
 * blocks from the anchor, inside the 2.75 arrival radius), and go_home
 * reported completed from outside its own wall. Unloaded cells do not count
 * as walls, so an unknown column never blocks an arrival.
 */
export function walledOffFromHome(bot: Bot, home: Location, from: Location): boolean {
  if (typeof bot.blockAt !== "function") return false;
  const hx = Math.floor(home.x), hz = Math.floor(home.z);
  const fx = Math.floor(from.x), fz = Math.floor(from.z);
  if (fx === hx && fz === hz) return false;
  const feetY = Math.floor(from.y);
  const solid = (x: number, y: number, z: number): boolean => {
    const block = bot.blockAt(new Vec3(x, y, z));
    return block !== null && block.boundingBox === "block" && !HOME_PASSAGE.test(block.name);
  };
  // A wall fills both feet and head height. Walk open columns from the bot
  // to the home column, one block around the pair at most: a straight ray
  // clipped the corner of a block and walled off home from a cell diagonal
  // to it, so every trip home failed beside it (2026-11-30).
  const minX = Math.min(fx, hx) - 1, maxX = Math.max(fx, hx) + 1;
  const minZ = Math.min(fz, hz) - 1, maxZ = Math.max(fz, hz) + 1;
  const seen = new Set<string>([`${fx},${fz}`]);
  const queue: [number, number][] = [[fx, fz]];
  while (queue.length > 0) {
    const [x, z] = queue.shift()!;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx, nz = z + dz;
      if (nx < minX || nx > maxX || nz < minZ || nz > maxZ || seen.has(`${nx},${nz}`)) continue;
      if (nx === hx && nz === hz) return false;
      seen.add(`${nx},${nz}`);
      if (solid(nx, feetY, nz) && solid(nx, feetY + 1, nz)) continue;
      queue.push([nx, nz]);
    }
  }
  return true;
}

/** Find the nearest wooden doorway lower half belonging to `home`. */
function findHomeDoor(bot: Bot, home: HomeLocation): import("prismarine-block").Block | null {
  if (typeof bot.findBlocks !== "function" || typeof bot.blockAt !== "function" || bot.registry?.blocksArray === undefined) return null;
  const ids = bot.registry.blocksArray.filter(block => block.name.endsWith("_door") && block.name !== "iron_door").map(block => block.id);
  if (ids.length === 0) return null;
  const anchor = new Vec3(home.x, home.y, home.z);
  const doors = bot.findBlocks({ point: anchor, matching: ids, maxDistance: 6, count: 8 })
    .map(pos => bot.blockAt(pos))
    .filter((block): block is NonNullable<typeof block> => block !== null && block.getProperties?.().half === "lower")
    .sort((a, b) => a.position.distanceTo(anchor) - b.position.distanceTo(anchor));
  return doors[0] ?? null;
}

/**
 * Real standing cells at home, excluding containers, walls, caves and
 * liquids, and cells walled off from the home column (outside the house).
 */
export function homeApproachCells(bot: Bot, home: HomeLocation, standingY: number, range: number): Vec3[] {
  if (typeof bot.blockAt !== "function") return [];
  const open = (block: ReturnType<Bot["blockAt"]>): boolean => block !== null && block.boundingBox === "empty" && !/water|lava|fire/.test(block.name);
  const cells: Vec3[] = [];
  const radius = Math.ceil(range);
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) {
    const x = Math.floor(home.x) + dx, z = Math.floor(home.z) + dz;
    if (Math.hypot(x + 0.5 - home.x, z + 0.5 - home.z) > range) continue;
    for (let y = Math.floor(standingY) - 2; y <= Math.floor(standingY) + 2; y++) {
      const feet = new Vec3(x,y,z);
      const floor = bot.blockAt(feet.offset(0,-1,0));
      if (floor?.boundingBox !== "block" || /water|lava|magma|campfire|_leaves$|_log$/.test(floor.name)) continue;
      if (open(bot.blockAt(feet)) && open(bot.blockAt(feet.offset(0,1,0)))
        && !walledOffFromHome(bot, home, { x: x + 0.5, y, z: z + 0.5 })) cells.push(feet);
    }
  }
  return cells;
}

/**
 * Where a transit leg should end in a column: the top of the ground, with
 * leaves and logs ignored (a canopy picked by "nearest the bot's altitude"
 * sent a lakeside leg to y=87 over a lake at 62) and water counted as the
 * surface (the bot can swim there; a lake bed was y=44 under the land).
 * Falls back to the bot-relative scan when the column is not loaded.
 */
/** Fallback altitude for an unloaded transit column: never tunnel deep when either end is higher. */
export function transitFallbackY(currentY: number, targetY: number): number {
  return Math.max(Math.floor(currentY), Math.floor(targetY));
}

export function legSurfaceY(bot: Bot, x: number, z: number, fallback: number): number {
  if (typeof bot.blockAt !== "function") return fallback;
  const bx = Math.floor(x);
  const bz = Math.floor(z);
  let sawLoaded = false;
  for (let y = 319; y >= -63; y--) {
    const block = bot.blockAt(new Vec3(bx, y, bz));
    if (block === null) { if (sawLoaded) break; continue; }
    sawLoaded = true;
    const name = block.name.replace(/^minecraft:/, "");
    if (/water|seagrass|kelp/.test(name)) return y + 1;
    if (block.boundingBox !== "block") continue;
    if (name.endsWith("_leaves") || name.endsWith("_log")) continue;
    return y + 1;
  }
  return surfaceStandingY(bot, x, z, fallback);
}

/**
 * Break a physics wedge: move the bot a few hundredths of a block toward the
 * centre of its cell (well inside the server's movement tolerance) so an edge
 * resting exactly on a block face no longer pins it, and drop its velocity.
 */
export function unwedge(bot: Bot): void {
  const entity = bot.entity;
  if (entity === null || entity === undefined) return;
  const p = entity.position;
  const toward = (v: number): number => {
    const centre = Math.floor(v) + 0.5;
    return Math.abs(centre - v) < 0.01 ? v : v + Math.sign(centre - v) * Math.min(0.08, Math.abs(centre - v));
  };
  const from = { x: p.x, y: p.y, z: p.z };
  p.x = toward(p.x);
  p.z = toward(p.z);
  entity.velocity.x = 0;
  entity.velocity.z = 0;
  logger.warn({ from, to: { x: p.x, y: p.y, z: p.z }, onGround: entity.onGround }, "pathfinder stuck in place; nudging the bot free");
}

/** Airborne place_error bursts within one jump coalesce into a single attempt. */
const AIRBORNE_PLACE_ERROR_DEBOUNCE_MS = 400;

/**
 * Race a pathfinder trip against the wall-clock timeout and the cooperative
 * abort probe. Used by both travel helpers so their interrupt behavior is
 * identical.
 */
export async function raceTrip(
  bot: Bot,
  trip: Promise<TravelWaitResult>,
  options: TravelWaitOptions & { now?: () => number },
): Promise<TravelWaitResult> {
  const now = options.now ?? Date.now;
  const lease = requireWorldActionLease(options.signal);
  const signal = options.signal ?? lease.signal;
  const { promise: nap, resolve: resolveNap } = Promise.withResolvers<TravelWaitResult>();
  const removeAbort = stopOnAbort(bot, signal);
  const poll = setInterval(() => {
    if (options.signal?.aborted || options.shouldAbort?.() === true) resolveNap({ status: "aborted" });
  }, ABORT_POLL_MS);
  const timer = setTimeout(
    () => resolveNap({ status: "timed_out" }),
    options.timeoutMs ?? DEFAULT_TRAVEL_TIMEOUT_MS,
  );

  // Trip trace: a 60 s leg with the bot motionless, where a fresh pathfinder
  // plans the same leg in 81 ms (probe on maia), needs the pathfinder's own
  // view. Log the first few plan results and every reset, per trip.
  let updates = 0;
  const loggedTouches = new Set<string>();
  type Placement = Location & { dx?: number; dy?: number; dz?: number };
  type PathNode = Location & { toBreak?: Location[]; toPlace?: Placement[] };
  let path: PathNode[] = [];
  let plannedPlacements = new Map<PathNode, Placement[]>();
  const onPathUpdate = (result: { status: string; path: PathNode[]; visitedNodes?: number; time?: number }): void => {
    updates += 1;
    // The plugin advances this array in place and shifts a placement off the
    // current node before attempting it. Keep the original placement order.
    path = result.path;
    plannedPlacements = new Map();
    for (const node of path) {
      if (node.toPlace?.length) plannedPlacements.set(node, [...node.toPlace]);
    }
    // A route out of home broke the bed four times on 2026-12-12, each ~300 ms
    // after a fresh plan, though beds are not breakable for the pathfinder.
    // Name every built block a plan would break or place against, once per trip.
    const touched = plannedFixtureTouches(bot, result.path);
    const freshTouches = touched.filter((t) => {
      const key = `${t.action}:${t.at}`;
      if (loggedTouches.has(key)) return false;
      loggedTouches.add(key);
      return true;
    });
    if (freshTouches.length > 0) logger.warn({ touched: freshTouches, pathLength: result.path.length, policy: breakPolicy(bot, freshTouches) }, "trip: plan touches a built block");
    // collectblock turns dontCreateFlow and dontMineUnderFallingBlock off on
    // the shared Movements for good. Before deciding whether to turn them
    // back on, count the plans that rely on it (2026-12-13).
    const hazards = plannedHazardDigs(bot, result.path);
    if (hazards.length > 0) logger.info({ hazards, pathLength: result.path.length }, "trip: plan digs beside liquid or under a falling block");
    if (updates > 4 && result.status === "success") return;
    if (updates > 12) return;
    logger.info({ status: result.status, pathLength: result.path.length, visitedNodes: result.visitedNodes, ms: result.time }, "trip: path update");
  };
  // The pathfinder resetting "stuck" while the bot does not move at all is
  // the physics wedge (box edge exactly on a step face, frozen mid-jump at
  // y+0.42 with zero velocity; the server agreed). Nudge it free.
  let stuckAt: Vec3 | null = null;
  let stuckResets = 0;
  let placementFailure: { cell: Location; at: Vec3; count: number; lastAt: number } | null = null;
  const onPathReset = (reason: string): void => {
    logger.info({ reason }, "trip: path reset");
    const here = bot.entity?.position;
    if (here === undefined) return;
    if (reason === "place_error") {
      const node = path[0];
      const planned = node === undefined ? undefined : plannedPlacements.get(node);
      const placement = planned?.[planned.length - (node?.toPlace?.length ?? 0) - 1];
      const cell = placement === undefined ? (node ?? here.floored()) : {
        x: placement.x + (placement.dx ?? 0),
        y: placement.y + (placement.dy ?? 0),
        z: placement.z + (placement.dz ?? 0),
      };
      const ts = now();
      const airborne = (bot.entity as { onGround?: boolean } | undefined)?.onGround === false;
      const last = placementFailure;
      if (last !== null && last.cell.x === cell.x && last.cell.y === cell.y && last.cell.z === cell.z
        && Math.hypot(here.x - last.at.x, here.z - last.at.z) < 0.3 && Math.abs(here.y - last.at.y) < 1) {
        if (airborne && ts - last.lastAt < AIRBORNE_PLACE_ERROR_DEBOUNCE_MS) return;
        last.count += 1;
        last.lastAt = ts;
        if (last.count === 3) {
          avoidStuckCell(node ?? cell);
          logger.warn({ at: here, placement: placement === undefined ? undefined : cell, step: node }, "pathfinder repeatedly failed to place scaffolding");
          resolveNap({ status: "failed", error: "pathfinder repeatedly failed to place scaffolding", reason: "path.stalled" });
        }
      } else {
        placementFailure = { cell, at: here.clone(), count: 1, lastAt: ts };
      }
      return;
    }
    if (reason !== "stuck") return;
    // A failed jump oscillates vertically by ~0.42 blocks. That is not
    // travel progress; resetting the counter on each jump prevented the
    // avoidance cost from ever being installed for a low-ceiling step.
    if (stuckAt !== null && Math.hypot(here.x - stuckAt.x, here.z - stuckAt.z) < 0.3
      && Math.abs(here.y - stuckAt.y) < 1) stuckResets += 1;
    else { stuckAt = here.clone(); stuckResets = 1; }
    if (stuckResets === 2) unwedge(bot);
    if (stuckResets >= 4) {
      // The nudge did not help: the move itself is impossible here. Route
      // around the step it keeps failing.
      const cell = path[0] ?? { x: here.x, y: here.y, z: here.z };
      avoidStuckCell(cell);
      logger.warn({ at: { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) }, avoiding: { x: Math.floor(cell.x), y: Math.floor(cell.y), z: Math.floor(cell.z) } }, "pathfinder keeps failing the same move; routing around it");
      stuckResets = 0;
      stuckAt = null;
      // Replanning nearby jumps under the same low ceiling can exhaust the
      // whole trip. Settle this attempt so the deterministic escape/climb
      // fallback runs while it still has a movement budget.
      resolveNap({ status: "failed", error: "pathfinder repeatedly stalled at the same horizontal position", reason: "path.stalled" });
    }
  };
  const pathEvents = bot as unknown as Partial<NodeJS.EventEmitter>;
  pathEvents.on?.("path_update", onPathUpdate);
  pathEvents.on?.("path_reset", onPathReset);

  // Stall detector: if the pathfinder stays "active" (has a goal and
  // considers itself moving) for PATHFINDER_STALL_MS without settling,
  // the A* solver is wedged. Force-reset it so the next trip starts
  // with a clean state instead of inheriting the hang.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const stallPoll = setInterval(() => {
    const hasGoal = bot.pathfinder.goal !== null;
    const isMoving = bot.pathfinder.isMoving?.() ?? false;
    if (hasGoal && !isMoving) {
      // Pathfinder has a goal but reports it is not moving — likely wedged.
      if (stallTimer === undefined) {
        stallTimer = setTimeout(() => {
          logger.warn({ pathfinderGoal: bot.pathfinder.goal, pathfinderMoving: isMoving }, "pathfinder has goal but is not moving; force-resetting");
          resetPathfinder(bot);
          resolveNap({ status: "failed", error: "pathfinder stalled without progress", reason: "path.stalled" });
        }, PATHFINDER_STALL_MS);
      }
    } else {
      // Pathfinder is making progress (or has no goal yet); clear the stall
      // timer since progress is being made.
      if (stallTimer !== undefined) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    }
  }, PATHFINDER_STALL_POLL_MS);

  try {
    if (signal.aborted) return { status: "aborted" };
    const winner = await Promise.race([trip, nap]);
    if (winner.status === "timed_out" || winner.status === "aborted" || winner.status === "failed") {
      logger.info({ status: winner.status, error: winner.status === "failed" ? winner.error : undefined, position: bot.entity?.position, ...(winner.status === "aborted" ? {} : standingDiagnostics(bot)) }, "pathfinder trip ended without arrival");
      // resetPathfinder stops the pathfinder and rebuilds its Movements so
      // the next trip starts clean; the explicit stop is contained there.
      resetPathfinder(bot);
      // Stopping the pathfinder is only a cancellation request. Mineflayer's
      // goto promise may settle later. Give it a short grace period, but do
      // not let a broken/stale pathfinder hold the scheduler lease forever.
      await Promise.race([
        trip.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, TRIP_SETTLE_GRACE_MS)),
      ]);
    }
    return winner;
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    clearInterval(stallPoll);
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    pathEvents.off?.("path_update", onPathUpdate);
    pathEvents.off?.("path_reset", onPathReset);
    removeAbort();
  }
}

/**
 * Walk to the home X/Z column and await arrival. Unlike `travelAndWait`,
 * the goal Y is the bot's OWN standing altitude, not the stored home Y:
 * home is anchored by its X/Z (the protected-region centre), while the
 * nominal Y can be buried under terrain or sit on an unreachable ledge.
 * Arrival is judged on horizontal distance; the caller re-snaps the
 * persisted home Y to the real ground once the bot is on the column.
 */
async function travelHomeAndWaitImpl(bot: Bot, home: HomeLocation, options: TravelWaitOptions = {}): Promise<TravelWaitResult> {
  const lease = requireWorldActionLease(options.signal);
  const signal = options.signal ?? lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { status: "not_ready" };
  if (options.dimension) {
    const current = (bot.game.dimension ?? "").replace(/^minecraft:/, "");
    const expected = options.dimension.replace(/^minecraft:/, "");
    if (current !== expected) return { status: "wrong_dimension" };
  }
  if (!bot.registry) return { status: "not_ready" };
  if (signal.aborted) return { status: "aborted" };
  if (isCreativeMode(bot) && bot.creative?.flyTo !== undefined) {
    return creativeFlyToAndWait(bot, home, { timeoutMs: options.timeoutMs, signal });
  }
  getMovements(bot);
  const range = options.range ?? ARRIVE_RANGE;
  const arrivalRange = range + HOME_ARRIVAL_GRACE;

  const p = self.position;
  const initialDistance = Math.hypot(p.x - home.x, p.z - home.z);
  // Home is on the surface: from a cave under the home column the nearest
  // standing level is the cave floor, which must never count as "home".
  // Unloaded right after a spawn, the home column has no sky surface yet and
  // the fallback ends at the stored home Y, which can be inside the ground:
  // 19:43 2026-10-04 the bot dug down to y=88 under the house (surface 98)
  // and then found no crafting table. Re-resolve it on every leg.
  let skyHomeY = skySurfaceY(bot, home.x, home.z);
  let homeSurfaceY = homeStandingY(bot, home, skyHomeY);
  // A low roof establishes an interior floor. Being three blocks below it
  // can mean standing in the cellar, unable to reach the chests or bed.
  const atHomeHeight = (y: number): boolean => Math.abs(y - homeSurfaceY)
    <= (skyHomeY !== null && skyHomeY - homeSurfaceY >= 2 ? 1.25 : 3);
  // Resolved only at leg starts, a column still unloaded when the trip began
  // kept the stored Y and the loose 3-block height for the whole trip: a
  // pocket the pathfinder dug two blocks under the hut floor counted as home.
  const refreshHomeColumn = (): void => {
    if (skyHomeY !== null) return;
    skyHomeY = skySurfaceY(bot, home.x, home.z);
    if (skyHomeY !== null) homeSurfaceY = homeStandingY(bot, home, skyHomeY);
  };
  // The one arrival test for every exit: near the column, at the floor's
  // height, and on the home side of its walls.
  const atHome = (at: Vec3 | undefined, slack = 0): boolean => at !== undefined
    && Math.hypot(at.x - home.x, at.z - home.z) <= arrivalRange + slack
    && atHomeHeight(at.y) && !walledOffFromHome(bot, home, at);
  if (atHome(p)) {
    logger.info({
      position: p,
      configuredHome: home,
      currentDimension: bot.game.dimension ?? "",
      horizontalDistance: Number(initialDistance.toFixed(3)),
      homeSurfaceY,
      arrivalRange,
    }, "home arrival recognized by horizontal anchor");
    return { status: "already_there" };
  }

  // A long GoalNear can make mineflayer-pathfinder spend the entire timeout
  // planning through unloaded or difficult terrain. Break it into bounded
  // horizontal legs. For transit legs, prefer the local surface altitude so a
  // bot that is deep underground does not attempt a 200-block cave crossing;
  // Use the current column's surface altitude for every transit leg. A stale
  // persisted home Y can be below the terrain (or in the void), and asking
  // pathfinder to finish at that altitude makes recovery routes unsafe.
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRAVEL_TIMEOUT_MS);
  let distance = initialDistance;
  let legNumber = 0;
  let noProgressLegs = 0;
  let perchRescues = 0;
  let stallRetries = 0;
  let doorsOpened = 0;
  let doorApproaches = 0;
  let goalChanges = 0;
  while (!atHome(bot.entity?.position)) {
    if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
    const current = bot.entity;
    if (!current) return { status: "not_ready" };
    const legStart = current.position.clone();
    legNumber += 1;
    const verticalOnly = distance <= arrivalRange;
    const leg = verticalOnly ? 0 : Math.min(HOME_LEG_LENGTH, distance);
    const fraction = verticalOnly ? 1 : leg / distance;
    const finalLeg = verticalOnly || distance <= HOME_LEG_LENGTH + arrivalRange;
    const goalX = current.position.x + (home.x - current.position.x) * fraction;
    const goalZ = current.position.z + (home.z - current.position.z) * fraction;
    // The leg ends at the goal column's surface, not the bot's own altitude:
    // 48 blocks away the ground can be 20+ blocks higher or lower. When the
    // transit column is unloaded, aim at the higher end so a deep bot climbs
    // instead of tunnelling through solid deepslate.
    const transitY = legSurfaceY(bot, goalX, goalZ, transitFallbackY(current.position.y, homeSurfaceY));
    if (skyHomeY === null) {
      skyHomeY = skySurfaceY(bot, home.x, home.z);
      if (skyHomeY !== null) homeSurfaceY = homeStandingY(bot, home, skyHomeY);
    }
    const goal: Location = {
      x: goalX,
      // Until the home column loads, a final leg ends on the ground there.
      y: finalLeg && skyHomeY !== null ? homeSurfaceY : transitY,
      z: goalZ,
    };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "timed_out" };
    const legTimeout = Math.min(remaining, HOME_LEG_TIMEOUT_MS);
    logger.info({
      leg: legNumber,
      start: current.position,
      goal,
      configuredHome: home,
      currentDimension: bot.game.dimension ?? "",
      horizontalDistance: Number(distance.toFixed(3)),
      arrivalRange,
      timeoutMs: legTimeout,
    }, "home route leg");
    // A 3D GoalNear radius wider than the height tolerance is already met
    // from a pocket two blocks under the home cell: the pathfinder answers
    // "arrived" without moving, the height check fails, and the no-progress
    // exit repeats forever (2026-11-08: starving at y=48 under a y=50 home).
    // From the wrong height the final leg must demand the cell itself, and
    // from the wrong side of a wall a cell on the home side of it.
    const interiorCells = finalLeg && skyHomeY !== null
      && (skyHomeY - homeSurfaceY >= 2 || (verticalOnly && walledOffFromHome(bot, home, current.position)))
      ? homeApproachCells(bot, home, homeSurfaceY, arrivalRange).filter(cell => atHomeHeight(cell.y)) : [];
    const routeGoal = interiorCells.length > 0
      ? new goals.GoalCompositeAny(interiorCells.map(cell => new goals.GoalNear(cell.x, cell.y, cell.z, 0)))
      : new goals.GoalNear(goal.x, goal.y, goal.z, finalLeg && !atHomeHeight(current.position.y) ? Math.min(range, 1) : Math.min(range, 3));
    const trip = bot.pathfinder
      .goto(routeGoal)
      .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
    let result = await raceTrip(bot, trip, { ...options, timeoutMs: legTimeout, signal });
    refreshHomeColumn();
    // A partial route settles as arrived at the closest cell it can reach.
    // Beside home on the wrong side of its wall that is a failed approach,
    // not progress: it looped through no-progress legs and perch rescues and
    // failed path.no_progress instead of trying the entrance.
    const settledAt = bot.entity?.position;
    if (result.status === "arrived" && settledAt !== undefined && !atHome(settledAt) && atHomeHeight(settledAt.y)
      && (Math.hypot(settledAt.x - home.x, settledAt.z - home.z) <= arrivalRange
        || (Math.hypot(settledAt.x - home.x, settledAt.z - home.z) <= 6 && walledOffFromHome(bot, home, settledAt)))) {
      result = { status: "failed", error: "route ended beside home on the outside of its wall", reason: "path.entrance_blocked" };
    }
    if (result.status === "timed_out" && Date.now() < deadline && (!finalLeg || movedSince(bot, legStart, 2)) && !trappedBelow(bot, home, legStart)) {
      // Slow is not stuck: digging a staircase with a wooden pickaxe easily
      // outlasts one leg budget. Keep going while the bot is still moving.
      logger.warn({ leg: legNumber, distance: Number(distance.toFixed(1)) }, "home route leg timed out; retrying from current position");
      distance = Math.hypot((bot.entity?.position.x ?? current.position.x) - home.x, (bot.entity?.position.z ?? current.position.z) - home.z);
      continue;
    }
    if (result.status !== "arrived" && result.status !== "already_there") {
      if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
      // A survival reflex (the breath watch swimming to air) took the
      // pathfinder's goal mid-leg. That is an interruption, not a blocked
      // route: 2026-12-20 12:53 a trip home through a flooded cave at y=30
      // reported "Stuck: could not return home" the moment the watch took over.
      if (result.status === "failed" && /GoalChanged/.test(result.error) && goalChanges < MAX_GOAL_CHANGES) {
        goalChanges += 1;
        await waitForMovementHold({ signal, shouldAbort: options.shouldAbort });
        distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
        continue;
      }
      if (doorsOpened < 2 && await openReachableDoor(bot, signal)) {
        doorsOpened += 1;
        continue;
      }
      const here = bot.entity?.position;
      // Only at house level is a failed approach an entrance problem. Deep in
      // a cave under the home column (18:24 2026-10-18, y=25 under a y=103
      // home) the staircase climb below is the way out; returning here
      // failed every task's trip home and left the bot looping underground.
      // High above it is a perch: 19:55 2026-11-03 the bot respawned on an
      // oak canopy 14 blocks over a y=59 home, and this branch answered every
      // NoPath for 14 hours before the perch rescue below could run.
      if (here !== undefined && Math.hypot(here.x - home.x, here.z - home.z) <= 12
        && Math.min(homeSurfaceY, home.y) - here.y < HOME_ENTRANCE_DEPTH
        && here.y - Math.max(homeSurfaceY, home.y) < HOME_ENTRANCE_HEIGHT) {
        if (doorApproaches < 1 && walledOffFromHome(bot, home, here)) {
          const door = findHomeDoor(bot, home);
          if (door !== null && here.distanceTo(door.position.offset(0.5, 0, 0.5)) > 2) {
            doorApproaches += 1;
            logger.info({ door: door.position, from: here }, "home route walled off; walking to home doorway first");
            const trip = bot.pathfinder.goto(new goals.GoalNear(door.position.x, door.position.y, door.position.z, 1))
              .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
            await raceTrip(bot, trip, { ...options, timeoutMs: Math.max(1, Math.min(15_000, deadline - Date.now())), signal });
            if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
            if (doorsOpened < 2 && await openReachableDoor(bot, signal)) doorsOpened += 1;
            if (movedSince(bot, here, 1.5)) {
              distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
              continue;
            }
          }
        }
        const cells = homeApproachCells(bot, home, homeSurfaceY, arrivalRange).filter(cell => atHomeHeight(cell.y));
        if (cells.length > 0) {
          logger.info({ cells: cells.length, position: here }, "home route trying supported arrival cells without digging");
          const approach = await withoutPathfinderScaffolding(bot, () => withPathfinderDigging(bot, false, async () => {
            const trip = bot.pathfinder.goto(new goals.GoalCompositeAny(cells.map(cell => new goals.GoalNear(cell.x, cell.y, cell.z, 0))))
              .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
            return raceTrip(bot, trip, { ...options, timeoutMs: Math.max(1, Math.min(10_000, deadline - Date.now())), signal });
          }));
          if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
          if (approach.status === "arrived" && atHome(bot.entity?.position)) return approach;
        }
        // A blind walker here tunnels under the house or tries to dig its
        // walls. Preserve the structure and report the actual access blocker.
        return { status: "failed", error: "no supported route into home; entrance needs repair", reason: "path.entrance_blocked" };
      }
      // NoPath is common when the bot is standing on a tree canopy or other
      // perch: the pathfinder rejects the drop before it can make any
      // progress, so the later no-progress rescue would never run. Take the
      // same bounded, health-gated rescue here before the cautious walker
      // refuses the edge and leaves the bot stranded.
      if (isNoPath(result) && perchRescues < MAX_PERCH_RESCUES && await rescueStranded(bot, home, signal)) {
        perchRescues += 1;
        noProgressLegs = 0;
        distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
        continue;
      }
      // raceTrip installed an avoidance cost for the stalled move; replan with
      // the pathfinder before falling back to blind walkToward.
      if (result.status === "failed" && result.reason === "path.stalled" && stallRetries < MAX_STALL_RETRIES && Date.now() < deadline) {
        stallRetries += 1;
        distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
        logger.info({ leg: legNumber, attempt: stallRetries, position: bot.entity?.position, goal }, "home route leg stalled; replanning around avoided cell");
        continue;
      }
      // Pathfinder failed this leg. Try a dumb-walk toward home before
      // giving up — if the pathfinder is fundamentally broken (e.g.
      // unpathable terrain pocket), this is the only way out.
      // Give walkToward at least a full leg's budget so the bot can mine
      // its way home even when the leg consumed most of the deadline.
      logger.warn({ leg: legNumber, status: result.status, error: result.status === "failed" ? result.error : undefined, position: bot.entity?.position, goal }, "home route leg failed; attempting walkToward fallback");
      // A no-dig NoPath is answered by the caller's natural-digging retry;
      // blind walking cannot beat an exhaustive A* search.
      if (options.allowDig === false && isNoPath(result)) return result;
      if (signal.aborted || /GoalChanged/.test(result.status === "failed" ? result.error : "")) return result;
      const fallback = await walkToward(bot, { x: home.x, y: homeSurfaceY, z: home.z }, {
        range: arrivalRange + 2,
        timeoutMs: Math.max(TRAVEL_LEG_TIMEOUT_MS, remaining),
        signal,
        allowDig: options.allowDig,
      });
      // Its range is wider than home's and blind to walls: near is not home,
      // so take another leg from here (inside the entrance window now).
      if (fallback.arrived) {
        if (atHome(bot.entity?.position)) return { status: "arrived" };
        distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
        continue;
      }
      return result;
    }
    const after = bot.entity;
    if (!after) return { status: "not_ready" };
    const previousDistance = distance;
    const previousY = current.position.y;
    distance = Math.hypot(after.position.x - home.x, after.position.z - home.z);
    const verticalDistance = Math.abs(after.position.y - homeSurfaceY);
    if (atHome(after.position)) return { status: "arrived" };
    // GoalNear may resolve successfully at its own geometric boundary while
    // floating-point position leaves us a hair outside that same boundary.
    // Never turn that into a hot loop of immediately-successful route legs.
    const horizontalDelta = previousDistance - distance;
    const verticalDelta = Math.abs(previousY - after.position.y);
    if (horizontalDelta < 0.01 && verticalDelta < 0.05) noProgressLegs += 1;
    else noProgressLegs = 0;
    logger.info({ leg: legNumber, horizontalDelta: Number(horizontalDelta.toFixed(3)), verticalDelta: Number(verticalDelta.toFixed(3)), noProgressLegs }, "home route progress");
    if (noProgressLegs >= 2 && perchRescues < MAX_PERCH_RESCUES && await rescueStranded(bot, home, signal)) {
      perchRescues += 1;
      noProgressLegs = 0;
      distance = Math.hypot((bot.entity?.position.x ?? home.x) - home.x, (bot.entity?.position.z ?? home.z) - home.z);
      continue;
    }
    if (noProgressLegs >= 2) {
      logger.warn({
        leg: legNumber,
        position: after.position,
        configuredHome: home,
        currentDimension: bot.game.dimension ?? "",
        horizontalDistance: Number(distance.toFixed(3)),
        verticalDistance: Number(verticalDistance.toFixed(3)),
        arrivalRange,
      }, "home route made no progress");
      if (atHome(after.position, 0.01)) return { status: "arrived" };
      // The pathfinder can settle "arrived" on an empty path, so the
      // failed-leg branch (and its blind-walk fallback) never runs. From a
      // flooded pocket deep underground that was 12 hours of no progress
      // (2026-12-24). Try the staircase walk before giving up.
      const fallback = await walkToward(bot, { x: home.x, y: homeSurfaceY, z: home.z }, {
        range: arrivalRange + 2,
        timeoutMs: Math.max(1, Math.min(TRAVEL_LEG_TIMEOUT_MS, deadline - Date.now())),
        signal,
        allowDig: options.allowDig,
      });
      if (fallback.arrived && atHome(bot.entity?.position)) return { status: "arrived" };
      return { status: "failed", error: `home route made no progress at horizontal distance ${distance.toFixed(2)}`, reason: noProgressReason(bot) };
    }
  }
  return { status: "arrived" };
}

/**
 * Deep below the goal and no higher than when the leg began: the bot is
 * wandering a cave, not climbing out. Skip the leg retries and go to the
 * walkToward fallback, which digs a staircase up.
 */
function trappedBelow(bot: Bot, goal: { y: number }, legStart: Vec3): boolean {
  const y = bot.entity?.position.y;
  return y !== undefined && goal.y - y >= 6 && y - legStart.y < 1;
}

function movedSince(bot: Bot, start: Vec3, minimum: number): boolean {
  const now = bot.entity?.position;
  return now !== undefined && now.distanceTo(start) >= minimum;
}

function isNoPath(result: TravelWaitResult): boolean {
  return result.status === "failed" && /NoPath|no progress/i.test(result.error);
}

function entranceBlocked(result: TravelWaitResult): boolean {
  return result.status === "failed" && result.reason === "path.entrance_blocked";
}

/** No step out of the bot's cell, but one side opens once its own fill is dug. */
function boxedInByOwnFill(bot: Bot, position: Vec3): boolean {
  const feet = position.floored();
  const sides = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).map(([dx, dz]) =>
    [0, 1].map(dy => bot.blockAt(feet.offset(dx, dy, dz))).filter(block => block?.boundingBox === "block"));
  return sides.every(solid => solid.length > 0) && sides.some(solid => solid.every(block => isOwnFillBlock(block!.name)));
}

/**
 * No step out of the bot's cell (each side walled at feet or head height, or
 * open over a drop deeper than the pathfinder takes), and one walled side is
 * all blocks the bot placed itself.
 */
export function boxedInByOwnBlocks(bot: Bot, position: Vec3): boolean {
  if (ownBlockOracle === null) return false;
  const feet = position.floored();
  const sides = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).map(([dx, dz]) =>
    [0, 1].map(dy => feet.offset(dx, dy, dz)).filter(cell => bot.blockAt(cell)?.boundingBox === "block"));
  const overDrop = ([dx, dz]: readonly [number, number]): boolean => {
    for (let dy = 1; dy <= 4; dy++) if (bot.blockAt(feet.offset(dx, -dy, dz))?.boundingBox === "block") return false;
    return true;
  };
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  if (!sides.every((solid, i) => solid.length > 0 || overDrop(dirs[i]!))) return false;
  const own = new Set(ownEscapeCells(bot, feet).map(c => `${c.x},${c.y},${c.z}`));
  return sides.some(solid => solid.length > 0 && solid.every(cell => own.has(`${cell.x},${cell.y},${cell.z}`) || isOwnFillBlock(bot.blockAt(cell)?.name ?? "")));
}

/**
 * True while a survival reflex owns the controls: the breath watch steering
 * a drowning bot to air. New routes wait for it. On 2026-12-15 (death 678)
 * the bot fell into a flooded pocket at 535,36,344 with air three blocks
 * away; for ten seconds the branch mine's retrace, the trip home, its
 * walkToward fallback and a food run each started a route, the watch
 * dropped each one, none of them let it swim, and the bot drowned.
 */
let movementHold: (() => boolean) | null = null;
/** Longest a route waits on the hold: the air bar is gone well before this. */
const MOVEMENT_HOLD_MAX_MS = 20_000;
const MOVEMENT_HOLD_POLL_MS = 100;

export function setMovementHold(hold: (() => boolean) | null): void {
  movementHold = hold;
}

/** Wait, bounded and abortable, while a survival reflex owns the controls. */
export async function waitForMovementHold(options: { signal?: AbortSignal; shouldAbort?: () => boolean } = {}, now: () => number = Date.now): Promise<void> {
  if (movementHold?.() !== true) return;
  logger.info("route held: the breath watch is swimming to air");
  const until = now() + MOVEMENT_HOLD_MAX_MS;
  while (movementHold?.() === true && now() < until) {
    if (options.signal?.aborted === true || options.shouldAbort?.() === true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, MOVEMENT_HOLD_POLL_MS));
  }
}

/** Known way up from where the bot stands (a dug mineshaft), or null. */
export type EscapeRouteProvider = (position: { x: number; y: number; z: number }, dimension: string) => Array<{ x: number; y: number; z: number }> | null;
let escapeRouteProvider: EscapeRouteProvider | null = null;

export function setEscapeRouteProvider(provider: EscapeRouteProvider | null): void {
  escapeRouteProvider = provider;
}

/** Destinations this far above the bot count as "climbing out". */
const ESCAPE_MIN_RISE = 6;

/**
 * Deep in a mineshaft with a destination far above, walk up the shaft's own
 * steps to its entrance first. A pathfinder search from the bottom of a long
 * staircase to the surface does not finish, and the straight-line fallback
 * then tunnels sideways at depth instead of climbing.
 */
/**
 * Standing on a chest (or slab, bed, ...) puts the bot's feet inside that
 * block's cell, and the pathfinder cannot plan from there: every trip from
 * the top of the home chest timed out without the bot moving (the "frozen at
 * home/spawn" stalls). Walk off onto an open neighbouring cell first.
 */
export async function stepOffPartialBlock(bot: Bot, options: TravelWaitOptions = {}): Promise<void> {
  const entity = bot.entity;
  if (entity === null || entity === undefined || typeof bot.blockAt !== "function") return;
  const feet = entity.position.floored();
  const under = bot.blockAt(feet);
  if (under === null || under.boundingBox === "empty") return;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const cell = feet.offset(dx, 0, dz);
    const open = (block: ReturnType<Bot["blockAt"]>): boolean => block !== null && block.boundingBox === "empty" && !/water|lava/.test(block.name);
    if (!open(bot.blockAt(cell)) || !open(bot.blockAt(cell.offset(0, 1, 0)))) continue;
    // A floor up to two below will do: on the bed under the base's roof gap,
    // the one open side had a hole under it, no way off was found, and the
    // roof repair failed from the bed again and again (2026-12-16 01:56).
    const floored = (dy: number): boolean => bot.blockAt(cell.offset(0, -dy, 0))?.boundingBox === "block";
    if (!floored(1) && !(open(bot.blockAt(cell.offset(0, -1, 0))) && floored(2))) continue;
    logger.info({ on: under.name, at: { x: feet.x, y: feet.y, z: feet.z }, toward: { x: cell.x, z: cell.z } }, "stepping off a partial block before travelling");
    await bot.lookAt(new Vec3(cell.x + 0.5, entity.position.y + 1.6, cell.z + 0.5), true);
    bot.setControlState("forward", true);
    try {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        if (options.signal?.aborted === true) return;
        if (bot.blockAt(bot.entity.position.floored())?.boundingBox === "empty") return;
      }
    } finally {
      bot.setControlState("forward", false);
    }
    return;
  }
  if (/(?:^|_)bed$/.test(under.name)) await digOffBed(bot, feet, options);
}

/** Rough fill the bot may dig to step off a bed it is walled onto. */
const BED_EXIT_FILL = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|gravel|andesite|diorite|granite|stone|tuff|netherrack)$/;

/**
 * Standing on a bed walled in by fill, with nowhere to step: dig the side
 * that needs the fewest blocks and has a floor, then walk off. Clearing the
 * block over the home bed let the bot sleep, but it woke in a 1x1 pit of
 * its own cobblestone and every trip failed (2026-12-09 12:10, 180 an hour).
 */
async function digOffBed(bot: Bot, feet: Vec3, options: TravelWaitOptions): Promise<void> {
  const passable = (block: ReturnType<Bot["blockAt"]>): boolean => block !== null && block.boundingBox === "empty" && !/water|lava/.test(block.name);
  let best: { cell: Vec3; dig: NonNullable<ReturnType<Bot["blockAt"]>>[] } | null = null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const cell = feet.offset(dx, 0, dz);
    if (bot.blockAt(cell.offset(0, -1, 0))?.boundingBox !== "block") continue;
    const dig: NonNullable<ReturnType<Bot["blockAt"]>>[] = [];
    let ok = true;
    for (const at of [cell, cell.offset(0, 1, 0)]) {
      const block = bot.blockAt(at);
      if (passable(block)) continue;
      if (block === null || !BED_EXIT_FILL.test(block.name)) { ok = false; break; }
      dig.push(block);
    }
    if (ok && dig.length > 0 && (best === null || dig.length < best.dig.length)) best = { cell, dig };
  }
  if (best === null) return;
  logger.warn({ at: { x: feet.x, y: feet.y, z: feet.z }, toward: { x: best.cell.x, z: best.cell.z }, dig: best.dig.map((block) => block.name) }, "walled in on a bed; digging off it through fill");
  try {
    for (const block of best.dig) await digBedExit(bot, block, options.signal);
  } catch (err) {
    if (options.signal?.aborted === true) throw err;
    logger.warn({ err: String(err) }, "could not dig off the bed");
    return;
  }
  const entity = bot.entity;
  await bot.lookAt(new Vec3(best.cell.x + 0.5, entity.position.y + 1.6, best.cell.z + 0.5), true);
  bot.setControlState("forward", true);
  try {
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      if (options.signal?.aborted === true) return;
      if (bot.blockAt(bot.entity.position.floored())?.boundingBox === "empty") return;
    }
  } finally {
    bot.setControlState("forward", false);
  }
}

async function climbOutFirst(bot: Bot, destination: { y: number }, options: TravelWaitOptions): Promise<void> {
  await stepOffPartialBlock(bot, options);
  const self = bot.entity?.position;
  if (escapeRouteProvider === null || self === undefined || destination.y - self.y < ESCAPE_MIN_RISE) return;
  const route = escapeRouteProvider({ x: self.x, y: self.y, z: self.z }, String(bot.game?.dimension ?? ""));
  if (route === null || route.length === 0) return;
  logger.info({ from: { x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) }, hops: route.length }, "climbing out through the mineshaft first");
  for (const point of route) {
    if (options.signal?.aborted === true || options.shouldAbort?.() === true) return;
    const hop = await withPathfinderDigging(bot, false, () => travelAndWaitImpl(bot, point, { ...options, range: 1.5, timeoutMs: 45_000 }));
    if (hop.status !== "arrived" && hop.status !== "already_there") return;
  }
}

/**
 * A preemption (e.g. the self-defense reflex pausing the task) can end a trip
 * with `failed: GoalChanged` or `aborted` between two `shouldAbort` polls, so
 * the skill never learns it was interrupted and reports an unreachable
 * destination instead. Poll once more when a trip ends short.
 */
function interruptedTrip(result: TravelWaitResult, options: TravelWaitOptions): TravelWaitResult {
  if (result.status === "arrived" || result.status === "already_there") return result;
  return options.signal?.aborted === true || options.shouldAbort?.() === true ? { status: "aborted" } : result;
}

export function travelHomeAndWait(bot: Bot, home: HomeLocation, options: TravelWaitOptions = {}): Promise<TravelWaitResult> {
  return traceTrip("travel_home", bot, home, () => travelHomeAndWaitTraced(bot, home, options));
}

async function travelHomeAndWaitTraced(bot: Bot, home: HomeLocation, options: TravelWaitOptions): Promise<TravelWaitResult> {
  await waitForMovementHold(options);
  await climbOutFirst(bot, { y: home.y }, options);
  const allowDig = options.allowDig ?? true;
  const result = interruptedTrip(await withPathfinderDigging(bot, allowDig, () => travelHomeAndWaitImpl(bot, home, options)), options);
  if (result.status === "failed" || result.status === "timed_out") {
    if (homingRecovery !== null && !isCreativeMode(bot) && !bot.inventory?.items().some(item => item.name.endsWith("_pickaxe"))
      && !options.signal?.aborted && options.shouldAbort?.() !== true
      && Date.now() - (lastHomingRecovery.get(bot) ?? 0) >= 5 * 60_000) {
      lastHomingRecovery.set(bot, Date.now());
      const lease = requireWorldActionLease(options.signal);
      logger.info({ home, result }, "home route blocked; rebuilding supplies locally before another return");
      try { await homingRecovery(bot, options.signal ?? lease.signal); }
      catch (error) {
        if ((options.signal ?? lease.signal).aborted) return { status: "aborted" };
        logger.warn({ error: String(error) }, "local homing recovery could not rebuild supplies");
      }
    }
  }
  let settled = result;
  if (!allowDig && isNoPath(result)) {
    // A no-dig route can be physically impossible (the bot is in a pit or a
    // sealed cave). Digging only natural terrain is always safe, and staying
    // trapped forever is not.
    logger.warn({ home }, "no walkable route home; retrying with natural-terrain digging");
    settled = interruptedTrip(await withPathfinderDigging(bot, true, () => travelHomeAndWaitImpl(bot, home, { ...options, allowDig: true })), options);
  }
  return interruptedTrip(await digOutThroughOwnFill(bot, settled, options, () => travelHomeAndWaitImpl(bot, home, { ...options, allowDig: true })), options);
}

/**
 * Walk to `location` and await arrival. Unlike `travelTo` (fire-and-forget),
 * this resolves when the pathfinder goal completes, times out, or fails —
 * the blocking primitive for skills that must be *somewhere* before acting.
 *
 * Long trips are decomposed into bounded horizontal legs, like
 * `travelHomeAndWait`, so a single unreachable waypoint cannot consume the
 * entire timeout and the pathfinder gets a fresh start on each leg.
 */
async function travelAndWaitImpl(bot: Bot, location: Location, options: TravelWaitOptions = {}): Promise<TravelWaitResult> {
  const lease = requireWorldActionLease(options.signal);
  const signal = options.signal ?? lease.signal;
  const self: Entity | null = bot.entity;
  if (!self) return { status: "not_ready" };
  if (options.dimension) {
    const current = (bot.game.dimension ?? "").replace(/^minecraft:/, "");
    const expected = options.dimension.replace(/^minecraft:/, "");
    if (current !== expected) return { status: "wrong_dimension" };
  }
  if (!bot.registry) return { status: "not_ready" };
  if (signal.aborted) return { status: "aborted" };
  if (options.arrivalCheck?.() === null) return { status: "already_there" };
  if (isCreativeMode(bot) && bot.creative?.flyTo !== undefined) {
    return creativeFlyToAndWait(bot, location, { timeoutMs: options.timeoutMs, signal });
  }
  getMovements(bot);
  const range = options.range ?? ARRIVE_RANGE;

  const p = self.position;
  const initialDistance = Math.hypot(p.x - location.x, p.y - location.y, p.z - location.z);
  if (options.arrivalCheck ? options.arrivalCheck() === null : initialDistance <= range) {
    return { status: "already_there" };
  }

  // Short trips fit in one leg and skip the decomposition overhead.
  if (initialDistance <= TRAVEL_LEG_LENGTH) {
    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRAVEL_TIMEOUT_MS);
    let stallRetries = 0;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "timed_out" };
      const trip = bot.pathfinder
        .goto(new goals.GoalNear(location.x, location.y, location.z, range))
        .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
      const result = await raceTrip(bot, trip, { ...options, timeoutMs: remaining, signal });
      if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
      if (options.dimension && String(bot.game.dimension).replace(/^minecraft:/, "") !== options.dimension.replace(/^minecraft:/, "")) return { status: "wrong_dimension" };
      if (result.status === "arrived" && options.arrivalCheck) {
        await settleArrivalStance(bot, options);
        if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
        const blocker = options.arrivalCheck();
        return blocker === null ? result : { status: "failed", error: `arrival precondition: ${blocker}`, reason: "path.arrival_precondition" };
      }
      // Trust the position, not the promise: sealed under the house floor,
      // goto settled as "arrived" 40 blocks short and the windmill slice
      // retried its first block thousands of times.
      if (result.status === "arrived") {
        const now = bot.entity?.position;
        const left = now === undefined ? Infinity : Math.hypot(now.x - location.x, now.y - location.y, now.z - location.z);
        if (left > range + 1) return { status: "failed", error: `pathfinder reported arrival ${left.toFixed(1)} blocks from the goal`, reason: "path.false_arrival" };
      }
      if (result.status === "failed" && result.reason === "path.stalled" && stallRetries < MAX_STALL_RETRIES && Date.now() < deadline) {
        stallRetries += 1;
        logger.info({ attempt: stallRetries, position: bot.entity?.position, location }, "travel route stalled; replanning around avoided cell");
        continue;
      }
      if (attempt >= 2 || !isNoPath(result) || !await openReachableDoor(bot, signal)) return result;
    }
  }

  // Long trips: decompose into bounded horizontal legs so a single bad A*
  // expansion cannot consume the entire budget and the pathfinder starts
  // fresh on each leg. The final leg targets the exact destination Y;
  // transit legs use surface standing altitudes.
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TRAVEL_TIMEOUT_MS);
  let distance = initialDistance;
  let legNumber = 0;
  let noProgressLegs = 0;
  let perchRescues = 0;
  let stallRetries = 0;
  let doorsOpened = 0;
  while (distance > range) {
    if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
    const current = bot.entity;
    if (!current) return { status: "not_ready" };
    const legStart = current.position.clone();
    legNumber += 1;
    // Transit legs measure horizontal travel. Using 3D distance kept a bot
    // above underground ore targeting the same surface cell forever: the
    // vertical gap alone was larger than a leg, so the destination Y was
    // never selected.
    const horizontalDistance = Math.hypot(location.x - current.position.x, location.z - current.position.z);
    const finalLeg = horizontalDistance <= TRAVEL_LEG_LENGTH + range;
    const fraction = finalLeg ? 1 : TRAVEL_LEG_LENGTH / horizontalDistance;
    const goalX = current.position.x + (location.x - current.position.x) * fraction;
    const goalZ = current.position.z + (location.z - current.position.z) * fraction;
    // The goal column's own surface: at the bot's altitude a leg across a
    // valley ended in mid-air, the pathfinder bridged out on dirt, and the
    // walk fallback stepped off the bridge (25-block fall, death 3).
    const transitY = legSurfaceY(bot, goalX, goalZ, transitFallbackY(current.position.y, location.y));
    const goal: Location = {
      x: goalX,
      y: finalLeg ? location.y : transitY,
      z: goalZ,
    };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: "timed_out" };
    const legTimeout = Math.min(remaining, TRAVEL_LEG_TIMEOUT_MS);
    logger.info({
      leg: legNumber,
      start: current.position,
      goal,
      destination: location,
      currentDimension: bot.game.dimension ?? "",
      distance: Number(distance.toFixed(3)),
      range,
      timeoutMs: legTimeout,
    }, "travel route leg");
    const trip = bot.pathfinder
      .goto(new goals.GoalNear(goal.x, goal.y, goal.z, Math.min(range, 3)))
      .then(() => ({ status: "arrived" } as const), (err: unknown) => pathfinderFailure(err));
    const result = await raceTrip(bot, trip, { ...options, timeoutMs: legTimeout, signal });
    if (result.status === "timed_out" && Date.now() < deadline && (!finalLeg || movedSince(bot, legStart, 2)) && !trappedBelow(bot, location, legStart)) {
      logger.warn({ leg: legNumber, distance: Number(distance.toFixed(1)) }, "travel route leg timed out; retrying from current position");
      const now = bot.entity?.position ?? current.position;
      distance = Math.hypot(now.x - location.x, now.y - location.y, now.z - location.z);
      continue;
    }
    if (result.status !== "arrived" && result.status !== "already_there") {
      if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
      if (isNoPath(result) && doorsOpened < 2 && await openReachableDoor(bot, signal)) {
        doorsOpened += 1;
        continue;
      }
      // A rejected route never reaches the later no-progress rescue. Move
      // off the fixture/perch first, then let A* plan from the new cell.
      if (isNoPath(result) && perchRescues < MAX_PERCH_RESCUES && await rescueStranded(bot, location, signal)) {
        perchRescues += 1;
        noProgressLegs = 0;
        const now = bot.entity?.position ?? current.position;
        distance = Math.hypot(now.x - location.x, now.y - location.y, now.z - location.z);
        continue;
      }
      // raceTrip installed an avoidance cost for the stalled move; replan with
      // the pathfinder before falling back to blind walkToward.
      if (result.status === "failed" && result.reason === "path.stalled" && stallRetries < MAX_STALL_RETRIES && Date.now() < deadline) {
        stallRetries += 1;
        const now = bot.entity?.position ?? current.position;
        distance = Math.hypot(now.x - location.x, now.y - location.y, now.z - location.z);
        logger.info({ leg: legNumber, attempt: stallRetries, position: bot.entity?.position, goal }, "travel route leg stalled; replanning around avoided cell");
        continue;
      }
      // Pathfinder failed. Fall back to dumb-walk toward the destination.
      // Give walkToward a proper budget even if the leg consumed most of the deadline.
      logger.warn({ leg: legNumber, status: result.status, error: result.status === "failed" ? result.error : undefined, position: bot.entity?.position, goal }, "travel route leg failed; attempting walkToward fallback");
      // A no-dig NoPath is answered by the caller's natural-digging retry;
      // blind walking cannot beat an exhaustive A* search.
      if (options.allowDig === false && isNoPath(result)) return result;
      if (signal.aborted || /GoalChanged/.test(result.status === "failed" ? result.error : "")) return result;
      const fallback = await walkToward(bot, location, {
        range: range + 2,
        timeoutMs: Math.max(TRAVEL_LEG_TIMEOUT_MS, remaining),
        signal,
        allowDig: options.allowDig,
      });
      if (fallback.arrived) {
        const blocker = options.arrivalCheck?.();
        return blocker == null ? { status: "arrived" } : { status: "failed", error: `arrival precondition: ${blocker}`, reason: "path.arrival_precondition" };
      }
      return result;
    }
    if (options.dimension && String(bot.game.dimension).replace(/^minecraft:/, "") !== options.dimension.replace(/^minecraft:/, "")) return { status: "wrong_dimension" };
    await settleArrivalStance(bot, options);
    if (signal.aborted || options.shouldAbort?.() === true) return { status: "aborted" };
    const after = bot.entity;
    if (!after) return { status: "not_ready" };
    const previousDistance = distance;
    distance = Math.hypot(after.position.x - location.x, after.position.y - location.y, after.position.z - location.z);
    if (options.arrivalCheck ? options.arrivalCheck() === null : withinGoalRange(after.position, location, range)) return { status: "arrived" };
    if (finalLeg && options.arrivalCheck) return { status: "failed", error: `arrival precondition: ${options.arrivalCheck()}`, reason: "path.arrival_precondition" };
    const horizontalDelta = previousDistance - distance;
    if (horizontalDelta < 0.01) noProgressLegs += 1;
    else noProgressLegs = 0;
    logger.info({ leg: legNumber, horizontalDelta: Number(horizontalDelta.toFixed(3)), noProgressLegs }, "travel route progress");
    if (noProgressLegs >= 2 && perchRescues < MAX_PERCH_RESCUES && await rescueStranded(bot, location, signal)) {
      perchRescues += 1;
      noProgressLegs = 0;
      continue;
    }
    if (noProgressLegs >= 2) {
      logger.warn({
        leg: legNumber,
        position: after.position,
        destination: location,
        currentDimension: bot.game.dimension ?? "",
        distance: Number(distance.toFixed(3)),
        range,
      }, "travel route made no progress");
      if (options.arrivalCheck ? options.arrivalCheck() === null : distance <= range + 0.01 || withinGoalRange(after.position, location, range)) {
        return { status: "arrived" };
      }
      // Empty-path "arrived" settles skip the failed-leg branch and its
      // blind-walk fallback. Try the staircase walk before giving up.
      const fallback = await walkToward(bot, location, {
        range: range + 2,
        timeoutMs: Math.max(1, Math.min(TRAVEL_LEG_TIMEOUT_MS, deadline - Date.now())),
        signal,
        allowDig: options.allowDig,
      });
      if (fallback.arrived) {
        const blocker = options.arrivalCheck?.();
        return blocker == null ? { status: "arrived" } : { status: "failed", error: `arrival precondition: ${blocker}`, reason: "path.arrival_precondition" };
      }
      return { status: "failed", error: `travel route made no progress at distance ${distance.toFixed(2)}`, reason: noProgressReason(bot) };
    }
  }
  return { status: "arrived" };
}

/**
 * Arrived by the pathfinder's own measure: GoalNear compares block cells,
 * so it stops a bot whose cell is `range` from the goal cell even when the
 * exact position is a little farther. Judged by the exact position alone,
 * every target two blocks above the bot failed "no progress at distance
 * 2.18" though it stood within reach: a log on a ledge for the house and
 * the trip home for the bed's crafting table (2026-12-14).
 */
export function withinGoalRange(position: { x: number; y: number; z: number }, goal: { x: number; y: number; z: number }, range: number): boolean {
  if (Math.hypot(position.x - goal.x, position.y - goal.y, position.z - goal.z) <= range) return true;
  return Math.hypot(Math.floor(position.x) - Math.floor(goal.x), Math.floor(position.y) - Math.floor(goal.y), Math.floor(position.z) - Math.floor(goal.z)) <= range;
}

/** GoalNear can settle while still falling/jumping inside the destination cell. */
async function settleArrivalStance(bot: Bot, options: TravelWaitOptions): Promise<void> {
  const deadline = Date.now() + 750;
  while (options.arrivalCheck?.() === "standing support does not match feet height"
    && bot.entity?.onGround === false && Date.now() < deadline) {
    if (options.signal?.aborted || options.shouldAbort?.() === true) return;
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
}

/** Final boundary applies to every transport branch, including creative and fallbacks. */
function verifyActionArrival(bot: Bot, result: TravelWaitResult, options: TravelWaitOptions): TravelWaitResult {
  if (result.status !== "arrived" && result.status !== "already_there") return result;
  if (options.dimension && String(bot.game.dimension).replace(/^minecraft:/, "") !== options.dimension.replace(/^minecraft:/, "")) return { status: "wrong_dimension" };
  const blocker = options.arrivalCheck?.();
  return blocker == null ? result : { status: "failed", error: `arrival precondition: ${blocker}`, reason: "path.arrival_precondition" };
}

export function travelAndWait(bot: Bot, location: Location, options: TravelWaitOptions = {}): Promise<TravelWaitResult> {
  return traceTrip("travel", bot, location, () => travelAndWaitTraced(bot, location, options));
}

/**
 * A trip as a `movement` span: where it started and was headed, and the
 * closed-list reason when it did not arrive (see `travelReason`).
 */
async function traceTrip(name: string, bot: Bot, goal: { x: number; y: number; z: number }, run: () => Promise<TravelWaitResult>): Promise<TravelWaitResult> {
  return withSpan("movement", name, run, {
    attrs: { from: flooredPoint(bot.entity?.position), goal: flooredPoint(goal) },
    settle: (result) => ({
      status: result.status === "arrived" || result.status === "already_there" ? "ok" : result.status === "aborted" ? "interrupted" : "failed",
      reason: travelReason(result),
      attrs: { result: result.status, to: flooredPoint(bot.entity?.position), inWater: (bot.entity as { isInWater?: boolean } | null)?.isInWater === true },
    }),
  });
}

function flooredPoint(point: { x: number; y: number; z: number } | null | undefined): { x: number; y: number; z: number } | null {
  return point === null || point === undefined ? null : { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
}

async function travelAndWaitTraced(bot: Bot, location: Location, options: TravelWaitOptions): Promise<TravelWaitResult> {
  await waitForMovementHold(options);
  await climbOutFirst(bot, location, options);
  const allowDig = options.allowDig ?? true;
  const result = interruptedTrip(await withPathfinderDigging(bot, allowDig, () => travelAndWaitImpl(bot, location, options)), options);
  let settled = result;
  if (!allowDig && isNoPath(result)) {
    logger.warn({ location }, "no walkable route; retrying with natural-terrain digging");
    settled = interruptedTrip(await withPathfinderDigging(bot, true, () => travelAndWaitImpl(bot, location, { ...options, allowDig: true })), options);
  }
  const escaped = interruptedTrip(await digOutThroughOwnFill(bot, settled, options, () => travelAndWaitImpl(bot, location, { ...options, allowDig: true })), options);
  return verifyActionArrival(bot, escaped, options);
}

/** Distance from which a block's window reliably opens (vanilla reach is ~4.5). */
const STATION_REACH = 4;
/** How close to stand when walking up to a station. */
const STATION_RANGE = 3;
const STATION_TRAVEL_TIMEOUT_MS = 60_000;

/**
 * Walk within reach of a crafting table / furnace before clicking it. A click
 * from beyond reach never opens the window, so every craft or smelt try then
 * burns a 20 s windowOpen timeout. Returns false when the station cannot be
 * reached.
 */
export async function walkIntoReach(bot: Bot, station: { position: Location }, signal?: AbortSignal): Promise<boolean> {
  const self = bot.entity;
  if (!self) return true;
  const { x, y, z } = station.position;
  if (self.position.distanceTo(new Vec3(x + 0.5, y + 0.5, z + 0.5)) <= STATION_REACH) return true;
  const walked = await travelAndWait(bot, station.position, { range: STATION_RANGE, timeoutMs: STATION_TRAVEL_TIMEOUT_MS, signal });
  const reached = walked.status === "arrived" || walked.status === "already_there";
  if (!reached) logger.warn({ station: [x, y, z], status: walked.status }, "could not walk within reach of the station");
  return reached;
}

import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import type { AgentState } from "../agent/state.js";
import type { Logger } from "pino";
import type { StorageLocation, StorageRepository } from "../memory/storage.js";
import { bareName, countItem } from "./inventory.js";
import { findBlocksNear } from "./world.js";
import { requireWorldActionLease, throwIfAborted } from "../agent/world-actions.js";
import { closeWindow, containerInReach, deposit, openContainer, shedJunk, withdraw } from "./primitives.js";
import { observedTransfer } from "../status/deltas.js";
import { canPerform } from "./protection.js";
import { walkIntoReach } from "./movement.js";

/** Re-check container policy at the last safe point before each window mutation. */
function assertContainerAllowed(state: AgentState, block: Block): void {
  const region = state.protectedRegion;
  if (!canPerform("useContainers", region, { x: block.position.x, y: block.position.y, z: block.position.z })) {
    throw new Error("container use rejected by protected-region policy");
  }
}

/**
 * Deterministic container primitives (spec 22/23): locate home storage and
 * move items between the bot's inventory and the home chest. The stockpile
 * layer reads these to measure "stock = carried + stored" without the LLM
 * ever seeing slots; the skills layer uses `deliverCarried` to deposit.
 */

/** Scan radius for an already-placed chest near home. */
const CHEST_SCAN_RADIUS = 12;
/** How far above or below home a home chest may stand (not a mine cache). */
const HOME_CHEST_VERTICAL_RANGE = 8;

/**
 * True when a registered chest stands at home rather than in a mine or cave
 * elsewhere. Newest-first ordering once made a chest 122 blocks below home
 * the designated larder: on 2026-12-24 the bot walked into the cave to it
 * and died.
 */
function atHomeAnchor(home: AgentState["home"], location: { dimension?: string; x: number; y: number; z: number }): boolean {
  if (home === null) return true;
  if (location.dimension !== undefined && location.dimension !== home.dimension) return false;
  return Math.hypot(location.x - home.x, location.z - home.z) <= CHEST_SCAN_RADIUS
    && Math.abs(location.y - home.y) <= HOME_CHEST_VERTICAL_RANGE;
}

/** True when a block is a chest the bot may read or deposit into. */
export function isChestBlock(block: Block): boolean {
  return block.name === "chest" || block.name === "trapped_chest";
}

/**
 * False when an opaque full block sits on the chest's cell: the lid cannot
 * open and every open times out. The 20:14 repair set a chest under the home
 * furnace and every deposit failed ("windowOpen did not fire").
 */
export function chestOpenableAt(bot: Bot, at: { x: number; y: number; z: number }): boolean {
  const above = bot.blockAt(new Vec3(at.x, at.y + 1, at.z));
  if (above === null) return true;
  return above.boundingBox !== "block" || above.transparent === true || /chest|_slab|_stairs|glass|leaves/.test(above.name);
}

/** A chest the bot can actually use. */
function usableChest(bot: Bot, block: Block | null): block is Block {
  return block !== null && isChestBlock(block) && chestOpenableAt(bot, block.position);
}

/**
 * Locate a home chest: the registered general (delivery) chest first (spec
 * 23 — "locate designated delivery/general chest"), then any registered
 * storage, then a block scan around the bot. A chest the scan finds near
 * home is adopted into the registry (upsert), so a destroyed or mispointed
 * registration self-heals instead of leaving storage read as carried-only.
 * Returns null when none is reachable.
 */
/**
 * True when some registered chest location is not loaded, so a missing
 * chest cannot be told apart from an unloaded one. Right after a respawn the
 * home chunks were unloaded and the repair started restoring a chest that
 * was standing there (2026-10-04 20:13).
 */
export function homeStorageUnloaded(bot: Bot, state: AgentState, storage: StorageRepository): boolean {
  const worldId = state.worldId;
  if (worldId === null) return false;
  return storage.list(worldId).some((location) => bot.blockAt(new Vec3(location.x, location.y, location.z)) === null);
}

/**
 * Register every chest standing within the home radius that the registry
 * does not know. A wrongly pruned row (or a chest the owner set down) is
 * otherwise invisible to stock checks for good: after the 20:14 respawn the
 * real home chest was dropped from the registry and stock read 0.
 */
export function adoptHomeChests(bot: Bot, state: AgentState, storage: StorageRepository): number {
  const worldId = state.worldId;
  const home = state.home;
  if (worldId === null || home === null || bot.entity === null || bot.entity === undefined) return 0;
  if (Math.hypot(bot.entity.position.x - home.x, bot.entity.position.z - home.z) > CHEST_SCAN_RADIUS) return 0;
  const known = new Set(storage.list(worldId).map((location) => `${location.x},${location.y},${location.z}`));
  let adopted = 0;
  for (const position of findBlocksNear(bot, isChestBlock, CHEST_SCAN_RADIUS, 128)) {
    if (Math.hypot(position.x - home.x, position.z - home.z) > CHEST_SCAN_RADIUS) continue;
    if (known.has(`${position.x},${position.y},${position.z}`)) continue;
    if (!chestOpenableAt(bot, position)) continue;
    storage.register(worldId, { dimension: home.dimension, category: "general", label: "home_chest", x: position.x, y: position.y, z: position.z });
    adopted += 1;
  }
  return adopted;
}

/**
 * Unregister chests whose lid is blocked: the chest the 20:14 repair set
 * under the home furnace (65,96,51) can never open, yet stayed registered
 * next to the real home chest. Breaking it would mean breaking the furnace,
 * so it is left in the world and only dropped from the registry. Unloaded
 * cells are unknown and kept. Returns how many rows were dropped.
 */
export function pruneBlockedChests(bot: Bot, state: AgentState, storage: StorageRepository): number {
  const worldId = state.worldId;
  if (worldId === null) return 0;
  let pruned = 0;
  for (const location of storage.list(worldId)) {
    const at = new Vec3(location.x, location.y, location.z);
    const block = bot.blockAt(at);
    if (block === null || !isChestBlock(block) || bot.blockAt(at.offset(0, 1, 0)) === null) continue;
    if (chestOpenableAt(bot, at)) continue;
    storage.remove(worldId, location.id);
    lastChestContents.delete(`${worldId}:${location.x},${location.y},${location.z}`);
    pruned += 1;
  }
  return pruned;
}

export function findHomeChest(bot: Bot, state: AgentState, storage: StorageRepository): Block | null {
  const worldId = state.worldId;
  if (worldId !== null) {
    const byCategory = (category: string): Block | null => {
      for (const location of storage.listByCategory(worldId, category)) {
        if (!atHomeAnchor(state.home, location)) continue;
        const block = bot.blockAt(new Vec3(location.x, location.y, location.z));
        if (usableChest(bot, block)) return block;
      }
      return null;
    };
    const general = byCategory("general");
    if (general !== null) return general;
    for (const location of storage.list(worldId)) {
      if (!atHomeAnchor(state.home, location)) continue;
      const block = bot.blockAt(new Vec3(location.x, location.y, location.z));
      if (usableChest(bot, block)) return block;
    }
  }
  // The scan's matcher sees blocks without a position; check the lid after.
  const positions = findBlocksNear(bot, isChestBlock, CHEST_SCAN_RADIUS, 16).filter((position) => chestOpenableAt(bot, position));
  const first = positions[0];
  if (first === undefined) return null;
  const block = bot.blockAt(first);
  if (block === null) return null;
  // Registry missed but a chest stands near home (e.g. blocks rolled back or
  // the rows were lost): adopt it so the stockpile measurement and later
  // lookups go through the registry. Idempotent per position; only home
  // chests are adopted, never a random chest found elsewhere.
  const home = state.home;
  if (worldId !== null && home !== null && Math.hypot(first.x - home.x, first.z - home.z) <= CHEST_SCAN_RADIUS) {
    storage.register(worldId, {
      dimension: home.dimension,
      category: "general",
      label: "home_main_chest",
      x: first.x,
      y: first.y,
      z: first.z,
    });
  }
  return block;
}

/**
 * Sum every carried instance of `itemName` across all reachable home chests.
 * One open per chest; a chest that fails to open (in use, despawned, ...) is
 * skipped, never fatal — the caller re-checks on the next maintenance pass.
 * Reads the container's own slots (`containerItems`), never the mirrored
 * player inventory the container window also carries.
 */
/**
 * Last contents read from each chest, by world and position. A chest out of
 * reach (the bot 100 blocks out on a hunt) counted as empty, so every stock
 * check away from home read wood/food/fuel 0 with 54 coal in the chest and
 * queued restores for all of it (2026-10-04 19:26).
 */
const lastChestContents = new Map<string, Record<string, number>>();

/** Record a chest's contents as read (exported for tests). */
export function rememberChestContents(worldId: number, at: { x: number; y: number; z: number }, contents: Record<string, number>): void {
  lastChestContents.set(`${worldId}:${at.x},${at.y},${at.z}`, { ...contents });
}

export async function countStoredItems(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  requireWorldActionLease(signal);
  const worldId = state.worldId;
  if (worldId === null) return {};
  const totals: Record<string, number> = {};
  for (const location of storage.list(worldId)) {
    throwIfAborted(signal);
    const key = `${worldId}:${location.x},${location.y},${location.z}`;
    const at = new Vec3(location.x, location.y, location.z);
    const loaded = bot.blockAt(at);
    if (loaded !== null && !isChestBlock(loaded)) {
      lastChestContents.delete(key); // broken or replaced: nothing stored there
      continue;
    }
    const contents = loaded === null ? null : await readChest(bot, state, at, signal);
    if (contents !== null) {
      lastChestContents.set(key, contents);
      storage.rememberContents?.(worldId, location.id, contents);
    }
    // Unloaded, out of reach or busy: count what it held when last read,
    // this session or (after a restart) as persisted in the registry.
    for (const [name, count] of Object.entries(contents ?? lastChestContents.get(key) ?? location.lastContents ?? {})) {
      totals[name] = (totals[name] ?? 0) + count;
    }
  }
  return totals;
}

/** One chest's contents, or null when it cannot be read right now. */
async function readChest(bot: Bot, state: AgentState, at: Vec3, signal?: AbortSignal): Promise<Record<string, number> | null> {
  const block = bot.blockAt(at);
  if (block === null || !isChestBlock(block)) return null;
  // The stockpile pass polls every registered chest each cycle; one out of
  // reach would only throw inside openContainer and land here as null, so
  // skip the attempt (and its failed-mutation trace span) up front.
  if (!containerInReach(bot, block)) return null;
  try {
    assertContainerAllowed(state, block);
    const chest = await openContainer(bot, block, signal);
    try {
      const contents: Record<string, number> = {};
      for (const item of chest.containerItems()) {
        const name = bareName(item.name);
        contents[name] = (contents[name] ?? 0) + item.count;
      }
      return contents;
    } finally {
      await closeWindow(chest);
    }
  } catch {
    // A busy chest must not break the whole stockpile pass.
    return null;
  }
}

/**
 * Why a deposit moved nothing: no chest exists at home, the chest could not
 * be reached or opened, or it is full. Callers report these differently —
 * "no chest" for a failed open sent the owner looking for a chest that was
 * standing right there.
 */
export type DeliveryFailure = "no_chest" | "unreachable" | "chest_full" | "deposit_failed";

export interface DeliveryResult {
  delivered: number;
  failure?: DeliveryFailure;
}

/** Owner-facing phrase for a delivery failure. */
export function describeDeliveryFailure(failure: DeliveryFailure | undefined): string {
  switch (failure) {
    case "no_chest": return "no chest at home to deposit into";
    case "unreachable": return "could not reach the home chest";
    case "chest_full": return "the home chest is full";
    default: return "the deposit into the home chest failed";
  }
}

function classifyDepositError(err: unknown): DeliveryFailure {
  const text = String(err);
  if (/out of reach|within reach|windowOpen/i.test(text)) return "unreachable";
  if (/full/i.test(text)) return "chest_full";
  return "deposit_failed";
}

/**
 * Walk within reach of the chest, then open it. Returning home only gets the
 * bot within its home arrival range, which can leave a chest a few blocks off
 * beyond window reach ("chest is out of reach (5.5 blocks away)").
 */
async function approachAndOpen(bot: Bot, state: AgentState, chest: Block, signal?: AbortSignal) {
  let reached: boolean;
  try {
    reached = await walkIntoReach(bot, chest, signal);
  } catch (err) {
    throwIfAborted(signal);
    throw new Error(`could not walk within reach of the ${chest.name}: ${String(err)}`);
  }
  if (!reached) throw new Error(`could not walk within reach of the ${chest.name}`);
  assertContainerAllowed(state, chest);
  return openContainer(bot, chest, signal);
}

/** Deposit every carried instance of `itemName` into the home chest. */
export async function deliverCarried(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  itemName: string,
  logger: Logger,
  signal?: AbortSignal,
): Promise<DeliveryResult> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const chest = findHomeChest(bot, state, storage);
  if (chest === null) {
    logger.warn("no chest at home to deposit into");
    return { delivered: 0, failure: "no_chest" };
  }
  const before = countItem(bot, itemName);
  if (before === 0) return { delivered: 0 };

  const itemId = bot.registry.itemsByName[bareName(itemName)]?.id;
  if (itemId === undefined) {
    logger.warn({ item: itemName }, "no item id for deposit");
    return { delivered: 0 };
  }

  try {
    const container = await approachAndOpen(bot, state, chest, signal);
    throwIfAborted(signal);
    try {
      assertContainerAllowed(state, chest);
      await deposit(container, itemId, null, before, signal);
    } finally {
      await closeWindow(container);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err), item: itemName }, "chest deposit failed");
    // A deposit that filled the chest mid-way still moved some items.
    const moved = Math.max(0, before - countItem(bot, itemName));
    return { delivered: moved, failure: classifyDepositError(err) };
  }
  return { delivered: Math.max(0, before - countItem(bot, itemName)) };
}

/**
 * What one chest held when last read: this session's reading, else the
 * registry's persisted one for a registered chest. Null when it has never
 * been read — a goal must not count an unread chest as empty or full.
 */
export function rememberedChestContents(
  worldId: number | null,
  at: { x: number; y: number; z: number },
  storage?: StorageRepository,
): Record<string, number> | null {
  if (worldId === null) return null;
  const session = lastChestContents.get(`${worldId}:${at.x},${at.y},${at.z}`);
  if (session !== undefined) return { ...session };
  const registered = storage?.list(worldId).find((location) => location.x === at.x && location.y === at.y && location.z === at.z);
  return registered?.lastContents === undefined ? null : { ...registered.lastContents };
}

export interface ChestDepositResult {
  delivered: number;
  /** The chest's contents read right after the deposit, or null when it could not be opened. */
  contents: Record<string, number> | null;
  failure?: DeliveryFailure;
}

/**
 * Deposit up to `quantity` carried `itemName` into the chest at `at` (any
 * chest the protected-region policy allows, not only home storage), then
 * read the chest back in the same window so the caller learns its verified
 * contents. With nothing carried it still opens and reads the chest. The
 * reading is remembered (and persisted for a registered chest).
 */
export async function depositIntoChestAt(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  at: { x: number; y: number; z: number },
  itemName: string,
  quantity: number,
  logger: Logger,
  signal?: AbortSignal,
): Promise<ChestDepositResult> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const block = bot.blockAt(new Vec3(at.x, at.y, at.z));
  if (block === null || !isChestBlock(block)) return { delivered: 0, contents: null, failure: "no_chest" };
  const bare = bareName(itemName);
  const before = countItem(bot, bare);
  const itemId = bot.registry.itemsByName[bare]?.id;
  let failure: DeliveryFailure | undefined;
  let contents: Record<string, number> | null = null;
  try {
    const container = await approachAndOpen(bot, state, block, signal);
    throwIfAborted(signal);
    try {
      const amount = Math.min(before, Math.max(0, Math.floor(quantity)));
      if (amount > 0 && itemId !== undefined) {
        try {
          assertContainerAllowed(state, block);
          await deposit(container, itemId, null, amount, signal);
        } catch (err) {
          throwIfAborted(signal);
          logger.warn({ err: String(err), item: bare }, "goal chest deposit failed");
          failure = classifyDepositError(err);
        }
      }
      contents = {};
      for (const item of container.containerItems()) {
        const name = bareName(item.name);
        contents[name] = (contents[name] ?? 0) + item.count;
      }
    } finally {
      await closeWindow(container);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err), at }, "goal chest could not be opened");
    return { delivered: Math.max(0, before - countItem(bot, bare)), contents: null, failure: classifyDepositError(err) };
  }
  const worldId = state.worldId;
  if (worldId !== null && contents !== null) {
    lastChestContents.set(`${worldId}:${at.x},${at.y},${at.z}`, { ...contents });
    const registered = storage.list(worldId).find((location) => location.x === at.x && location.y === at.y && location.z === at.z);
    if (registered !== undefined) storage.rememberContents?.(worldId, registered.id, contents);
  }
  return { delivered: Math.max(0, before - countItem(bot, bare)), contents, ...(failure === undefined ? {} : { failure }) };
}

/**
 * Deposit every carried instance of each of `itemNames` (e.g. every meat
 * type of a food stockpile) in one container session. The chest is located
 * once for the whole call — a missing chest warns once and counts zero for
 * every item instead of repeating the same warning per item. A per-item
 * deposit failure (full chest, closed window) skips that item only.
 */
export async function deliverCarriedItems(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  itemNames: readonly string[],
  logger: Logger,
  signal?: AbortSignal,
  options: { keep?: number } = {},
): Promise<DeliveryResult> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const chest = findHomeChest(bot, state, storage);
  if (chest === null) {
    logger.warn("no chest at home to deposit into");
    return { delivered: 0, failure: "no_chest" };
  }
  let delivered = 0;
  // `keep` leaves that many items (across all the names) in the inventory.
  let surplus = itemNames.reduce((sum, name) => sum + countItem(bot, name), 0) - (options.keep ?? 0);
  if (surplus <= 0) return { delivered: 0 };
  let failure: DeliveryFailure | undefined;
  try {
    const container = await approachAndOpen(bot, state, chest, signal);
    throwIfAborted(signal);
    try {
      for (const name of itemNames) {
        throwIfAborted(signal);
        const before = countItem(bot, name);
        if (before === 0 || surplus <= 0) continue;
        const itemId = bot.registry.itemsByName[bareName(name)]?.id;
        if (itemId === undefined) {
          logger.warn({ item: name }, "no item id for deposit");
          continue;
        }
        try {
          assertContainerAllowed(state, chest);
          await deposit(container, itemId, null, Math.min(before, surplus), signal);
          const moved = Math.max(0, before - countItem(bot, name));
          delivered += moved;
          surplus -= moved;
        } catch (err) {
          throwIfAborted(signal);
          logger.warn({ err: String(err), item: name }, "chest deposit failed");
          failure = classifyDepositError(err);
        }
      }
    } finally {
      await closeWindow(container);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err) }, "chest deposit failed");
    return { delivered, failure: classifyDepositError(err) };
  }
  return failure === undefined ? { delivered } : { delivered, failure };
}

/**
 * The home chests to take `itemName` from: those whose last reading holds it
 * (most first), then the general chest. Since storage was split into
 * category chests (2026-10-05 13:50), logs sat in a wood chest while every
 * withdraw opened the general one: "Can't find oak_log" with oak in stock.
 */
function chestsHolding(bot: Bot, state: AgentState, storage: StorageRepository, itemName: string, exclude?: { x: number; y: number; z: number }): Block[] {
  const worldId = state.worldId;
  const bare = bareName(itemName);
  const chests: { block: Block; count: number }[] = [];
  if (worldId !== null) {
    for (const location of storage.list(worldId)) {
      if (!atHomeAnchor(state.home, location)) continue;
      const reading = lastChestContents.get(`${worldId}:${location.x},${location.y},${location.z}`) ?? location.lastContents ?? {};
      const count = reading[bare] ?? 0;
      if (count <= 0) continue;
      const block = bot.blockAt(new Vec3(location.x, location.y, location.z));
      if (usableChest(bot, block)) chests.push({ block, count });
    }
  }
  const ordered = chests.sort((a, b) => b.count - a.count).map((chest) => chest.block);
  const general = findHomeChest(bot, state, storage);
  if (general !== null && !ordered.some((block) => block.position.equals(general.position))) ordered.push(general);
  if (exclude === undefined) return ordered;
  return ordered.filter((block) => block.position.x !== exclude.x || block.position.y !== exclude.y || block.position.z !== exclude.z);
}

/**
 * Withdraw up to `count` of `itemName` from the home chests into the
 * inventory. `exclude` skips one chest (a goal's delivery target, which must
 * not be drained to refill itself).
 */
export async function withdrawFromHomeChest(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  itemName: string,
  count: number,
  logger: Logger,
  signal?: AbortSignal,
  exclude?: { x: number; y: number; z: number },
): Promise<{ withdrawn: number }> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const chests = chestsHolding(bot, state, storage, itemName, exclude);
  if (chests.length === 0) {
    logger.warn("no chest at home to withdraw from");
    return { withdrawn: 0 };
  }
  const itemId = bot.registry.itemsByName[bareName(itemName)]?.id;
  if (itemId === undefined) {
    logger.warn({ item: itemName }, "no item id for withdraw");
    return { withdrawn: 0 };
  }
  // A full inventory made every withdraw fail ("Bot inventory is full") and
  // the bread restock looped for an hour with 14 stacks of cobblestone
  // aboard (2026-10-22 18:00-19:15).
  await shedJunk(bot, [itemName], signal).catch((err) => { throwIfAborted(signal); logger.warn({ err: String(err) }, "could not shed junk before withdraw"); return 0; });
  const before = countItem(bot, itemName);
  const got = (): number => Math.max(0, countItem(bot, itemName) - before);
  for (const chest of chests) {
    if (got() >= count) break;
    try {
      const container = await approachAndOpen(bot, state, chest, signal);
      throwIfAborted(signal);
      try {
        assertContainerAllowed(state, chest);
        const held = container.containerItems().filter((item) => bareName(item.name) === bareName(itemName)).reduce((sum, item) => sum + item.count, 0);
        if (held > 0) await withdraw(container, itemId, null, Math.min(count - got(), held), signal);
      } finally {
        await closeWindow(container);
      }
    } catch (err) {
      throwIfAborted(signal);
      logger.warn({ err: String(err), item: itemName }, "chest withdraw failed");
    }
  }
  // Mineflayer inventory totals include items already carried. Report only
  // the transfer delta, otherwise an already-held stack is mistaken for a
  // successful chest withdrawal.
  return { withdrawn: Math.min(count, got()) };
}

/**
 * Open the home chest once and take one of the first item in each group the
 * chest actually holds (e.g. the best spare axe and the best spare pickaxe).
 * Asking for each candidate in turn cost a failed "Can't find X" withdraw
 * apiece, six per death recovery (2026-10-04 20:17, 22:00:25). Returns the
 * names withdrawn.
 */
export async function withdrawFirstOfEach(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  groups: readonly (readonly string[])[],
  logger: Logger,
  signal?: AbortSignal,
): Promise<string[]> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const chest = findHomeChest(bot, state, storage);
  if (chest === null || groups.length === 0) return [];
  await shedJunk(bot, groups.flat(), signal).catch((err) => { throwIfAborted(signal); logger.warn({ err: String(err) }, "could not shed junk before withdraw"); return 0; });
  const taken: string[] = [];
  try {
    const container = await approachAndOpen(bot, state, chest, signal);
    throwIfAborted(signal);
    try {
      const held = new Set(container.containerItems().map((item) => bareName(item.name)));
      for (const group of groups) {
        const name = group.find((candidate) => held.has(bareName(candidate)));
        if (name === undefined) continue;
        const itemId = bot.registry.itemsByName[bareName(name)]?.id;
        if (itemId === undefined) continue;
        const before = countItem(bot, name);
        try {
          assertContainerAllowed(state, chest);
          await withdraw(container, itemId, null, 1, signal);
        } catch (err) {
          throwIfAborted(signal);
          logger.warn({ err: String(err), item: name }, "chest withdraw failed");
          continue;
        }
        if (countItem(bot, name) > before) taken.push(name);
      }
    } finally {
      await closeWindow(container);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err) }, "chest withdraw failed");
  }
  return taken;
}

// --- Phase 11: storage measurement and organization primitives ---

/** One registered container's live measurement (spec 21.4 capacity tracking). */
export interface ChestMeasurement {
  location: StorageLocation;
  /** Live container slot capacity (27 for a chest, 54 once doubled). */
  capacitySlots: number;
  /** Occupied slots (one per held stack). */
  usedSlots: number;
  /** Item name -> amount currently inside the chest. */
  items: Record<string, number>;
}

/** A storage-wide measurement across every registered container. */
export interface StorageMeasurement {
  chests: ChestMeasurement[];
  /** Sum of every measured chest's slot capacity. */
  slotsTotal: number;
  /** Sum of occupied slots across every measured chest. */
  slotsUsed: number;
  /** Item name -> amount across every measured chest. */
  items: Record<string, number>;
  /**
   * Registered positions whose block is not a chest anymore (despawned,
   * destroyed, ...). A nonzero count with `reachable` false means every
   * registered storage is gone, which the organization decision treats as
   * "create a fresh chest".
   */
  missingChests: number;
  /**
   * True when at least one registered chest was opened. A false value means
   * every registered chest was busy or gone — the caller should re-check
   * later instead of acting on stale totals.
   */
  reachable: boolean;
}

/**
 * Open every registered home chest once and measure slot usage and contents.
 * Capacity comes live from the container window (`inventoryStart` is the
 * first player slot of the window, so all slots before it are the chest), so
 * doubled chests report 54 without hardcoding block sizes. Chests that fail
 * to open are skipped, never fatal.
 */
export async function measureStorage(
  bot: Bot,
  state: AgentState,
  storage: StorageRepository,
  signal?: AbortSignal,
): Promise<StorageMeasurement> {
  requireWorldActionLease(signal);
  const worldId = state.worldId;
  if (worldId === null) {
    return { chests: [], slotsTotal: 0, slotsUsed: 0, items: {}, missingChests: 0, reachable: false };
  }
  const chests: ChestMeasurement[] = [];
  let missingChests = 0;
  for (const location of storage.list(worldId)) {
    throwIfAborted(signal);
    const block = bot.blockAt(new Vec3(location.x, location.y, location.z));
    if (block === null) continue; // Unloaded is unknown, never confirmed missing.
    if (!isChestBlock(block)) {
      missingChests += 1;
      continue;
    }
    // Out of reach the open would only throw and be skipped below; skip it
    // first, as the stockpile pass does, so the poll leaves no failed span.
    if (!containerInReach(bot, block)) continue;
    try {
      assertContainerAllowed(state, block);
      const chest = await openContainer(bot, block, signal);
      try {
        const items: Record<string, number> = {};
        let usedSlots = 0;
        for (let slot = 0; slot < chest.inventoryStart; slot++) {
          const item = chest.slots[slot];
          if (item === null || item === undefined) continue;
          usedSlots++;
          const name = bareName(item.name);
          items[name] = (items[name] ?? 0) + item.count;
        }
        chests.push({
          location,
          capacitySlots: chest.inventoryStart,
          usedSlots,
          items,
        });
      } finally {
        await closeWindow(chest);
      }
    } catch (err) {
      // A busy chest is skipped; `reachable` reports whether any was read.
      continue;
    }
  }
  const totals: StorageMeasurement = {
    chests,
    slotsTotal: 0,
    slotsUsed: 0,
    items: {},
    missingChests,
    reachable: chests.length > 0,
  };
  for (const chest of chests) {
    totals.slotsTotal += chest.capacitySlots;
    totals.slotsUsed += chest.usedSlots;
    for (const [name, count] of Object.entries(chest.items)) {
      totals.items[name] = (totals.items[name] ?? 0) + count;
    }
  }
  return totals;
}

/**
 * Move up to `count` of `itemName` from `from` into `to`, opening one
 * container at a time (the bot has a single container window). A deposit can
 * be partial when the target is short on room, so the source is re-read
 * after the transfer to report the amount actually moved. A failed open or
 * an unknown item id moves zero, never an error.
 */
export async function transferItem(
  bot: Bot,
  state: AgentState,
  from: Block,
  to: Block,
  itemName: string,
  count: number,
  logger: Logger,
  signal?: AbortSignal,
): Promise<{ moved: number; reason?: "inventory_full" }> {
  requireWorldActionLease(signal);
  throwIfAborted(signal);
  const itemId = bot.registry.itemsByName[bareName(itemName)]?.id;
  if (itemId === undefined) {
    logger.warn({ item: itemName }, "no item id for transfer");
    return { moved: 0 };
  }
  let sourceBefore = 0;
  let sourceAfter = 0;
  let destinationBefore = 0;
  let destinationAfter = 0;
  try {
    const source = await approachAndOpen(bot, state, from, signal);
    throwIfAborted(signal);
    try {
      sourceBefore = source.containerCount(itemId, null);
      assertContainerAllowed(state, from);
      await withdraw(source, itemId, null, count, signal);
      sourceAfter = source.containerCount(itemId, null);
    } finally {
      await closeWindow(source);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err), item: itemName }, "transfer withdraw failed");
    if (/inventory is full|destination full/i.test(String(err))) return { moved: 0, reason: "inventory_full" };
    return { moved: 0 };
  }
  try {
    const target = await approachAndOpen(bot, state, to, signal);
    throwIfAborted(signal);
    try {
      destinationBefore = target.containerCount(itemId, null);
      assertContainerAllowed(state, to);
      await deposit(target, itemId, null, count, signal);
      destinationAfter = target.containerCount(itemId, null);
    } finally {
      await closeWindow(target);
    }
  } catch (err) {
    throwIfAborted(signal);
    logger.warn({ err: String(err), item: itemName }, "transfer deposit failed");
    return { moved: 0 };
  }
  // A transfer is successful only for the intersection of the source delta
  // and destination delta. This handles partial deposits and pre-existing
  // stacks without ever crediting a requested amount optimistically.
  const result = observedTransfer(sourceBefore, sourceAfter, destinationBefore, destinationAfter, count);
  return { moved: result.delta };
}

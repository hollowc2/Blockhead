import type { Bot, Chest, Dispenser, Furnace } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import type { Item } from "prismarine-item";
import type { Recipe } from "prismarine-recipe";
import { Vec3 } from "vec3";
import { cancelCollectTask, digBudgetMs, raceAbort, requireWorldActionCleanupLease, requireWorldActionLease, throwIfAborted } from "../agent/world-actions.js";
import { junkToShed } from "./inventory.js";
import type { Reason } from "../trace/reasons.js";
import { countWorldAction, isAbort, recordWorldActionFailure } from "../trace/span.js";

function beforeMutation(lease: ReturnType<typeof requireWorldActionLease>, action: string, point?: { x: number; y: number; z: number }, blockName?: string, flags: { ownBuildReplacement?: boolean; spareStation?: boolean; bedHeadroom?: boolean; bedExit?: boolean; bedMove?: boolean } = {}): void {
  try { lease.beforeMutation?.({ action, point, blockName, ...flags }); }
  catch (error) {
    recordWorldActionFailure(action, error, { code: "target.protected", detail: { error: String(error).slice(0, 300), policy: true } }, { point, blockName });
    throw error;
  }
  // Trace: count the mutation on the current span. Equipment swaps and
  // window clicks are inventory bookkeeping, not world work, so they do not
  // make an otherwise idle task (an `upgrade_equipment` poll) look busy.
  countWorldAction(action, action !== "equipment" && action !== "window");
}

/**
 * Run a mutation and, if it fails, store the failure as its own trace span
 * (successes are only counted, see `beforeMutation`). Rethrows unchanged.
 */
async function traced<T>(action: string, target: { position?: { x: number; y: number; z: number }; name?: string } | undefined, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    recordWorldActionFailure(action, error, mutationFailureReason(action, error), { point: target?.position, blockName: target?.name });
    throw error;
  }
}

function mutationFailureReason(action: string, error: unknown): Reason {
  const message = String(error);
  const detail = { error: message.slice(0, 300) };
  if (isAbort(error)) return { code: "interrupt.aborted", detail };
  if (/out of reach/.test(message)) return { code: "target.unreachable", detail };
  if (/windowOpen|did not fire/.test(message) || (action === "container" || action === "smelt") && /timed? ?out/i.test(message)) return { code: "container.timeout", detail };
  if (action === "place") return { code: "world.placement_failed", detail };
  if (action === "dig") return { code: "world.dig_failed", detail };
  if (action === "collection") return { code: /NoPath|no path/i.test(message) ? "path.no_route" : "target.unreachable", detail };
  return { code: "internal.exception", detail };
}

function blockPoint(block: { position?: { x: number; y: number; z: number }; name?: string }): { x: number; y: number; z: number } | undefined {
  return block.position;
}

type BoundWindow = { __worldMutationPoint?: { x: number; y: number; z: number }; __worldMutationBlockName?: string };

function bindWindow(window: object, block: { position?: { x: number; y: number; z: number }; name?: string }): void {
  const bound = window as BoundWindow;
  bound.__worldMutationPoint = blockPoint(block);
  bound.__worldMutationBlockName = block.name;
}

function windowPoint(window: object): { x: number; y: number; z: number } | undefined {
  return (window as BoundWindow).__worldMutationPoint;
}

function windowBlockName(window: object): string | undefined {
  return (window as BoundWindow).__worldMutationBlockName;
}

/** Generous for a held-item swap: one click round-trip plus a resync. */
const EQUIP_TIMEOUT_MS = 5_000;
/** Brief yield so a dig or block placement does not cancel an in-flight meal. */
const AUTO_EAT_YIELD_MS = 2_500;
const AUTO_EAT_POLL_MS = 50;

/** Wait briefly for an in-flight auto-eat meal to finish before swapping hands. */
async function waitForAutoEat(bot: Bot, signal: AbortSignal): Promise<void> {
  const autoEat = bot.autoEat as unknown as {
    isEating?: boolean;
    on?: (event: string, fn: () => void) => void;
    off?: (event: string, fn: () => void) => void;
  } | undefined;
  if (autoEat?.isEating !== true || signal.aborted) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      autoEat.off?.("eatFinish", finish);
      autoEat.off?.("eatFail", finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, AUTO_EAT_YIELD_MS);
    const poll = setInterval(() => {
      if (autoEat.isEating !== true || signal.aborted) finish();
    }, AUTO_EAT_POLL_MS);
    autoEat.on?.("eatFinish", finish);
    autoEat.on?.("eatFail", finish);
    signal.addEventListener("abort", finish, { once: true });
    if (autoEat.isEating !== true || signal.aborted) finish();
  });
}

/** Small, lease-bound adapters for Mineflayer mutations with no higher-level orchestration. */
export async function equipItem(bot: Bot, item: Item, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "equipment");
  if (!/_sword$/.test(item.name) && (bot as { pvp?: { target?: unknown } }).pvp?.target == null) {
    await waitForAutoEat(bot, signal);
    throwIfAborted(signal);
  }
  // `bot.equip` waits for the server's inventory confirmation and never times
  // out; on 1.21 that update can be lost, and an unbounded equip wedged the
  // bootstrap hunt for 23 minutes next to a pig.
  // Travel, crafting and pathfinder scaffolding can swap inventory slots.
  // An Item retained by a caller may now point at a crafting table rather
  // than the requested plank. Mineflayer equips by slot, so refresh it.
  const items = bot.inventory?.items?.();
  const current = items === undefined ? item
    : items.find(candidate => candidate.name === item.name && candidate.slot === item.slot)
      ?? items.find(candidate => candidate.name === item.name);
  if (current === undefined) throw new Error(`cannot equip missing item: ${item.name}`);
  await raceAbort(bot.equip(current, "hand"), signal, { timeoutMs: EQUIP_TIMEOUT_MS, label: "equip" });
  if (bot.heldItem !== undefined && bot.heldItem?.name !== item.name) throw new Error(`equipped item mismatch: expected ${item.name}, observed ${bot.heldItem?.name ?? "empty"}`);
  throwIfAborted(signal);
}

export async function equipToolForBlock(bot: Bot, block: Parameters<NonNullable<Bot["tool"]>["equipForBlock"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "equipment", blockPoint(block), block.name);
  await waitForAutoEat(bot, signal);
  throwIfAborted(signal);
  await raceAbort(bot.tool.equipForBlock(block), signal, { timeoutMs: EQUIP_TIMEOUT_MS, label: "equip" });
  throwIfAborted(signal);
}

/** Told of each block the bot placed (`blockName`) or broke (null) at a cell. */
export type BlockLedgerObserver = (bot: Bot, point: { x: number; y: number; z: number }, blockName: string | null) => void;
let blockLedgerObserver: BlockLedgerObserver | null = null;

/** Install the observer that keeps the record of the bot's own blocks. */
export function setBlockLedgerObserver(observer: BlockLedgerObserver | null): void {
  blockLedgerObserver = observer;
}

/** Report a placement (name) or a removal (null) to the ledger; never throws. */
export function noteOwnBlock(bot: Bot, point: { x: number; y: number; z: number }, blockName: string | null): void {
  try { blockLedgerObserver?.(bot, { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) }, blockName === null ? null : blockName.replace(/^minecraft:/, "")); }
  catch { /* bookkeeping must not fail the world action */ }
}

/** Lease-bound placement adapters; callers must not invoke Bot.equip/placeBlock directly. */
export async function placeBlock(bot: Bot, reference: Parameters<Bot["placeBlock"]>[0], face: Parameters<Bot["placeBlock"]>[1], signal?: AbortSignal, mutationPoint?: { x: number; y: number; z: number }, blockName?: string): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "place", mutationPoint ?? blockPoint(reference), blockName);
  const hand = heldSlot(bot);
  await traced("place", { position: mutationPoint ?? blockPoint(reference), name: blockName }, () => bot.placeBlock(reference, face));
  if (mutationPoint !== undefined && blockName !== undefined) noteOwnBlock(bot, mutationPoint, blockName);
  if (hand !== null) await handSpent(bot, hand, signal);
  throwIfAborted(signal);
}

/** Longest wait for the server to take a placed block out of the hand. */
const HAND_UPDATE_MS = 1_000;

/** The held hotbar slot and its stack before a placement, or null when unknown or empty. */
function heldSlot(bot: Bot): { slot: number; name: string; count: number } | null {
  if (bot.game?.gameMode === "creative" || typeof bot.inventory?.on !== "function" || typeof bot.quickBarSlot !== "number") return null;
  const slot = bot.inventory.hotbarStart + bot.quickBarSlot;
  const item = bot.inventory.slots?.[slot];
  return item === null || item === undefined ? null : { slot, name: item.name, count: item.count };
}

/**
 * Wait for the server's update of the hand slot after a placement. It lands
 * after the block update: placing a stack's last block, the hand still showed
 * it, the next pick chose it again and went out empty-handed, and the server
 * refused that block and every one after it (local repro 2026-12-10; live,
 * the shelter refill at 33,58,-28 and a wall-in roof at 39,42,-42).
 */
async function handSpent(bot: Bot, before: { slot: number; name: string; count: number }, signal: AbortSignal): Promise<void> {
  const spent = (): boolean => {
    const now = bot.inventory.slots[before.slot];
    return now === null || now === undefined || now.name !== before.name || now.count < before.count;
  };
  if (spent()) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      bot.inventory.off("updateSlot", onUpdate);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const onUpdate = (): void => { if (spent()) finish(); };
    const timer = setTimeout(finish, HAND_UPDATE_MS);
    bot.inventory.on("updateSlot", onUpdate);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Right-click `block` with the held item (a hoe tilling soil, seeds onto
 * farmland). The policy sees it as placing `resultName` at the block, since
 * that is the world change. `bot.activateBlock` resolves on the packet send,
 * not on the server's answer, so callers verify the block afterwards.
 */
export async function useHeldItemOn(bot: Bot, block: Block, face: Parameters<Bot["activateBlock"]>[1], resultName: string, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "place", blockPoint(block), resultName);
  await traced("place", { position: blockPoint(block), name: resultName }, () => raceAbort(bot.activateBlock(block, face), signal, { timeoutMs: EQUIP_TIMEOUT_MS, label: "use item" }));
  throwIfAborted(signal);
}

/**
 * Look at `aim` and use the held item there: fill a bucket from a fluid
 * source, or empty one. The server raycasts from the look direction, so the
 * aim point picks the target. The policy sees `resultName` placed at `cell`.
 */
export async function useHeldItemToward(bot: Bot, aim: { x: number; y: number; z: number }, cell: { x: number; y: number; z: number }, resultName: string, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "place", cell, resultName);
  await traced("place", { position: cell, name: resultName }, async () => {
    await raceAbort(bot.lookAt(new Vec3(aim.x, aim.y, aim.z), true), signal, { timeoutMs: EQUIP_TIMEOUT_MS, label: "look" });
    bot.activateItem();
  });
  throwIfAborted(signal);
}

/** `bot.dig` bounded by the lease signal and the block's dig time (see raceAbort). */
function abortableDig(bot: Bot, block: Parameters<Bot["dig"]>[0], signal: AbortSignal | undefined): Promise<void> {
  return raceAbort(bot.dig(block), signal, {
    timeoutMs: digBudgetMs(bot, block),
    label: "dig",
    onStop: () => bot.stopDigging(),
  });
}

/** Break a block the active build placed itself, for a planned replacement (door/window). */
export async function digOwnBuildBlock(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name, { ownBuildReplacement: true });
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

/** Break a block sitting on top of a bed, which keeps it from being slept in. */
export async function digBedHeadroom(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name, { bedHeadroom: true });
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

/** Break rough fill beside a bed the bot stands boxed in on, to step off it. */
export async function digBedExit(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name, { bedExit: true });
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

/** Pick up a crafting table that home has a spare of (see tidy-home). */
export async function digSpareStation(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name, { spareStation: true });
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

/** Pick up the home bed to set it down again inside the house. */
export async function digBedToMove(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name, { bedMove: true });
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

export async function digBlock(bot: Bot, block: Parameters<Bot["dig"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "dig", blockPoint(block), block.name);
  await traced("dig", block, () => abortableDig(bot, block, signal));
  noteOwnBlock(bot, block.position, null);
  throwIfAborted(signal);
}

/**
 * Terrain code uses the same lease-bound placement primitive as construction.
 * Keeping this small adapter here makes it impossible for a terrain caller to
 * accidentally bypass the scheduler/policy boundary.
 */
export async function placeTerrainBlock(
  bot: Bot,
  reference: Parameters<Bot["placeBlock"]>[0],
  face: Parameters<Bot["placeBlock"]>[1],
  target: { x: number; y: number; z: number },
  blockName: string,
  signal?: AbortSignal,
): Promise<void> {
  await placeBlock(bot, reference, face, signal, target, blockName);
}

export async function tossItem(bot: Bot, type: number, metadata: number | null, count: number, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "drop");
  await bot.toss(type, metadata, count);
  throwIfAborted(signal);
}

/**
 * Toss junk (see `junkToShed`) when the inventory is nearly full, so a gather
 * or hunt has room for what it picks up. Returns the number of items dropped.
 */
export async function shedJunk(bot: Bot, protect: readonly string[] = [], signal?: AbortSignal): Promise<number> {
  const plan = junkToShed(bot.inventory.items(), bot.inventory.emptySlotCount(), protect);
  let dropped = 0;
  for (const [name, count] of Object.entries(plan)) {
    const id = bot.registry.itemsByName[name]?.id;
    if (id === undefined) continue;
    await tossItem(bot, id, null, count, signal);
    dropped += count;
  }
  return dropped;
}

/**
 * Fight `target` until it dies or despawns, or the fight is stopped
 * (`pvpStop`, a timeout wrapper, or the plugin losing sight of it).
 * `bot.pvp.attack` only *starts* the fight and resolves at once; awaiting it
 * alone made every caller see a live mob, give up and call stop, so the bot
 * never landed more than a swing.
 */
export async function pvpAttack(bot: Bot, target: Entity, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "combat", { x: target.position.x, y: target.position.y, z: target.position.z }, target.name ?? undefined);
  const fightSignal = signal;
  // mineflayer-pvp emits this on the bot but does not declare it.
  const pvpEvents = bot as unknown as NodeJS.EventEmitter;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown): void => {
      bot.off("entityGone", onGone);
      bot.off("entityDead", onDead);
      pvpEvents.off("stoppedAttacking", onStopped);
      fightSignal.removeEventListener("abort", onAbort);
      if (error === undefined) resolve(); else reject(error);
    };
    const onGone = (entity: Entity): void => { if (entity.id === target.id) finish(); };
    // The corpse stays in bot.entities through the death animation; record
    // the death so kill checks (isLiveMob, combatOutcomeObserved) see it.
    const onDead = (entity: Entity): void => {
      if (entity.id !== target.id) return;
      (entity as Entity & { health?: number }).health = 0;
      finish();
    };
    const onStopped = (): void => finish();
    const onAbort = (): void => finish(fightSignal.reason ?? new Error("combat aborted"));
    bot.on("entityGone", onGone);
    bot.on("entityDead", onDead);
    pvpEvents.on("stoppedAttacking", onStopped);
    fightSignal.addEventListener("abort", onAbort, { once: true });
    bot.pvp.attack(target).then(() => {
      if (bot.entities[target.id] === undefined) finish();
    }, finish);
  });
  throwIfAborted(signal);
}

export async function pvpStop(bot: Bot, signal?: AbortSignal): Promise<void> {
  requireWorldActionCleanupLease();
  // stop() clears pvp.target before awaiting path_stop (up to five seconds).
  // A second stop() then returns immediately, leaving a queued pathfinder
  // stop to cancel the next goto. Finish synchronously while we own movement.
  bot.pvp.forceStop();
  bot.pathfinder.stop();
  bot.pathfinder.setGoal(null); // consumes pathfinder's deferred stop flag
}

export async function cancelCollection(bot: Bot): Promise<void> {
  requireWorldActionCleanupLease();
  await cancelCollectTask(bot as unknown as Parameters<typeof cancelCollectTask>[0]);
}

/** Start a collectblock operation under the same lease/signal boundary as all other mutations. */
export async function collectBlockOperation(
  bot: Bot,
  blocks: Parameters<NonNullable<Bot["collectBlock"]>["collect"]>[0],
  options: { ignoreNoPath: boolean },
  signal?: AbortSignal,
): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "collection");
  // collectblock takes no signal; race it so a cancel settles the caller.
  await traced("collection", undefined, () => raceAbort(bot.collectBlock.collect(blocks, options), signal, { label: "collect", onStop: () => { void cancelCollectTask(bot as unknown as Parameters<typeof cancelCollectTask>[0]); } }));
  throwIfAborted(signal);
}

export type ContainerWindow = Chest | Dispenser;

/** Open a container while retaining the caller's lease and cancellation contract. */
/** Farthest a container can be opened from (eye to block centre). */
const CONTAINER_REACH = 5.5;

/** Eye-to-centre distance to a container block; 0 before the bot has a position. */
function containerReach(bot: Bot, block: Block): number {
  const eye = bot.entity?.position.offset(0, 1.62, 0);
  return eye === undefined ? 0 : eye.distanceTo(block.position.offset(0.5, 0.5, 0.5));
}

/** Whether `openContainer` would open `block` from where the bot stands now. */
export function containerInReach(bot: Bot, block: Block): boolean {
  return containerReach(bot, block) <= CONTAINER_REACH;
}

export async function openContainer(bot: Bot, block: Block, signal?: AbortSignal): Promise<ContainerWindow> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "container", blockPoint(block), block.name);
  // Out of reach, Mineflayer waits 20s for a window that never opens. Fail
  // fast so the caller can walk over (or report) instead.
  const reach = containerReach(bot, block);
  const window = await traced("container", block, async () => {
    if (reach > CONTAINER_REACH) throw new Error(`${block.name} is out of reach (${reach.toFixed(1)} blocks away)`);
    return bot.openContainer(block);
  });
  bindWindow(window, block);
  throwIfAborted(signal);
  return window;
}

/** Deposit through a container adapter; Mineflayer itself has no AbortSignal parameter. */
export async function deposit(window: ContainerWindow, itemType: number, metadata: number | null, count: number | null, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "container", windowPoint(window), windowBlockName(window));
  await window.deposit(itemType, metadata, count);
  throwIfAborted(signal);
}

/** Withdraw through a container adapter; Mineflayer itself has no AbortSignal parameter. */
export async function withdraw(window: ContainerWindow, itemType: number, metadata: number | null, count: number | null, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "container", windowPoint(window), windowBlockName(window));
  await window.withdraw(itemType, metadata, count);
  throwIfAborted(signal);
}

/** Close a container as lease-owned cleanup, including after the lease signal aborts. */
export async function closeWindow(window: { close: () => Promise<void> }): Promise<void> {
  requireWorldActionCleanupLease();
  await window.close();
}

/** Execute a window click through the same lease and cancellation boundary. */
export async function clickWindow<T>(window: { click: (...args: any[]) => Promise<T> }, args: any[], signal?: AbortSignal): Promise<T> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "window");
  const result = await window.click(...args);
  throwIfAborted(signal);
  return result;
}

/** Open a furnace through the uniform window boundary. */
export async function openFurnace(bot: Bot, block: Block, signal?: AbortSignal): Promise<Furnace> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "smelt", blockPoint(block), block.name);
  const window = await traced("smelt", block, () => bot.openFurnace(block));
  bindWindow(window, block);
  throwIfAborted(signal);
  return window;
}

/** Furnace fuel/input/output adapters retain signal checks around plugin calls. */
export async function putFuel(window: Furnace, itemType: number, metadata: number | null, count: number, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "smelt", windowPoint(window), windowBlockName(window));
  await window.putFuel(itemType, metadata, count);
  throwIfAborted(signal);
}

export async function putInput(window: Furnace, itemType: number, metadata: number | null, count: number, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "smelt", windowPoint(window), windowBlockName(window));
  await window.putInput(itemType, metadata, count);
  throwIfAborted(signal);
}

export async function takeOutput(window: Furnace, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "smelt", windowPoint(window), windowBlockName(window));
  await window.takeOutput();
  throwIfAborted(signal);
}

export async function takeInput(window: Furnace, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "smelt", windowPoint(window), windowBlockName(window));
  await window.takeInput();
  throwIfAborted(signal);
}

/** Close a furnace as lease-owned cleanup, including after the lease signal aborts. */
export async function closeFurnace(window: Furnace): Promise<void> {
  requireWorldActionCleanupLease();
  await window.close();
}

export async function sleepAt(bot: Bot, bed: Parameters<Bot["sleep"]>[0], signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "sleep");
  await bot.sleep(bed);
  throwIfAborted(signal);
}

export async function wakeBot(bot: Bot, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "sleep");
  await bot.wake();
  throwIfAborted(signal);
}

export async function eatFood(bot: Bot, food: string, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "eat");
  await bot.autoEat.eat({ food });
  throwIfAborted(signal);
}

export async function cancelEating(bot: Bot, signal?: AbortSignal): Promise<void> {
  requireWorldActionCleanupLease();
  await bot.autoEat.cancelEat();
}

export async function equipAllArmor(bot: Bot, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "equipment");
  await bot.armorManager.equipAll();
  throwIfAborted(signal);
}

/** Crafting adapter: recipe-window mutation stays behind the lease boundary. */
export async function craftRecipe(bot: Bot, recipe: Recipe, times: number, table?: Block, signal?: AbortSignal): Promise<void> {
  const lease = requireWorldActionLease(signal); signal ??= lease.signal;
  beforeMutation(lease, "craft", table ? { x: table.position.x, y: table.position.y, z: table.position.z } : undefined, table?.name);
  await bot.craft(recipe, times, table);
  throwIfAborted(signal);
}

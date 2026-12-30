import assert from "node:assert/strict";
import { test } from "node:test";
import { atGuardedSite, floodedSite } from "./death-recovery.js";

test("a guarded death site is left when the bot is already in it, waited out from afar", () => {
  // Deaths 533, 534 (2026-12-10): a resumed recovery waited in the cave at
  // -35,3,-88 among skeletons and a creeper.
  const site = { x: -35.5, y: 3, z: -88.3 };
  assert.equal(atGuardedSite({ x: -34, y: 3, z: -91 }, site), true);
  assert.equal(atGuardedSite({ x: 24, y: 66, z: -43 }, site), false, "from home it waits");
  assert.equal(atGuardedSite({ x: -35, y: 40, z: -88 }, site), false, "far above it waits");
  assert.equal(atGuardedSite(null, site), false);
});

test("a flooded death site is not gone back to", () => {
  // Deaths 544, 545 (2026-12-11): water at the head, lava beside, at 51,47,-90.
  const cave = (x: number, y: number, z: number) => (x === 50 && y === 47 && z === -90 ? "lava" : y >= 48 ? "water" : y === 47 ? "air" : "stone");
  assert.match(floodedSite(cave, { x: 51.2, y: 47, z: -89.2 }) ?? "", /water at 51,48,-90/);
  const lavaOnly = (x: number, y: number, z: number) => (x === 53 && y === 47 && z === -90 ? "lava" : y >= 47 ? "air" : "stone");
  assert.match(floodedSite(lavaOnly, { x: 51.5, y: 47, z: -89.5 }) ?? "", /lava/);
  const dry = (_x: number, y: number) => (y >= 47 ? "air" : "stone");
  assert.equal(floodedSite(dry, { x: 51.5, y: 47, z: -89.5 }), null);
  assert.equal(floodedSite(() => null, { x: 0, y: 0, z: 0 }), null, "an unloaded site is not judged");
});

test("full inventory equips carried armor or stacks drops before stopping, and reports partial recovery", async () => {
  const { DeathRecoveryRunner } = await import("./death-recovery.js");
  const { WorldActionExecutor } = await import("../agent/world-actions.js");
  const { EventBus } = await import("../events/bus.js");
  const { default: pino } = await import("pino");
  const { Vec3 } = await import("vec3");

  const items: Array<{ name: string; count: number; stackSize: number }> = [
    { name: "iron_chestplate", count: 1, stackSize: 1 },
    { name: "cobblestone", count: 10, stackSize: 64 },
  ];
  let emptySlots = 0;
  let equipCalls = 0;
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    health: 20,
    food: 20,
    game: { dimension: "overworld" },
    time: { isDay: true },
    inventory: {
      items: () => items,
      emptySlotCount: () => emptySlots,
      slots: [],
    },
    armorManager: {
      equipAll: async () => {
        equipCalls += 1;
        // Simulate equipping chestplate freeing one slot only when called.
        const idx = items.findIndex((i) => i.name === "iron_chestplate");
        if (idx >= 0) items.splice(idx, 1);
      },
    },
    entities: {
      1: { id: 1, name: "item", position: new Vec3(0.2, 64, 0), isValid: true, getDroppedItem: () => ({ name: "cobblestone", count: 5 }) },
      2: { id: 2, name: "item", position: new Vec3(1.5, 64, 0), isValid: true, getDroppedItem: () => ({ name: "dirt", count: 1 }) },
    },
    blockAt: () => ({ name: "air", boundingBox: "empty" }),
    pathfinder: { setMovements: () => undefined, setGoal: () => undefined, stop: () => undefined, isMoving: () => false },
    on: () => undefined,
    removeListener: () => undefined,
    off: () => undefined,
  } as any;

  const deathRecord = {
    id: 42,
    dimension: "overworld",
    x: 0,
    y: 64,
    z: 0,
    createdAt: new Date().toISOString(),
    recovered: false,
    recoveryFailedReason: null,
    recoverySkippedReason: null,
    inventory: { cobblestone: 5, dirt: 1 },
  };
  const manager = new DeathRecoveryRunner({
    bot,
    state: { worldId: "test-world", home: { x: 0, y: 64, z: 0, dimension: "overworld" }, addEvent: () => undefined } as any,
    bus: new EventBus(),
    deaths: { get: () => deathRecord, list: () => [], markRecovered: () => undefined, markFailed: () => undefined } as any,
    skills: { record: () => undefined } as any,
    storage: { list: () => [] } as any,
    config: {} as any,
    logger: pino({ level: "silent" }),
  });

  // Override tryPickup so cobblestone succeeds and diamond is not reached/blocked by inventory_full.
  (manager as any).tryPickup = async (_bot: unknown, drop: { getDroppedItem: () => { name: string } }) => {
    const name = drop.getDroppedItem().name;
    if (name === "cobblestone") {
      items[0]!.count += 5;
      return "cobblestone";
    }
    return null;
  };
  (manager as any).returnHome = async () => true;
  (manager as any).ensureEssentialEquipment = async () => false;

  const executor = new WorldActionExecutor();
  const res = await executor.run("test-death-recovery", new AbortController().signal, async (lease) =>
    manager.run({ deathId: 42, dimension: "overworld", x: 0, y: 64, z: 0 }, { signal: lease.signal, cancelled: false, checkpoint: () => true }),
  );

  assert.equal(equipCalls, 1, "equipCarriedArmor should be attempted once when inventory is full");
  assert.equal(res.ok, false);
  assert.equal(res.data?.failureReason, "inventory_full");
  assert.equal(res.data?.pickedUp.cobblestone, 1, "stackable drop should still be picked up when inventory is full");
  assert.match(res.message ?? "", /^Partially recovered 1 items \(inventory_full\)$/);
});

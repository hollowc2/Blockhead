import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import type { HomeLocation } from "../minecraft/movement.js";
import {
  BASE_INTERIOR_RADIUS,
  BASE_WALL_HEIGHT,
  baseLayoutFor,
  displacedBaseAt,
  displacedBaseOffset,
  DOOR_PLANK_COST,
  freeChestSlotSpot,
  isPlacementWithinReach,
  measureStructure,
  stationSlotSpot,
  simpleStructureCells,
  simpleStructureDecorations,
  simpleStructureDoorCells,
  type BaseLayout,
  BaseBuilderRunner,
  bodyOverlapsCell,
  ownFillUnderfoot,
  placementStandSpots,
} from "./base.js";
import type { Blueprint } from "../building/compiler.js";

/**
 * The centralized stockpile base: placement must be deterministic and
 * collision-free even though every skill shares the blueprint. These tests
 * pin the layout math — wall/roof/door cells, the chest-slot row (spaced so
 * chests never merge into a double chest), the station slots, and the
 * reachability order that lets each block lean on an already-placed one.
 * The Minecraft placement mechanics are exercised live.
 */

const HOME: HomeLocation = { x: 10.5, y: 64, z: 20.5, dimension: "overworld" };
/** The floored home column (10, 64, 20), which all layout positions use. */
const CX = 10;
const CZ = 20;
const FY = 64;

test("an unsupported doorway budgets a floor block in addition to the door", () => {
  const map = airWorld();
  const lower = layout().doorCells[0]!;
  map[`${lower.x},${lower.y - 1},${lower.z}`] = "air";
  const before = measureStructure(stubBot(map), layout());
  assert.equal(before.doorSupportMissing, true);
  assert.equal(before.planksNeeded, before.missingWalls + before.missingRoof + 7);
});

test("starter doorway verifies its floor before placing either door half", async () => {
  const { placeStarterDoor } = await import("./base.js");
  const lower = new Vec3(65, 100, 54);
  const map = new Map<string, string>([["65,98,54", "birch_planks"]]);
  const placed: string[] = [];
  const bot = {
    entity: { position: new Vec3(65.6, 100, 56.5) },
    inventory: { items: () => [{ name: "oak_planks", count: 6 }] },
    blockAt: (at: Vec3) => ({ position: at, name: map.get(at.toString()) ?? "air", boundingBox: map.has(at.toString()) ? "block" : "empty" }),
  } as unknown as Bot;
  // Vec3.toString is the map key throughout this isolated interaction fixture.
  map.clear();
  map.set(lower.offset(0, -2, 0).toString(), "birch_planks");
  const result = await placeStarterDoor(bot, { name: "oak_door" } as never, lower, new Set(), undefined, pino({ level: "silent" }), {
    travel: async () => ({ status: "already_there" }),
    place: async (_bot, item, at) => {
      placed.push(item.name);
      map.set(at.toString(), item.name);
      if (item.name === "oak_door") map.set(at.offset(0, 1, 0).toString(), item.name);
      return bot.blockAt(at);
    },
  });
  assert.equal(result.block?.name, "oak_door");
  assert.deepEqual(placed, ["oak_planks", "oak_door"]);
});

test("failed doorway approaches never send a placement", async () => {
  const { placeStarterDoor } = await import("./base.js");
  let placements = 0;
  const bot = { blockAt: () => ({ name: "air" }), entity: null } as unknown as Bot;
  const result = await placeStarterDoor(bot, { name: "oak_door" } as never, new Vec3(65, 100, 54), new Set(), undefined, pino({ level: "silent" }), {
    travel: async () => ({ status: "timed_out" }),
    place: async () => { placements++; return null; },
  });
  assert.equal(result.block, null);
  assert.equal(placements, 0);
  assert.match(result.reason ?? "", /timed_out/);
});

test("doorway approaches use supported floors and exclude a pose occluded by neighboring masonry", async () => {
  const { doorwayApproaches } = await import("./base.js");
  const lower = new Vec3(65, 100, 54);
  const blocks = new Map<string, string>();
  blocks.set(new Vec3(65, 98, 54).toString(), "birch_planks");
  blocks.set(new Vec3(64, 100, 55).toString(), "cobblestone");
  for (let z = 55; z <= 57; z++) blocks.set(new Vec3(63, 99, z).toString(), "stone");
  for (let x = 64; x <= 66; x++) for (let z = 56; z <= 57; z++) blocks.set(new Vec3(x, 99, z).toString(), "stone");
  const bot = {
    entity: { position: new Vec3(63.5, 100, 55.5) },
    blockAt: (at: Vec3) => ({ position: at.floored(), name: blocks.get(at.floored().toString()) ?? "air", boundingBox: blocks.has(at.floored().toString()) ? "block" : "empty" }),
  } as unknown as Bot;
  const approaches = doorwayApproaches(bot, lower);
  assert.ok(approaches.length > 0);
  assert.ok(!approaches.some(at => at.equals(new Vec3(63.5, 100, 55.5))), "neighboring masonry obstructs the initial pose");
  assert.ok(!approaches.some(at => at.equals(new Vec3(65.5, 100, 55.5))), "the former exact destination has no floor");
  for (const at of approaches) assert.equal(bot.blockAt(at.offset(0, -1, 0))?.boundingBox, "block");
});

test("a bounded doorway descent preserves the health floor and normal movement limits", async () => {
  const { doorwayDropLimit } = await import("../minecraft/movement.js");
  assert.equal(doorwayDropLimit(13), 3, "hurt bots retain the usual limit");
  for (const health of [14, 15, 16, 20]) {
    const floorDepth = doorwayDropLimit(health);
    const damage = Math.max(0, floorDepth - 1 - 3);
    assert.ok(health - damage >= 14);
    assert.ok(floorDepth <= 5, "only a small home-entrance descent is allowed");
  }
});

function layout(): BaseLayout {
  return baseLayoutFor(HOME);
}

/** A stub bot whose world map marks specific cells; everything else unloaded. */
function stubBot(map: Record<string, "air" | "solid" | "planks" | "chest" | "oak_door">): Bot {
  const key = (v: Vec3): string => `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
  return {
    blockAt: (v: Vec3): Block | null => {
      switch (map[key(v)]) {
        case undefined:
          return null;
        case "air":
          return { name: "air", boundingBox: "empty" } as Block;
        case "oak_door":
          return { name: "oak_door", boundingBox: "block" } as Block;
        case "planks":
          return { name: "oak_planks", boundingBox: "block" } as Block;
        default:
          return { name: "stone", boundingBox: "block" } as Block;
      }
    },
  } as unknown as Bot;
}

const airWorld = (): Record<string, "air" | "solid" | "planks" | "chest" | "oak_door"> => {
  const world: Record<string, "air" | "solid" | "planks" | "chest" | "oak_door"> = {};
  const l = layout();
  // Mark every layout cell itself as air first; the below-solid pass must
  // not clobber a layout cell (top wall cells sit directly above bottom
  // wall cells).
  const cells = [...l.wallCells, ...l.roofCells, ...l.doorCells, ...l.chestSlots, l.tableSlot, l.furnaceSlot];
  const asKey = (cell: { x: number; y: number; z: number }): string => `${cell.x},${cell.y},${cell.z}`;
  const cellSet = new Set(cells.map(asKey));
  for (const cell of cells) world[asKey(cell)] = "air";
  for (const cell of cells) {
    const below = `${cell.x},${cell.y - 1},${cell.z}`;
    if (!cellSet.has(below)) world[below] = "solid";
  }
  // Headroom over each chest slot, as in the real shed (a lid under a block
  // cannot open).
  for (const slot of l.chestSlots) world[`${slot.x},${slot.y + 1},${slot.z}`] = "air";
  return world;
};

test("layout is anchored on the floored home column and sized by the constants", () => {
  const l = layout();
  assert.equal(l.floorY, FY);
  // Interior pad is (2 * INTERIOR_RADIUS + 1)^2; the wall ring sits one block
  // outside it, two layers high, minus the 2-cell door gap.
  const extent = BASE_INTERIOR_RADIUS + 1;
  const ringCellsPerLayer = (2 * extent + 1) ** 2 - (2 * BASE_INTERIOR_RADIUS + 1) ** 2;
  assert.equal(l.wallCells.length, ringCellsPerLayer * BASE_WALL_HEIGHT - 2);
  assert.equal(l.wallCells.length, 46);
  assert.equal(l.roofCells.length, (2 * extent + 1) ** 2);
  assert.equal(l.roofCells.length, 49);
  assert.equal(l.doorCells.length, 2);
});

test("walls stand on the ground and top walls stand on bottom walls", () => {
  const l = layout();
  assert.ok(l.wallCells.every((cell) => cell.y === FY || cell.y === FY + 1));
  for (const cell of l.wallCells.filter((c) => c.y === FY + 1)) {
    assert.ok(
      l.wallCells.some((w) => w.equals(cell.offset(0, -1, 0))),
      `top wall ${cell} has no bottom wall below`,
    );
  }
});

test("the door gap is the front face center, excluded from the walls", () => {
  const l = layout();
  const [lower, upper] = l.doorCells;
  assert.deepEqual(lower, new Vec3(CX, FY, CZ + 3));
  assert.deepEqual(upper, new Vec3(CX, FY + 1, CZ + 3));
  assert.ok(!l.wallCells.some((cell) => cell.equals(lower!)));
  assert.ok(!l.wallCells.some((cell) => cell.equals(upper!)));
  // The gap sits in the front wall (only +Z cells at the door column).
  assert.ok(l.wallCells.every((cell) => !(cell.x === CX && cell.z === CZ + 3)));
});

test("every roof cell has support: a wall top below or an earlier-placed neighbor", () => {
  const l = layout();
  const isWall = (v: Vec3): boolean => l.wallCells.some((w) => w.equals(v));
  const earlier: Vec3[] = [];
  for (const cell of l.roofCells) {
    const onWallTop = isWall(cell.offset(0, -1, 0));
    const leansOnEarlier = earlier.some((e) => e.distanceTo(cell) === 1);
    assert.ok(onWallTop || leansOnEarlier, `roof cell ${cell} has no support`);
    earlier.push(cell);
  }
  // The ring goes first: every inner cell leans on a ring cell or an earlier
  // inner cell, so placement never depends on a not-yet-placed neighbor.
  const ring = l.roofCells.slice(0, 24);
  assert.ok(ring.every((c) => Math.max(Math.abs(c.x - CX), Math.abs(c.z - CZ)) === 3));
  // Every ring cell leans on a wall top except the one directly over the
  // door gap (the gap has no wall); that one leans on its earlier ring
  // neighbor (-1, z) already placed by the ring's west-to-east order.
  const overDoor = ring.find((c) => c.x === CX && c.z === CZ + 3)!;
  assert.ok(ring.every((c) => c === overDoor || isWall(c.offset(0, -1, 0))));
  assert.ok(ring.some((c) => c.x === CX - 1 && c.z === CZ + 3 && c.y === overDoor.y));
  const inner = l.roofCells.slice(24);
  assert.equal(inner.length, 25);
  assert.ok(inner.every((c) => Math.max(Math.abs(c.x - CX), Math.abs(c.z - CZ)) <= BASE_INTERIOR_RADIUS));
});

test("chest slots form a centered back-wall row, never orthogonally adjacent", () => {
  const l = layout();
  assert.deepEqual(
    l.chestSlots,
    [
      new Vec3(CX, FY, CZ - 2),
      new Vec3(CX - 2, FY, CZ - 2),
      new Vec3(CX + 2, FY, CZ - 2),
    ],
    "center slot first, then the two outer slots",
  );
  // Adjacent chest cells would merge into a double chest; spaced 2 apart is
  // the invariant that keeps every chest a single registry row.
  for (let i = 0; i < l.chestSlots.length; i++) {
    for (let j = i + 1; j < l.chestSlots.length; j++) {
      assert.notEqual(l.chestSlots[i]!.distanceTo(l.chestSlots[j]!), 1);
    }
  }
  assert.ok(l.chestSlots.every((s) => Math.abs(s.z - CZ) === BASE_INTERIOR_RADIUS));
});

test("station slots are inside the pad, distinct from every other slot", () => {
  const l = layout();
  assert.deepEqual(l.tableSlot, new Vec3(CX - 1, FY, CZ + 1));
  assert.deepEqual(l.furnaceSlot, new Vec3(CX + 1, FY, CZ + 1));
  const all = [...l.chestSlots, ...l.doorCells, l.tableSlot, l.furnaceSlot];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      assert.ok(!all[i]!.equals(all[j]!), `duplicate slot ${all[i]}`);
    }
  }
});

test("measurement: a virgin pad needs 46 wall + 49 roof + 6 door = 101 planks", () => {
  const m = measureStructure(stubBot(airWorld()), layout());
  assert.equal(m.missingWalls, 46);
  assert.equal(m.missingRoof, 49);
  assert.equal(m.doorMissing, true);
  assert.equal(m.blocked, 0);
  assert.equal(m.planksNeeded, 46 + 49 + DOOR_PLANK_COST);
  assert.equal(m.planksNeeded, 101);
  assert.equal(m.needsWork, true);
});

test("measurement: a complete shell needs no work", () => {
  const world = airWorld();
  const l = layout();
  for (const cell of l.wallCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  for (const cell of l.roofCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  world[`${l.doorCells[0]!.x},${l.doorCells[0]!.y},${l.doorCells[0]!.z}`] = "oak_door";
  world[`${l.doorCells[1]!.x},${l.doorCells[1]!.y},${l.doorCells[1]!.z}`] = "oak_door";
  const m = measureStructure(stubBot(world), l);
  assert.equal(m.missingWalls, 0);
  assert.equal(m.missingRoof, 0);
  assert.equal(m.doorMissing, false);
  assert.equal(m.planksNeeded, 0);
  assert.equal(m.needsWork, false);
});

test("measurement: a partial build counts only what is still air", () => {
  const world = airWorld();
  const l = layout();
  // The whole bottom wall layer is up; roof, top wall, and door are not.
  for (const cell of l.wallCells.filter((c) => c.y === FY)) {
    world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  }
  const m = measureStructure(stubBot(world), l);
  assert.equal(m.missingWalls, 23);
  assert.equal(m.missingRoof, 49);
  assert.equal(m.planksNeeded, 23 + 49 + DOOR_PLANK_COST);
});

test("measurement detects wrong non-air materials instead of treating them as complete", () => {
  const world = airWorld();
  const l = layout();
  for (const cell of l.wallCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  for (const cell of l.roofCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  world[`${l.doorCells[0]!.x},${l.doorCells[0]!.y},${l.doorCells[0]!.z}`] = "oak_door";
  world[`${l.doorCells[1]!.x},${l.doorCells[1]!.y},${l.doorCells[1]!.z}`] = "oak_door";
  world[`${l.wallCells[0]!.x},${l.wallCells[0]!.y},${l.wallCells[0]!.z}`] = "chest";
  const m = measureStructure(stubBot(world), l);
  assert.equal(m.missingWalls, 0);
  assert.equal(m.missingRoof, 0);
  assert.equal(m.doorMissing, false);
  assert.equal(m.blocked, 1);
  assert.equal(m.needsWork, true);
});

test("freeChestSlotSpot fills center first, then the outer slots, then none", () => {
  // All free: the center slot wins.
  const first = freeChestSlotSpot(stubBot(airWorld()), HOME);
  assert.deepEqual(first!.position, new Vec3(CX, FY, CZ - 2));
  // Center occupied by an existing chest: the left outer slot.
  const world = airWorld();
  world[`${CX},${FY},${CZ - 2}`] = "chest";
  const second = freeChestSlotSpot(stubBot(world), HOME);
  assert.deepEqual(second!.position, new Vec3(CX - 2, FY, CZ - 2));
  // Only the right slot free.
  world[`${CX - 2},${FY},${CZ - 2}`] = "chest";
  const third = freeChestSlotSpot(stubBot(world), HOME);
  assert.deepEqual(third!.position, new Vec3(CX + 2, FY, CZ - 2));
  // Everything occupied: null (callers fall back to scatter).
  world[`${CX + 2},${FY},${CZ - 2}`] = "chest";
  assert.equal(freeChestSlotSpot(stubBot(world), HOME), null);
});

test("stationSlotSpot returns a slot only when its cell is air with solid floor", () => {
  const table = stationSlotSpot(stubBot(airWorld()), HOME, "crafting_table");
  assert.deepEqual(table!.position, new Vec3(CX - 1, FY, CZ + 1));
  const furnace = stationSlotSpot(stubBot(airWorld()), HOME, "furnace");
  assert.deepEqual(furnace!.position, new Vec3(CX + 1, FY, CZ + 1));

  const world = airWorld();
  world[`${CX - 1},${FY},${CZ + 1}`] = "solid"; // occupied table slot
  assert.equal(stationSlotSpot(stubBot(world), HOME, "crafting_table"), null);
  assert.notEqual(stationSlotSpot(stubBot(world), HOME, "furnace"), null);

  const occupyingBot = stubBot(airWorld());
  (occupyingBot as unknown as Bot).entity = { position: new Vec3(CX - 1, FY, CZ + 1) } as never;
  assert.equal(stationSlotSpot(occupyingBot, HOME, "crafting_table"), null);
});

test("simple structure blueprints are bounded and deterministic", () => {
  const origin = { x: 0, y: 64, z: 0, dimension: "overworld" };
  const wall = simpleStructureCells({ shape: "wall", width: 5, height: 3, length: 1, material: "planks", anchor: "current", origin });
  assert.equal(wall.length, 15);
  assert.deepEqual(wall[0], new Vec3(0, 64, 0));
  assert.deepEqual(wall.at(-1), new Vec3(4, 66, 0));

  const pyramid = simpleStructureCells({ shape: "pyramid", width: 15, height: 8, length: 15, material: "planks", anchor: "owner", origin });
  assert.ok(pyramid.length > 0);
  assert.ok(pyramid.every((cell) => cell.y >= 64 && cell.y <= 71));
  assert.throws(
    () => simpleStructureCells({ shape: "pyramid", width: 15, height: 9, length: 15, material: "planks", anchor: "owner", origin }),
    /height 9 exceeds 8/,
  );
  assert.throws(
    () => simpleStructureCells({ shape: "room", width: 16, height: 3, length: 4, material: "planks", anchor: "home", origin }),
    /width\/length 1-15/,
  );
});

test("room blueprints reserve a two-block centered doorway", () => {
  const origin = { x: 0, y: 64, z: 0, dimension: "overworld" };
  const spec = { shape: "room" as const, width: 7, height: 4, length: 7, material: "planks" as const, anchor: "current" as const, origin };
  assert.deepEqual(simpleStructureDoorCells(spec), [new Vec3(3, 64, 6), new Vec3(3, 65, 6)]);
  const cells = simpleStructureCells(spec);
  assert.ok(!cells.some((cell) => cell.equals(new Vec3(3, 64, 6)) || cell.equals(new Vec3(3, 65, 6))));
  assert.equal(cells.length + simpleStructureDoorCells(spec).length, 145);
});

test("house decorations are bounded, colorful, and avoid the doorway", () => {
  const origin = { x: 0, y: 64, z: 0, dimension: "overworld" };
  const spec = { shape: "room" as const, width: 7, height: 4, length: 7, material: "planks" as const, anchor: "current" as const, origin };
  const decorations = simpleStructureDecorations(spec);
  assert.ok(decorations.some((item) => item.itemNames.includes("glass_pane")));
  assert.ok(decorations.some((item) => item.itemNames.includes("torch")));
  assert.ok(decorations.some((item) => item.itemNames.includes("red_bed")));
  assert.ok(decorations.some((item) => item.itemNames.includes("magenta_carpet")));
  assert.ok(!decorations.some((item) => item.position.equals(new Vec3(3, 64, 6))));
});

test("placement reach is checked from the bot eye to the reference face", () => {
  const bot = { entity: { position: new Vec3(0, 64, 0) } } as unknown as Bot;
  const reference = { position: new Vec3(0, 64, 0) } as Block;
  assert.equal(isPlacementWithinReach(bot, reference, new Vec3(0, 1, 0)), true);
  const distant = { position: new Vec3(0, 64, 6) } as Block;
  assert.equal(isPlacementWithinReach(bot, distant, new Vec3(0, 1, 0)), false);
});

function designTestRunner(world: Record<string, string>): BaseBuilderRunner {
  const key = (v: Vec3): string => `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: "overworld" },
    blockAt: (v: Vec3) => {
      const name = world[key(v)];
      return name === undefined ? null : { name, position: v, boundingBox: name === "air" ? "empty" : "block" } as Block;
    },
    inventory: { items: () => [{ name: "stone", count: 1 }] },
  } as unknown as Bot;
  const runner = Object.create(BaseBuilderRunner.prototype) as BaseBuilderRunner;
  const mutable = runner as unknown as { opts: { bot: Bot; config: { building?: object }; state: object }; travelToSimpleAnchor: () => Promise<{ status: "already_there" }> };
  mutable.opts = { bot, config: {}, state: {} };
  mutable.travelToSimpleAnchor = async () => ({ status: "already_there" });
  return runner;
}

test("design verification checks an exact range and reports corrupted cells", () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [
      { id: "op-0", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true },
      { id: "op-1", x: 1, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true },
      { id: "op-2", x: 2, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true },
    ],
    estimates: { blocks: 3, materials: { stone: 3 } },
    footprint: { width: 3, depth: 1, height: 1 },
  };
  const runner = designTestRunner({ "0,64,0": "stone", "1,64,0": "dirt", "2,64,0": "stone" });
  const result = runner.verifyDesignOperations(blueprint, 0, 2);
  assert.deepEqual(result, {
    operationStart: 0,
    operationEnd: 2,
    inspected: 2,
    verified: 1,
    mismatches: [{ operationId: "op-1", expected: "stone", actual: "dirt" }],
  });
});

test("design slices stop at their operation budget and resume from the checkpoint cursor", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [0, 1, 2].map((x) => ({ id: `op-${x}`, x, y: 0, z: 0, material: "stone", phase: "structural_shell" as const, replaceExisting: false, structural: true })),
    estimates: { blocks: 3, materials: { stone: 3 } },
    footprint: { width: 3, depth: 1, height: 1 },
  };
  const runner = designTestRunner({ "0,64,0": "stone", "1,64,0": "stone", "2,64,0": "stone" });
  const first = await runner.runDesignSlice(blueprint, { phaseId: "phase-1", operationStart: 0, operationEnd: 3, maxOperations: 2 });
  assert.equal(first.status, "partial");
  assert.equal(first.data?.currentOperationIndex, 2);
  assert.equal(first.data?.remaining, 1);
  const resumed = await runner.runDesignSlice(blueprint, {
    phaseId: "phase-1",
    operationStart: 0,
    operationEnd: 3,
    resumeState: {
      interruptions: 0,
      operationStart: 0,
      operationEnd: 3,
      currentOperationIndex: first.data!.currentOperationIndex,
      inspected: first.data!.inspected,
      verified: first.data!.verified,
      placed: first.data!.placed,
    },
  });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.data?.verified, 3);
  assert.equal(resumed.data?.remaining, 0);
});

test("an operation with no authoritative support is blocked, not reported as progress", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [{ id: "op-00450", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { stone: 1 } },
    footprint: { width: 1, depth: 1, height: 1 },
  };
  const runner = designTestRunner({ "0,64,0": "air" });
  (runner as unknown as { placeSimpleTarget: () => Promise<boolean> }).placeSimpleTarget = async () => false;
  const result = await runner.runDesignSlice(blueprint, { phaseId: "phase-unsupported", operationStart: 0, operationEnd: 1 });

  assert.equal(result.status, "blocked");
  assert.equal(result.errorCode, "UNSUPPORTED_OPERATION");
  assert.equal(result.retryable, false);
  assert.equal(result.data?.firstUnresolvedOperationId, "op-00450");
  assert.equal(result.data?.currentOperationIndex, 0, "the unresolved operation remains resumable");
  assert.equal(result.data?.verified, 0, "an unplaced block is never counted as verified");
});

test("a frozen op-00450 installs deferred door supports bottom-up without claiming them as verified", async () => {
  const world: Record<string, string> = { "0,61,0": "stone", "0,62,0": "air", "0,63,0": "air", "0,64,0": "air" };
  const blueprint: Blueprint = {
    origin: { x: 0, y: 62, z: 0, dimension: "overworld" },
    operations: [
      { id: "op-00450", x: 0, y: 2, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true },
      { id: "op-door-lower", x: 0, y: 0, z: 0, material: "oak_door", phase: "doors_windows", replaceExisting: true, structural: false },
      { id: "op-door-upper", x: 0, y: 1, z: 0, material: "oak_door", phase: "doors_windows", replaceExisting: true, structural: false },
    ],
    estimates: { blocks: 3, materials: { stone: 1, oak_door: 2 } },
    footprint: { width: 1, depth: 1, height: 3 },
    compilerVersion: "1.0.0",
  };
  const runner = designTestRunner(world);
  (runner as unknown as { placeSimpleTarget: (cell: Vec3) => Promise<boolean> }).placeSimpleTarget = async (cell) => {
    const below = `${cell.x},${cell.y - 1},${cell.z}`;
    if (world[below] === undefined || world[below] === "air") return false;
    world[`${cell.x},${cell.y},${cell.z}`] = "stone";
    return true;
  };
  const result = await runner.runDesignSlice(blueprint, { phaseId: "structural_shell-010", operationStart: 0, operationEnd: 1 });

  assert.equal(result.status, "completed");
  assert.equal(result.data?.verified, 1, "only op-00450 is verified");
  assert.equal(world["0,62,0"], "stone");
  assert.equal(world["0,63,0"], "stone");
  assert.equal(world["0,64,0"], "stone");
});

test("final verification observes only the last operation at a replaced coordinate", () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [
      { id: "wall", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true },
      { id: "door", x: 0, y: 0, z: 0, material: "oak_door", phase: "doors_windows", replaceExisting: true, structural: false },
    ],
    estimates: { blocks: 2, materials: { stone: 1, oak_door: 1 } },
    footprint: { width: 1, depth: 1, height: 1 },
  };
  const result = designTestRunner({ "0,64,0": "oak_door" }).verifyDesignOperations(blueprint);
  assert.deepEqual(result, { operationStart: 0, operationEnd: 2, inspected: 1, verified: 1, mismatches: [] });
});

test("the door is made from the plank species carried", async () => {
  // 2026-10-05 10:10-10:17: 15 birch planks in hand, an oak door asked for,
  // "missing ingredients for 'oak_door'" on every build_base run.
  const { doorForPlanks } = await import("./base.js");
  assert.equal(doorForPlanks([{ name: "birch_planks", count: 15 }, { name: "wheat_seeds", count: 40 }]), "birch_door");
  assert.equal(doorForPlanks([{ name: "oak_planks", count: 2 }, { name: "spruce_planks", count: 7 }]), "spruce_door");
  assert.equal(doorForPlanks([]), "oak_door");
});

test("a foreign block in the door gap is blocked, not a door to build", () => {
  // 2026-10-05: a plank in the lower door cell (65,96,54) kept build_base
  // re-running every cooldown for a door it could never place.
  const world = airWorld();
  const l = layout();
  for (const cell of l.wallCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  for (const cell of l.roofCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  world[`${l.doorCells[0]!.x},${l.doorCells[0]!.y},${l.doorCells[0]!.z}`] = "solid";
  const m = measureStructure(stubBot(world), l);
  assert.equal(m.doorMissing, false);
  assert.equal(m.blocked, 1);
  assert.equal(m.planksNeeded, 0, "nothing placeable left");
});

test("a trunk in a development building is felled; an owner's build stays blocked by it", async () => {
  // Most development sites are forest (2026-10-05); the owner's house
  // blocked on a birch log (2026-10-04) and must keep refusing to cut logs.
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [{ id: "op-0", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { stone: 1 } },
    footprint: { width: 1, depth: 1, height: 1 },
  };
  const run = async (clearTrees: boolean) => {
    const world: Record<string, string> = { "0,63,0": "stone", "0,64,0": "birch_log" };
    const runner = designTestRunner(world);
    const felled: string[] = [];
    const internals = runner as unknown as {
      clearNaturalCell: (cell: Vec3, clearable: (name: string) => boolean) => Promise<boolean>;
      placeSimpleTarget: (cell: Vec3) => Promise<boolean>;
    };
    internals.clearNaturalCell = async (cell, clearable) => {
      if (!clearable(world[`${cell.x},${cell.y},${cell.z}`]!)) return false;
      felled.push(world[`${cell.x},${cell.y},${cell.z}`]!);
      world[`${cell.x},${cell.y},${cell.z}`] = "air";
      return true;
    };
    internals.placeSimpleTarget = async (cell) => { world[`${cell.x},${cell.y},${cell.z}`] = "stone"; return true; };
    const result = await runner.runDesignSlice(blueprint, { phaseId: "phase-trunk", operationStart: 0, operationEnd: 1, clearTrees });
    return { result, felled };
  };
  const owner = await run(false);
  assert.equal(owner.result.status, "blocked");
  assert.match(owner.result.message ?? "", /birch_log/);
  assert.deepEqual(owner.felled, []);
  const village = await run(true);
  assert.notEqual(village.result.status, "blocked");
  assert.deepEqual(village.felled, ["birch_log"]);
});

test("a development building takes up a torch or leftover scaffolding on its site; an owner's build does not", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [{ id: "op-0", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { stone: 1 } },
    footprint: { width: 1, depth: 1, height: 1 },
  };
  for (const [clearTrees, obstacle] of [[false, "torch"], [true, "torch"], [false, "cobblestone"], [true, "cobblestone"]] as const) {
    const world: Record<string, string> = { "0,63,0": "stone", "0,64,0": obstacle };
    const runner = designTestRunner(world);
    const internals = runner as unknown as { clearNaturalCell: (cell: Vec3, clearable: (name: string) => boolean) => Promise<boolean>; placeSimpleTarget: (cell: Vec3) => Promise<boolean> };
    internals.clearNaturalCell = async (cell, clearable) => {
      if (!clearable(world[`${cell.x},${cell.y},${cell.z}`]!)) return false;
      world[`${cell.x},${cell.y},${cell.z}`] = "air";
      return true;
    };
    internals.placeSimpleTarget = async (cell) => { world[`${cell.x},${cell.y},${cell.z}`] = "stone"; return true; };
    const result = await runner.runDesignSlice(blueprint, { phaseId: "phase-torch", operationStart: 0, operationEnd: 1, clearTrees });
    if (clearTrees) assert.notEqual(result.status, "blocked", obstacle);
    else assert.match(result.message ?? "", new RegExp(obstacle));
  }
});

test("a design slice starts from the site even when the exact anchor cannot be reached", async () => {
  // 17:41 (2026-10-05): on the windmill site, 3.8 blocks from an anchor it
  // could not step to, the slice blocked "could not reach design anchor".
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [{ id: "op-0", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { stone: 1 } },
    footprint: { width: 1, depth: 1, height: 1 },
  };
  const world: Record<string, string> = { "0,63,0": "stone", "0,64,0": "air" };
  const runner = designTestRunner(world);
  const internals = runner as unknown as { travelToSimpleAnchor: () => Promise<{ status: string }>; placeSimpleTarget: (cell: Vec3) => Promise<boolean> };
  internals.travelToSimpleAnchor = async () => ({ status: "failed" });
  internals.placeSimpleTarget = async (cell) => { world[`${cell.x},${cell.y},${cell.z}`] = "stone"; return true; };
  const result = await runner.runDesignSlice(blueprint, { phaseId: "phase-anchor", operationStart: 0, operationEnd: 1 });
  assert.doesNotMatch(result.message ?? "", /design anchor/);
});

test("clearing leftover scaffolding uses the own-build dig the protected region allows", async () => {
  // 20:06 (2026-10-05): a plain dig of the cobblestone scaffold in the third
  // cottage's roof was refused inside the protected home region.
  const { withWorldActionLease } = await import("../agent/world-actions.js");
  const world: Record<string, string> = { "0,64,0": "cobblestone", "1,64,0": "dirt" };
  const runner = designTestRunner(world);
  const bot = (runner as unknown as { opts: { bot: Record<string, unknown> } }).opts.bot;
  bot.dig = async (block: { position: Vec3 }) => { world[`${block.position.x},${block.position.y},${block.position.z}`] = "air"; };
  bot.stopDigging = () => undefined;
  bot.heldItem = null;
  const internals = runner as unknown as { reachCell: () => Promise<boolean>; clearNaturalCell: (cell: Vec3, clearable: (name: string) => boolean) => Promise<boolean> };
  internals.reachCell = async () => true;
  const mutations: Array<{ blockName?: string; ownBuildReplacement?: boolean }> = [];
  await withWorldActionLease({ owner: "slice", signal: new AbortController().signal, acknowledged: Promise.resolve(), beforeMutation: (m) => { if (m.action === "dig") mutations.push({ blockName: m.blockName, ownBuildReplacement: m.ownBuildReplacement }); } }, async () => {
    await internals.clearNaturalCell(new Vec3(0, 64, 0), () => true);
    await internals.clearNaturalCell(new Vec3(1, 64, 0), () => true);
  });
  assert.deepEqual(mutations.map((m) => [m.blockName, m.ownBuildReplacement === true]), [["cobblestone", true], ["dirt", false]]);
});

test("a base shell cell out of reach is walked to before it is placed", async () => {
  // 2026-10-06 05:34, 06:00: a repair placed a ground-level wall cell from the
  // base roof, 7 blocks away; the server ignored it and the repair failed.
  const runner = designTestRunner({ "0,63,8": "stone", "0,64,8": "air" });
  const moves: string[] = [];
  const internals = runner as unknown as { moveWithinSimpleBuildReach: (cell: Vec3) => Promise<{ ok: boolean }>; placeShellCell: (item: object, cell: Vec3, placed: ReadonlySet<string>) => Promise<unknown>; stopRequested: boolean };
  internals.moveWithinSimpleBuildReach = async (cell) => { moves.push(`${cell.x},${cell.y},${cell.z}`); return { ok: true }; };
  internals.stopRequested = true;
  await internals.placeShellCell({ name: "oak_planks" }, new Vec3(0, 64, 8), new Set());
  assert.deepEqual(moves, ["0,64,8"]);
});

/**
 * Production 2026-11-17..23, home (22,63,-40): two cobblestones the
 * pathfinder pillared into the home column lifted the bot to feet y=64, its
 * head filled the last roof cell (22,65,-40), and every way out was a
 * four-block drop. Cells here are relative: home floor y=0, roof y=2.
 */
function roofOverHeadWorld(underfoot: string): { bot: Bot; roof: Vec3; support: { reference: Block; face: Vec3 } } {
  const world: Record<string, string> = {};
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
    world[`${x},-2,${z}`] = "stone";
    world[`${x},-1,${z}`] = "stone";
    world[`${x},0,${z}`] = "oak_planks";
    world[`${x},1,${z}`] = "oak_planks";
    world[`${x},2,${z}`] = "oak_planks";
    world[`${x},3,${z}`] = "air";
  }
  world["0,-1,0"] = "cobblestone";
  world["0,0,0"] = underfoot;
  world["0,1,0"] = "air";
  world["0,2,0"] = "air";
  const bot = {
    entity: { position: new Vec3(0.588, 1, 0.5) },
    blockAt: (v: Vec3) => {
      const name = world[`${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`];
      return name === undefined ? null : { name, position: v.floored(), boundingBox: name === "air" ? "empty" : "block" } as Block;
    },
  } as unknown as Bot;
  return { bot, roof: new Vec3(0, 2, 0), support: { reference: bot.blockAt(new Vec3(1, 2, 0))!, face: new Vec3(-1, 0, 0) } };
}

test("the bot's own head in a roof cell is detected as occupying it", () => {
  assert.equal(bodyOverlapsCell(new Vec3(22.588, 64, -39.5), new Vec3(22, 65, -40)), true);
  assert.equal(bodyOverlapsCell(new Vec3(22.588, 63, -39.5), new Vec3(22, 65, -40)), false, "one block lower the head clears the roof");
  assert.equal(bodyOverlapsCell(new Vec3(24.5, 64, -39.5), new Vec3(22, 65, -40)), false);
});

test("stand spots never overlap the target and keep its reference in reach", () => {
  const { bot, roof, support } = roofOverHeadWorld("cobblestone");
  // Walled in by a solid shell: nowhere to walk to.
  assert.deepEqual(placementStandSpots(bot, roof, support), []);
  const open = roofOverHeadWorld("cobblestone");
  const blockAt = open.bot.blockAt.bind(open.bot);
  (open.bot as unknown as { blockAt: (v: Vec3) => Block | null }).blockAt = (v: Vec3) => {
    const f = v.floored();
    // An open interior cell two blocks east, standing on the floor.
    if (f.x === 2 && f.z === 0 && (f.y === 0 || f.y === 1)) return { name: "air", position: f, boundingBox: "empty" } as Block;
    return blockAt(v);
  };
  const spots = placementStandSpots(open.bot, roof, support);
  assert.deepEqual(spots.map((s) => `${s.x},${s.y},${s.z}`), ["2.5,0,0.5"]);
  for (const spot of spots) assert.equal(bodyOverlapsCell(spot, roof), false);
});

test("the bot drops off its own fill out of a roof cell, never off the base's planks", () => {
  const own = roofOverHeadWorld("cobblestone");
  assert.equal(ownFillUnderfoot(own.bot, own.roof, own.support)?.name, "cobblestone");
  const planks = roofOverHeadWorld("oak_planks");
  assert.equal(ownFillUnderfoot(planks.bot, planks.roof, planks.support), null, "a plank underfoot is the owner's build, not fill");
  // Straddling two columns, digging one block would not drop the bot.
  (own.bot.entity as { position: Vec3 }).position = new Vec3(0.9, 1, 0.5);
  assert.equal(ownFillUnderfoot(own.bot, own.roof, own.support), null);
});

test("a base shell cell the bot stands in is stepped out of before it is placed", async () => {
  const runner = designTestRunner({});
  const steps: string[] = [];
  const internals = runner as unknown as {
    moveWithinSimpleBuildReach: () => Promise<{ ok: boolean; status: string; destination: null }>;
    stepOutOfCell: (cell: Vec3) => Promise<void>;
    placeShellCell: (item: object, cell: Vec3, placed: ReadonlySet<string>) => Promise<unknown>;
    stopRequested: boolean;
  };
  internals.moveWithinSimpleBuildReach = async () => ({ ok: true, status: "already_there", destination: null });
  internals.stepOutOfCell = async (cell) => { steps.push(`${cell.x},${cell.y},${cell.z}`); internals.stopRequested = true; };
  internals.stopRequested = false;
  assert.equal(await internals.placeShellCell({ name: "oak_planks" }, new Vec3(22, 65, -40), new Set()), null);
  assert.deepEqual(steps, ["22,65,-40"]);
});

test("owner room blocker explains ambiguous log ownership and preserves the operation cursor", async () => {
  const blueprint: Blueprint = {
    origin: { x: 63, y: 96, z: 53, dimension: "overworld" },
    operations: [{ id: "op-00085", x: 5, y: 3, z: 0, material: "oak_planks", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { oak_planks: 1 } }, footprint: { width: 7, height: 4, depth: 7 },
  };
  const world = { "68,99,53": "birch_log" };
  const result = await designTestRunner(world).runDesignSlice(blueprint, { phaseId: "obstruction-regression", operationStart: 0, operationEnd: 1 });
  assert.equal(result.errorCode, "OBSTRUCTION");
  assert.match(result.message!, /68,99,53.*overworld.*op-00085.*oak_planks.*ownership is ambiguous.*not authorized/);
  assert.equal(result.data?.currentOperationIndex, 0);
  assert.equal(result.data?.verified, 0);
  assert.equal(world["68,99,53"], "birch_log");
});

test("resumption refuses a changed completed prefix and preserves an installed fixture", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [0, 1].map(x => ({ id: `op-${x}`, x, y: 0, z: 0, material: "stone", phase: "structural_shell" as const, replaceExisting: false, structural: true })),
    estimates: { blocks: 2, materials: { stone: 2 } }, footprint: { width: 2, height: 1, depth: 1 },
  };
  const world = { "0,64,0": "crafting_table", "1,64,0": "air" };
  const runner = designTestRunner(world);
  const result = await runner.runDesignSlice(blueprint, { phaseId: "obstruction-regression", operationStart: 0, operationEnd: 2, resumeState: {
    operationStart: 0, operationEnd: 2, currentOperationIndex: 1, verified: 1, placed: 1, interruptions: 0,
  } });
  assert.equal(result.errorCode, "PROJECT_WORLD_CHANGED");
  assert.match(result.message!, /op-0.*crafting_table.*preserve fixtures/);
  assert.equal(result.data?.currentOperationIndex, 1);
  assert.equal(result.data?.placed, 1);
  assert.deepEqual(world, { "0,64,0": "crafting_table", "1,64,0": "air" });
});

test("fixture blockers remain protected even when tree clearance is enabled", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [{ id: "op-0", x: 0, y: 0, z: 0, material: "stone", phase: "structural_shell", replaceExisting: false, structural: true }],
    estimates: { blocks: 1, materials: { stone: 1 } }, footprint: { width: 1, height: 1, depth: 1 },
  };
  const world = { "0,64,0": "chest" };
  const result = await designTestRunner(world).runDesignSlice(blueprint, { phaseId: "obstruction-regression", operationStart: 0, operationEnd: 1, clearTrees: true });
  assert.equal(result.errorCode, "OBSTRUCTION");
  assert.match(result.message!, /protected fixture: preserve it/);
  assert.equal(world["0,64,0"], "chest");
});

test("replacement cannot claim a foreign block merely because another blueprint cell uses its material", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [
      { id: "ours", x: 0, y: 0, z: 0, material: "cobblestone", phase: "structural_shell", replaceExisting: false, structural: true },
      { id: "foreign", x: 1, y: 0, z: 0, material: "oak_door", phase: "structural_shell", replaceExisting: true, structural: false },
    ], estimates: { blocks: 2, materials: { cobblestone: 1, oak_door: 1 } }, footprint: { width: 2, height: 1, depth: 1 },
  };
  const world = { "0,64,0": "cobblestone", "1,64,0": "cobblestone" };
  const runner = designTestRunner(world);
  (runner as unknown as { reachCell: () => Promise<boolean> }).reachCell = async () => { assert.fail("must not attempt to dig a foreign cell"); };
  const result = await runner.runDesignSlice(blueprint, { phaseId: "obstruction-regression", operationStart: 0, operationEnd: 2 });
  assert.equal(result.errorCode, "OBSTRUCTION");
  assert.equal(result.data?.currentOperationIndex, 1);
  assert.equal(world["1,64,0"], "cobblestone");
});

test("a home-Y shift does not start a second base shell", () => {
  const built = baseLayoutFor({ dimension: "overworld", x: 65, y: 100, z: 51 });
  const planks = new Set([...built.wallCells, ...built.roofCells].map((cell) => `${cell.x},${cell.y},${cell.z}`));
  const bot = {
    blockAt: (at: Vec3) => {
      const name = planks.has(`${at.x},${at.y},${at.z}`) ? "oak_planks" : at.y === 99 || at.y <= 96 ? "dirt" : "air";
      return { position: at, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as never;
  assert.equal(displacedBaseOffset(bot, { dimension: "overworld", x: 65, y: 100, z: 51 }), null, "the base itself is not displaced");
  assert.equal(displacedBaseOffset(bot, { dimension: "overworld", x: 65, y: 103, z: 51 }), -3);
  assert.equal(displacedBaseOffset(bot, { dimension: "overworld", x: 65, y: 97, z: 51 }), 3, "the crawlspace below is not a building site");
  assert.deepEqual(displacedBaseAt(bot, { dimension: "overworld", x: 67, y: 101, z: 53 }), { dx: -2, dy: -1, dz: -2 }, "horizontal + vertical shift finds the existing base");
});

test("an upstairs slice approaches its pending storey instead of the home floor, including after resuming", async () => {
  const blueprint: Blueprint = {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [6, 9].map((y, x) => ({ id: `op-${x}`, x, y, z: 0, material: "stone", phase: "structural_shell" as const, replaceExisting: false, structural: true })),
    estimates: { blocks: 2, materials: { stone: 2 } },
    footprint: { width: 2, depth: 1, height: 10 },
  };
  const runner = designTestRunner({ "0,70,0": "stone", "1,73,0": "stone" });
  const approaches: Vec3[] = [];
  (runner as unknown as { travelToSimpleAnchor: (at: Vec3) => Promise<{ status: "already_there" }> }).travelToSimpleAnchor = async (at) => {
    approaches.push(at);
    return { status: "already_there" };
  };
  const first = await runner.runDesignSlice(blueprint, { phaseId: "upper", operationStart: 0, operationEnd: 2, maxOperations: 1 });
  assert.equal(first.data?.currentOperationIndex, 1);
  const last = await runner.runDesignSlice(blueprint, { phaseId: "upper", operationStart: 0, operationEnd: 2, resumeState: { ...first.data, operationStart: 0, operationEnd: 2 } });
  assert.equal(last.status, "completed");
  assert.deepEqual(approaches, [new Vec3(-2, 70, -2), new Vec3(-2, 73, -2)]);
});

test("a shed short of planks explains the logs still missing", async () => {
  const { BaseBuilderRunner } = await import("./base.js");
  const runner = new BaseBuilderRunner({
    bot: { entity: null, inventory: { items: () => [{ name: "oak_planks", count: 4 }] } }, config: {}, logger: pino({ level: "silent" }),
  } as unknown as ConstructorParameters<typeof BaseBuilderRunner>[0]);
  const internal = runner as unknown as {
    failShortOfPlanks: (data: object, planksNeeded: number, code: string, reason: string) => { message?: string; data?: { blocker?: unknown } };
  };
  const result = internal.failShortOfPlanks({}, 28, "RESOURCE_NOT_FOUND", "no trees within 64 blocks");
  assert.equal(result.message, "no trees within 64 blocks");
  assert.deepEqual(result.data?.blocker, { need: { item: "planks", count: 24 }, missing: [{ item: "log", count: 6, via: "gather" }], canFix: true, reason: "no trees within 64 blocks" });
});

test("an interior roof cell can be placed from on top of a placed neighbour", async () => {
  // 2026-12-14: the windmill's roof at 489,72,373 had only air below it, 4
  // blocks over the floor; every retry walked to the cell below and failed.
  const { simpleBuildApproaches } = await import("./base.js");
  const solid = new Set(["489,72,372"]); // a roof cell already placed next to the target
  const bot = { blockAt: (p: { x: number; y: number; z: number }) => ({ boundingBox: solid.has(`${p.x},${p.y},${p.z}`) ? "block" : "empty" }) } as never;
  const approaches = simpleBuildApproaches(bot, { x: 489, y: 72, z: 373 });
  assert.deepEqual(approaches[0], { x: 489, y: 71, z: 373 }, "below first, as before");
  assert.ok(approaches.some((a) => a.x === 489 && a.y === 73 && a.z === 372), JSON.stringify(approaches));
});

test("measurement: a dug-out floor counts its open cells and budgets planks for them", () => {
  const world = airWorld();
  const l = layout();
  assert.equal(l.floorCells.length, (2 * BASE_INTERIOR_RADIUS + 1) ** 2);
  assert.ok(l.floorCells.every((c) => c.y === FY - 1), "the floor sits one under the pad");
  assert.ok(l.floorCells[0]!.z > l.floorCells.at(-1)!.z, "the doorway side is laid first");
  for (const cell of l.wallCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  for (const cell of l.roofCells) world[`${cell.x},${cell.y},${cell.z}`] = "planks";
  for (const cell of l.doorCells) world[`${cell.x},${cell.y},${cell.z}`] = "oak_door";
  for (const cell of l.floorCells) world[`${cell.x},${cell.y},${cell.z}`] = "solid";
  assert.equal(measureStructure(stubBot(world), l).needsWork, false);
  // 2026-12-19: home floated over a pit; three floor cells gone.
  for (const cell of l.floorCells.slice(0, 3)) world[`${cell.x},${cell.y},${cell.z}`] = "air";
  const m = measureStructure(stubBot(world), l);
  assert.equal(m.missingFloor, 3);
  assert.equal(m.planksNeeded, 3);
  assert.equal(m.needsWork, true);
});

test("a door turned across its doorway is found, and doors are placed from in line", async () => {
  // 2026-12-20: the house door in an east-west wall was placed from the
  // side, facing east; opened, it shut the bot in its house.
  const { doorTurned, doorwayAxis, doorwayApproaches } = await import("./base.js");
  const { Vec3: V } = await import("vec3");
  const lower = new V(499, 71, 343);
  const blocks = new Map<string, { name: string; facing?: string }>([
    ["498,71,343", { name: "oak_planks" }], ["500,71,343", { name: "oak_planks" }],
    ["498,72,343", { name: "oak_planks" }], ["500,72,343", { name: "oak_planks" }],
  ]);
  const bot = (doorFacing: string | null) => ({
    entity: { position: new V(499.5, 71, 346.5) },
    blockAt: (at: InstanceType<typeof V>) => {
      const p = at.floored(); const k = `${p.x},${p.y},${p.z}`;
      if (doorFacing !== null && p.x === 499 && p.z === 343 && (p.y === 71 || p.y === 72)) return { position: p, name: "oak_door", boundingBox: "block", getProperties: () => ({ facing: doorFacing }) } as unknown as Block;
      const b = blocks.get(k);
      if (b !== undefined) return { position: p, name: b.name, boundingBox: "block", getProperties: () => ({}) } as unknown as Block;
      return { position: p, name: p.y <= 70 ? "dirt" : "air", boundingBox: p.y <= 70 ? "block" : "empty", getProperties: () => ({}) } as unknown as Block;
    },
  }) as unknown as Bot;
  assert.equal(doorwayAxis(bot(null), lower), "z");
  assert.equal(doorTurned(bot("east"), lower), true);
  assert.equal(doorTurned(bot("north"), lower), false);
  const spots = doorwayApproaches(bot(null), lower);
  assert.ok(spots.length > 0);
  assert.ok(spots.every((s) => Math.floor(s.x) === 499), `in line with the doorway: ${spots.map(String).join(" ")}`);
});

test("simpleBuildApproaches adds nearby standable cells capped at 6 while keeping below first", async () => {
  const { simpleBuildApproaches } = await import("./base.js");
  // Floor at y=71 across a small area around target (523, 74, 323), open air directly below.
  const solid = new Set(["521,71,323", "522,71,323", "524,71,323", "523,71,321", "523,71,325", "525,71,325", "522,71,322", "524,71,324"]);
  const bot = { blockAt: (p: { x: number; y: number; z: number }) => ({ boundingBox: solid.has(`${p.x},${p.y},${p.z}`) ? "block" : "empty" }) } as never;
  const approaches = simpleBuildApproaches(bot, { x: 523, y: 74, z: 323 });
  assert.deepEqual(approaches[0], { x: 523, y: 73, z: 323 });
  assert.ok(approaches.length > 1 && approaches.length <= 6, `expected 2..6 approaches, got ${approaches.length}`);
  assert.ok(approaches.some((a) => a.y === 72), "should include nearby standable cells at y-2");
});

test("placeSimpleTarget places when already within survival reach even without travel", async () => {
  const { BaseBuilderRunner } = await import("./base.js");
  const { WorldActionExecutor } = await import("../agent/world-actions.js");
  const { Vec3: V } = await import("vec3");
  const blocks = new Map<string, string>([["10,63,10", "oak_planks"]]);
  const blockAt = (at: InstanceType<typeof V>) => {
    const p = at.floored();
    const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? "air";
    return { position: p, name, boundingBox: name === "air" ? "empty" : "block" } as unknown as Block;
  };
  const bot = {
    entity: { position: new V(10.5, 64, 12.5), onGround: true },
    game: { gameMode: "survival", dimension: "overworld" },
    inventory: { items: () => [{ name: "oak_planks", count: 8, slot: 36 }], slots: [], hotbarStart: 36 },
    quickBarSlot: 0,
    heldItem: { name: "oak_planks", count: 8 },
    equip: async () => undefined,
    lookAt: async () => undefined,
    placeBlock: async () => { blocks.set("10,64,10", "oak_planks"); },
    blockAt,
  } as unknown as Bot;
  const runner = new BaseBuilderRunner({ bot, config: {}, logger: pino({ level: "silent" }) } as unknown as ConstructorParameters<typeof BaseBuilderRunner>[0]);
  let travelCalls = 0;
  (runner as unknown as { moveWithinSimpleBuildReach: () => Promise<{ ok: boolean; status: string; destination: null }> }).moveWithinSimpleBuildReach = async () => {
    travelCalls += 1;
    return { ok: false, status: "failed", destination: null };
  };
  const placed = await new WorldActionExecutor().run("test-place-in-reach", new AbortController().signal, async (lease) => {
    const internal = runner as unknown as {
      signals: unknown;
      stopRequested: boolean;
      placeSimpleTarget(cell: InstanceType<typeof V>, item: import("prismarine-item").Item, door: boolean, placed: ReadonlySet<string>): Promise<boolean>;
    };
    internal.signals = { signal: lease.signal, cancelled: false, checkpoint: () => true };
    internal.stopRequested = false;
    return internal.placeSimpleTarget(new V(10, 64, 10), { name: "oak_planks", count: 8, slot: 36 } as import("prismarine-item").Item, false, new Set(["10,63,10"]));
  });
  assert.equal(placed, true);
  assert.equal(travelCalls, 0, "should skip travel on attempt 0 when already within placement reach");
});

test("placeFillBlock returns false cleanly without placing when stock is gone or still out of reach", async () => {
  const { placeFillBlock } = await import("./base.js");
  const { WorldActionExecutor } = await import("../agent/world-actions.js");
  let placeCalls = 0;
  const blocks = new Map<string, string>([["10,63,10", "cobblestone"], ["12,63,10", "cobblestone"]]);
  const blockAt = (at: Vec3) => {
    const p = at.floored();
    const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? "air";
    return { position: p, name, boundingBox: name === "air" ? "empty" : "block" } as unknown as Block;
  };
  let carried: Array<{ name: string; count: number; slot: number }> = [];
  const bot = {
    entity: { position: new Vec3(20.5, 64, 10.5), onGround: true },
    game: { gameMode: "survival", dimension: "overworld" },
    inventory: { items: () => carried },
    blockAt,
    placeBlock: async () => { placeCalls += 1; },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => {} },
    on: () => {}, removeListener: () => {}, off: () => {},
  } as unknown as Bot;
  const item = { name: "cobblestone", count: 4, slot: 36 } as import("prismarine-item").Item;

  // Empty inventory returns false without calling placeBlock.
  assert.equal(await placeFillBlock(bot, item, new Vec3(10, 64, 10), pino({ level: "silent" })), false);
  assert.equal(placeCalls, 0);

  // Stock present, but travel leaves bot out of reach (at x=20.5 vs cell x=10).
  carried = [{ name: "cobblestone", count: 4, slot: 36 }];
  const reached = await new WorldActionExecutor().run("test-place-fill-out-of-reach", new AbortController().signal, (lease) =>
    placeFillBlock(bot, item, new Vec3(10, 64, 10), pino({ level: "silent" }), lease.signal));
  assert.equal(reached, false);
  assert.equal(placeCalls, 0);
});

test("placeFillBlock prefers pit rim stand spots above the fill cell while default maxRise excludes them", async () => {
  const { placeFillBlock } = await import("./base.js");
  const { WorldActionExecutor } = await import("../agent/world-actions.js");
  const { default: minecraftData } = await import("minecraft-data");
  const target = new Vec3(10, 66, 10);
  const blockAt = (at: Vec3) => {
    const f = at.floored();
    // Pit floor at y=65 (so solid at y=65); rim at x=11, z=10, y=68 (solid at y=67).
    const isSolid = f.y <= 65 || (f.x >= 11 && f.y <= 67);
    const name = isSolid ? "cobblestone" : "air";
    return { position: f, name, boundingBox: isSolid ? "block" : "empty" } as unknown as Block;
  };
  const pos = new Vec3(10.5, 66, 12.5);
  const support = { reference: blockAt(new Vec3(10, 65, 10))!, face: new Vec3(0, 1, 0) };
  const visited: Vec3[] = [];
  const bot = {
    entity: { position: pos, onGround: true },
    game: { gameMode: "survival", dimension: "overworld" },
    registry: minecraftData("1.21.4"),
    inventory: { items: () => [{ name: "cobblestone", count: 4, slot: 36 }], slots: [], hotbarStart: 36 },
    quickBarSlot: 0,
    heldItem: { name: "cobblestone", count: 4 },
    equip: async () => undefined,
    lookAt: async () => undefined,
    placeBlock: async () => undefined,
    blockAt,
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number }) => {
        visited.push(new Vec3(goal.x, goal.y, goal.z));
        pos.set(goal.x + 0.5, goal.y, goal.z + 0.5);
      },
    },
    on: () => {}, removeListener: () => {}, off: () => {},
  } as unknown as Bot;
  const defaultSpots = placementStandSpots(bot, target, support);
  const rimSpots = placementStandSpots(bot, target, support, 2);
  assert.equal(defaultSpots.some((s) => s.y > target.y), false, "default maxRise=0 excludes rim cells above target");
  assert.ok(rimSpots.some((s) => s.y === 68 && s.x === 11.5), "maxRise=2 includes rim cell above target");

  // Starting just out of reach on the far side of the pit, placeFillBlock picks a y=68 rim spot first.
  pos.set(14.5, 68, 10.5);
  await new WorldActionExecutor().run("test-place-fill-rim", new AbortController().signal, (lease) =>
    placeFillBlock(bot, { name: "cobblestone", count: 4, slot: 36 } as import("prismarine-item").Item, target, pino({ level: "silent" }), lease.signal));
  assert.ok(visited.length >= 1, "expected travel to a stand spot");
  assert.equal(visited[0]!.y, 68, "first travel destination should be the rim above the fill cell, not the pit floor");
});

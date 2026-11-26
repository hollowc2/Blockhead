import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { BaseBuilderRunner } from "./base.js";
import type { Blueprint } from "../building/compiler.js";

function blueprint(): Blueprint {
  return {
    origin: { x: 0, y: 64, z: 0, dimension: "overworld" },
    operations: [
      { id: "shell-lower", x: 0, y: 0, z: 0, material: "cobblestone", phase: "structural_shell", structural: true, replaceExisting: false },
      { id: "shell-upper", x: 0, y: 1, z: 0, material: "cobblestone", phase: "structural_shell", structural: true, replaceExisting: false },
      { id: "wall", x: 1, y: 0, z: 0, material: "cobblestone", phase: "structural_shell", structural: true, replaceExisting: false },
      { id: "door-lower", x: 0, y: 0, z: 0, material: "oak_door", phase: "doors_windows", structural: false, replaceExisting: true },
      { id: "door-upper", x: 0, y: 1, z: 0, material: "oak_door", phase: "doors_windows", structural: false, replaceExisting: true },
    ],
    estimates: { blocks: 5, materials: { cobblestone: 3, oak_door: 2 } },
    footprint: { width: 2, depth: 1, height: 2 },
  };
}

function harness(lower = "air", upper = "air") {
  const world: Record<string, string | undefined> = { "0,63,0": "stone", "0,64,0": lower, "0,65,0": upper, "1,64,0": "cobblestone" };
  let doors = 1;
  const bot = {
    entity: { position: new Vec3(-2, 64, -2) }, game: { dimension: "overworld", gameMode: "survival" },
    inventory: { items: () => doors > 0 ? [{ name: "oak_door", count: doors }] : [] },
    blockAt: (at: Vec3) => {
      const name = world[`${at.x},${at.y},${at.z}`];
      return name === undefined ? null : { name, position: at, boundingBox: name === "air" ? "empty" : "block" } as Block;
    },
  } as unknown as Bot;
  const runner = Object.create(BaseBuilderRunner.prototype) as BaseBuilderRunner;
  const internal = runner as unknown as {
    opts: object;
    travelToSimpleAnchor: () => Promise<{ status: "already_there" }>;
    placeSimpleTarget: (cell: Vec3) => Promise<boolean>;
  };
  internal.opts = { bot, config: {}, state: { home: null }, logger: pino({ level: "silent" }) };
  internal.travelToSimpleAnchor = async () => ({ status: "already_there" });
  const placements: Vec3[] = [];
  internal.placeSimpleTarget = async (cell) => {
    placements.push(cell);
    doors--;
    world["0,64,0"] = "oak_door";
    world["0,65,0"] = "oak_door";
    return true;
  };
  return { runner, internal, world, placements, emptyInventory: () => { doors = 0; } };
}

test("door resume accepts only owned pending transitions, while exact verification remains strict", async () => {
  for (const [lower, upper] of [["cobblestone", "cobblestone"], ["air", "air"], ["oak_door", "oak_door"], ["oak_door", "air"], ["air", "cobblestone"]]) {
    const h = harness(lower, upper);
    const bp = blueprint();
    const result = await h.runner.runDesignSlice(bp, { phaseId: "doors", operationStart: 3, operationEnd: 5, maxOperations: 0 });
    assert.equal(result.status, "partial", `${lower}/${upper}: allowed to resume at the budget boundary`);
    assert.equal(result.errorCode, undefined);
    assert.equal(result.data?.currentOperationIndex, 3);
    assert.equal(result.data?.verified, 0, "permitted transition is not newly verified door work");
    const strict = h.runner.verifyDesignOperations(bp, 0, 3);
    assert.equal(strict.verified, lower === "cobblestone" && upper === "cobblestone" ? 3 : lower === "air" && upper === "cobblestone" ? 2 : 1);
    if (lower === "air") assert.ok(h.runner.verifyDesignOperations(bp).mismatches.some((m) => m.operationId === "door-lower"));
  }
});

test("resume never exempts fixtures, unloaded cells, unrelated walls, or replacements outside the current slice", async () => {
  for (const mode of ["door-fixture", "wall-fixture", "unloaded", "not-replacement", "not-owned", "future-slice"]) {
    const h = harness();
    const bp = blueprint();
    if (mode === "door-fixture") h.world["0,64,0"] = "chest";
    if (mode === "wall-fixture") h.world["1,64,0"] = "crafting_table";
    if (mode === "unloaded") delete h.world["0,64,0"];
    if (mode === "not-replacement") bp.operations[3]!.replaceExisting = false;
    if (mode === "not-owned") bp.operations[0]!.structural = false;
    const before = { ...h.world };
    const result = await h.runner.runDesignSlice(bp, { phaseId: "doors", operationStart: 3, operationEnd: mode === "future-slice" ? 3 : 5 });
    assert.equal(result.errorCode, "PROJECT_WORLD_CHANGED", mode);
    assert.equal(result.retryable, false);
    assert.equal(result.data?.currentOperationIndex, 3);
    assert.equal(h.placements.length, 0);
    assert.deepEqual(h.world, before, "owner fixtures and unloaded cells are never mutated");
  }
});

test("an air doorway resumes, places one door, and verifies both blueprint operations", async () => {
  const h = harness();
  const result = await h.runner.runDesignSlice(blueprint(), { phaseId: "doors", operationStart: 3, operationEnd: 5 });
  assert.equal(result.status, "completed");
  assert.equal(result.data?.verified, 2);
  assert.equal(result.data?.currentOperationIndex, 5);
  assert.equal(result.data?.remaining, 0);
  assert.deepEqual(h.placements.map((at) => at.y), [64]);
});

test("an installed door resumes with no materials or additional placements", async () => {
  const h = harness("oak_door", "oak_door");
  h.emptyInventory();
  const result = await h.runner.runDesignSlice(blueprint(), { phaseId: "doors", operationStart: 3, operationEnd: 5 });
  assert.equal(result.status, "completed");
  assert.equal(result.data?.verified, 2);
  assert.deepEqual(h.placements, []);
});

test("a delayed upper-half update is observed before trying to place another door above the lower half", async () => {
  const h = harness("oak_door", "air");
  h.emptyInventory();
  h.internal.placeSimpleTarget = async () => assert.fail("the upper operation must observe the existing door, not place one");
  const timer = setTimeout(() => { h.world["0,65,0"] = "oak_door"; }, 20);
  try {
    const result = await h.runner.runDesignSlice(blueprint(), { phaseId: "doors", operationStart: 3, operationEnd: 5, resumeState: {
      operationStart: 3, operationEnd: 5, currentOperationIndex: 4, verified: 1, placed: 1, interruptions: 0,
    } });
    assert.equal(result.status, "completed");
    assert.equal(result.data?.verified, 2);
    assert.equal(result.data?.currentOperationIndex, 5);
  } finally { clearTimeout(timer); }
});

test("a missing upper half is never counted as completed from the lower door alone", async () => {
  const h = harness("oak_door", "air");
  h.internal.placeSimpleTarget = async () => assert.fail("do not stack a second door on an existing lower half");
  const result = await h.runner.runDesignSlice(blueprint(), { phaseId: "doors", operationStart: 3, operationEnd: 5 });
  assert.equal(result.status, "partial");
  assert.equal(result.errorCode, "PLACEMENT_FAILED");
  assert.equal(result.retryable, true);
  assert.equal(result.data?.verified, 1);
  assert.equal(result.data?.currentOperationIndex, 4);
});

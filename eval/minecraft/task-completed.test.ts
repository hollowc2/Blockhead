import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, type PredicateContext } from "./predicates.js";
import { parseMinecraftParts } from "./spec.js";
import { parseScenario } from "../harness/spec.js";

test("task_completed requires exactly the persisted completed status, alongside world checks", async () => {
  const ctx: PredicateContext = { command: async () => { throw new Error("task completion must not issue RCON commands"); }, player: "CobbleBob", origin: { x: 0, y: 0, z: 0 }, deathsObjective: "deaths", finalReason: null, snapshots: new Map() };
  for (const status of ["completed", "blocked", "failed", "cancelled", "active", "queued", null, undefined]) {
    assert.deepEqual(await evaluate({ task_completed: {} }, { ...ctx, finalTaskStatus: status }), { name: "task_completed", ok: status === "completed", observed: status ?? "none" });
  }
  const scenario = (success: string) => parseScenario(`id: task-check\norigin: test\nbudgets: { wall_seconds: 60 }\nsetup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } } }\ngoal: { task: { type: go_home } }\nsuccess: ${success}`);
  assert.doesNotThrow(() => parseMinecraftParts(scenario('[{ block_is: { x: 0, y: 0, z: 0, block: oak_door } }, { task_completed: {} }]')));
  for (const onlyRecord of ['[{ task_completed: {} }]', '[{ any_of: [{ task_completed: {} }, { final_reason_in: [world.] }] }]']) {
    assert.throws(() => parseMinecraftParts(scenario(onlyRecord)), /server-judged/);
  }
});

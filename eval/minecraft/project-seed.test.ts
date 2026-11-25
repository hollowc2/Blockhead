import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentProcess, rebaseSeedImports, type SeededProject } from "./agent.js";
import { setupWorld } from "./domain.js";
import { parseMinecraftParts, type ProjectSetup } from "./spec.js";
import { parseScenario } from "../harness/spec.js";
import { AppDatabase } from "../../src/memory/database.js";
import { BuildProjectsRepository } from "../../src/memory/build-projects.js";
import { TasksRepository } from "../../src/memory/tasks.js";
import { LocationsRepository } from "../../src/memory/locations.js";
import { BootstrapRepository } from "../../src/memory/bootstrap.js";
import { BootstrapStage } from "../../src/agent/bootstrap.js";
import { BuildProjectManager } from "../../src/agent/build-projects.js";
import { Scheduler } from "../../src/agent/scheduler.js";
import { EventBus } from "../../src/events/bus.js";
import { TaskStatus } from "../../src/agent/task.js";
import { compileBuildingDesign } from "../../src/building/compiler.js";
import { villageDesign } from "../../src/building/village.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOME = { x: 3000, y: -30, z: -20, dimension: "overworld" };
const PROJECT: ProjectSetup = { structure: "village:storage_shed", origin: { x: 3010, y: -30, z: 8 }, resume_phase: "doors_windows", source: "goal" };
const GOAL = { type: "build_project_slice", parameters: {}, source: "system", priority: 70, objective: "eval: resume shed" };
const LEGACY = { type: "go_home", parameters: {}, source: "system", priority: 70, objective: "eval: legacy" };

function parts(project = "", goal = "task: { type: build_project_slice }") {
  return parseMinecraftParts(parseScenario(`
id: project-test
origin: test
budgets: { wall_seconds: 60 }
setup:
  home: { x: 0, y: 0, z: -20 }
  bot: { spawn: { x: -2, y: 0, z: -2 } }
  ${project}
goal: { ${goal} }
success: [{ block_is: { x: 3, y: 0, z: 0, block: oak_door } }]
`));
}

function agent(runDir: string, agentRoot?: string) {
  return new AgentProcess({ root: ROOT, agentRoot, runDir, server: { host: "127.0.0.1", port: 27599, username: "CobbleBob", worldKey: "eval-project-test" }, owner: "EvalOwner", home: { ...HOME, protectedSize: 100 }, llmBaseUrl: null });
}

test("setup.project parses a production structure, relative origin and phase, defaulting to goal source", () => {
  const parsed = parts("project: { structure: village:storage_shed, origin: { x: 10, y: 0, z: 8 }, resume_phase: doors_windows }");
  assert.deepEqual(parsed.setup.project, { ...PROJECT, origin: { x: 10, y: 0, z: 8 } });
  assert.equal(parts("project: { structure: village:watchtower, origin: { x: 0, y: 0, z: 0 }, resume_phase: roof, source: user }").setup.project?.source, "user");
  for (const fields of ["structure: village:missing, resume_phase: doors_windows", "structure: village:storage_shed, resume_phase: doors_windows, source: system", "structure: village:storage_shed, resume_phase: nonexistent"]) {
    assert.throws(() => parts(`project: { origin: { x: 0, y: 0, z: 0 }, ${fields} }`), /setup: project\./);
  }
  const project = "project: { structure: village:storage_shed, origin: { x: 0, y: 0, z: 0 }, resume_phase: roof }";
  assert.throws(() => parts(project, 'chat: "build a shed"'), /requires goal.task.type/);
  assert.throws(() => parts(project, "task: { type: go_home }"), /requires goal.task.type/);
  assert.equal("project" in parts().setup, false, "legacy setup gains no serialized key");
});

test("the real seeder freezes the production shed and restores exactly one linked slice at the door phase", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "blockhead-project-seed-"));
  try {
    const process = agent(runDir);
    await process.prepare(GOAL, PROJECT);
    const output = JSON.parse(readFileSync(join(runDir, "seed-out.json"), "utf8"));
    const db = new AppDatabase(process.dbPath);
    try {
      const projects = new BuildProjectsRepository(db);
      const tasks = new TasksRepository(db);
      const project = projects.get(output.project.id)!;
      const phases = projects.getPhases(project.id);
      const pending = phases.find((phase) => phase.id === output.project.phaseId)!;
      const before = phases.filter((phase) => phase.ordinal < pending.ordinal);
      assert.ok(before.length >= 2, "test crosses shell chunks and roof");
      assert.ok(before.every((phase) => phase.status === "completed" && phase.verifiedOperations === phase.totalOperations));
      assert.equal(pending.label, "doors_windows-001");
      assert.equal(pending.status, "active");
      assert.equal(pending.verifiedOperations, 0);
      assert.equal(project.source, "goal");
      assert.equal(project.status, "active");
      assert.equal(project.currentPhaseId, pending.id);
      assert.equal(project.resumeState.currentOperationIndex, pending.operationStart);
      assert.equal(project.resumeState.lastVerifiedOperationId, project.blueprint.operations[pending.operationStart - 1]?.id);
      assert.deepEqual(project.resumeState.completedRanges, before.map((phase) => ({ start: phase.operationStart, end: phase.operationEnd })));
      assert.deepEqual(project.verificationState, { verifiedOperations: pending.operationStart, totalOperations: project.blueprint.operations.length, finalVerificationPassed: false });
      const blueprint = compileBuildingDesign(villageDesign("storage_shed"), { ...PROJECT.origin, dimension: "overworld" });
      assert.deepEqual(project.blueprint, blueprint, "freeze the agent's current compiler/design, never a harness copy");
      assert.deepEqual(output.project.operations, blueprint.operations);
      assert.deepEqual(process.project, output.project);
      assert.equal(output.project.operationStart, pending.operationStart);
      assert.equal(output.project.operationEnd, pending.operationEnd);
      const task = tasks.get(output.taskId)!;
      assert.equal(process.taskId, task.id);
      assert.equal(task.status, TaskStatus.QUEUED);
      assert.equal(task.type, "build_project_slice");
      assert.equal(task.projectId, project.id);
      assert.equal(task.projectPhaseId, pending.id);
      assert.equal(task.source, "goal", "the generated task retains production project source");
      assert.equal(task.executionPolicy, "resumable");
      assert.equal(task.workKey, `build-project:${project.id}:${pending.id}`);
      assert.deepEqual(task.parameters, { projectId: project.id, phaseId: pending.id, operationStart: pending.operationStart, operationEnd: pending.operationEnd, blueprintHash: project.blueprintHash });
      assert.deepEqual(task.resumeState, { operationStart: pending.operationStart, operationEnd: pending.operationEnd, currentOperationIndex: pending.operationStart, verified: 0, placed: 0, interruptions: 0 });
      const bus = new EventBus();
      const scheduler = new Scheduler({ bus, tasks });
      scheduler.loadFromPersistence();
      new BuildProjectManager(projects, scheduler, bus).rehydrate();
      assert.deepEqual(tasks.loadUnfinished().map((item) => item.id), [task.id]);
      assert.deepEqual(scheduler.queued.map((item) => item.id), [task.id], "rehydration must not replay the shell");
    } finally {
      db.close();
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("seeding the first chunk leaves future phases pending and honors user source", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "blockhead-project-first-"));
  try {
    const process = agent(runDir);
    await process.prepare(GOAL, { ...PROJECT, resume_phase: "structural_shell", source: "user" });
    const db = new AppDatabase(process.dbPath);
    try {
      const projects = new BuildProjectsRepository(db);
      const project = projects.get(process.project!.id)!;
      const phases = projects.getPhases(project.id);
      assert.equal(project.resumeState.currentOperationIndex, 0);
      assert.equal(project.verificationState.verifiedOperations, 0);
      assert.equal(phases[0]?.status, "active");
      assert.ok(phases.slice(1).every((phase) => phase.status === "pending" && phase.verifiedOperations === 0));
      assert.equal(new TasksRepository(db).get(process.taskId!)?.source, "user");
    } finally { db.close(); }
    await assert.rejects(agent(join(runDir, "missing-phase")).prepare(GOAL, { ...PROJECT, resume_phase: "lighting" }), /has no phase lighting/);
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("without setup.project, seed input, output and persisted legacy task/state keep their original shape", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "blockhead-legacy-seed-"));
  try {
    const process = agent(runDir);
    await process.prepare(LEGACY);
    assert.equal(readFileSync(join(runDir, "seed.json"), "utf8"), JSON.stringify({ task: LEGACY }));
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, "seed-out.json"), "utf8")), { worldId: 1, taskId: process.taskId });
    assert.equal(process.project, undefined);
    const db = new AppDatabase(process.dbPath);
    try {
      const tasks = new TasksRepository(db).loadAll();
      assert.equal(tasks.length, 1);
      assert.deepEqual(tasks[0], { ...LEGACY, id: process.taskId, status: TaskStatus.QUEUED, createdAt: tasks[0]!.createdAt });
      assert.deepEqual(new LocationsRepository(db).getHome(1), HOME);
      assert.equal(new BootstrapRepository(db).get(1), BootstrapStage.NORMAL_OPERATION);
      assert.deepEqual(db.sql.prepare("SELECT * FROM build_projects").all(), []);
      assert.deepEqual(db.sql.prepare("SELECT * FROM build_project_phases").all(), []);
    } finally { db.close(); }
    const chat = agent(join(runDir, "chat"));
    await chat.prepare(null);
    assert.deepEqual(JSON.parse(readFileSync(join(runDir, "chat", "seed-out.json"), "utf8")), { worldId: 1, taskId: null });
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});

test("world setup places only frozen completed ops, then perturbations and containers, including at another slot", async () => {
  const setup = parts().setup;
  setup.commands = ["setblock ~13 ~ ~8 air", "setblock ~2 ~ ~2 chest"];
  setup.containers = [{ at: { x: 2, y: 0, z: 2 }, items: [{ item: "oak_door", count: 1 }] }];
  const origin = { x: 7000, y: -30, z: 0 };
  const project: SeededProject = { id: "shed", phaseId: "doors", operationStart: 2, operationEnd: 3, operations: [
    { id: "wall-1", material: "cobblestone", absolute: { x: 7013, y: -30, z: 8, dimension: "overworld" } },
    { id: "wall-2", material: "cobblestone", absolute: { x: 7013, y: -29, z: 8, dimension: "overworld" } },
    { id: "door", material: "oak_door", absolute: { x: 7013, y: -30, z: 8, dimension: "overworld" } },
  ] };
  const sent: string[] = [];
  await setupWorld(setup, origin, project, async (command) => { sent.push(command); });
  const legacy = ["execute positioned 7000 -30 0 run setblock ~13 ~ ~8 air", "execute positioned 7000 -30 0 run setblock ~2 ~ ~2 chest", "item replace block 7002 -30 2 container.0 with minecraft:oak_door 1"];
  assert.deepEqual(sent, ["setblock 7013 -30 8 minecraft:cobblestone", "setblock 7013 -29 8 minecraft:cobblestone", ...legacy]);
  sent.length = 0;
  await setupWorld(setup, origin, undefined, async (command) => { sent.push(command); });
  assert.deepEqual(sent, legacy, "legacy commands run once, in the original order");
});

test("foreign-agent seeding rebases lazy project imports as well as static imports", () => {
  const source = readFileSync(join(ROOT, "eval", "minecraft", "seed-agent-db.ts"), "utf8");
  const rebased = rebaseSeedImports(source);
  assert.ok(rebased.includes('await import("./src/building/village.js")'));
  assert.ok(!rebased.includes('"../../src/'));
});

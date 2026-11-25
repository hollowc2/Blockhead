/**
 * Seed a fresh agent DB before an eval attempt. Run as a child process with
 * the attempt's run directory as cwd (src/logger.ts opens logs/ relative to
 * cwd), so nothing here can touch a checkout's live data/ or logs/.
 *
 *   seed-agent-db.ts <config.yaml> <seed.json> <out.json>
 *
 * seed.json: { task: NewTask | null, project?: ProjectSeed }. Uses the agent's own code for everything it
 * writes: config validation, `AgentState.boot()` (world row, home,
 * protected region, exactly as the first live boot would), bootstrap marked
 * complete (a scenario starts from a settled bot, not a newborn one), and
 * the goal task as a QUEUED row the scheduler rehydrates at startup.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config/load.js";
import { EventBus } from "../../src/events/bus.js";
import { AppDatabase } from "../../src/memory/database.js";
import { MIGRATIONS } from "../../src/memory/migrations.js";
import { LocationsRepository } from "../../src/memory/locations.js";
import { BootstrapRepository } from "../../src/memory/bootstrap.js";
import { TasksRepository } from "../../src/memory/tasks.js";
import { AgentState } from "../../src/agent/state.js";
import { BootstrapStage } from "../../src/agent/bootstrap.js";
import { TaskStatus, type NewTask } from "../../src/agent/task.js";

// This script is also copied to a foreign agent's root. Keep its imports
// agent-owned (../../src/) and project-only imports lazy for older agents.
interface ProjectSeed {
  structure: string;
  origin: { x: number; y: number; z: number };
  resume_phase: string;
  source?: "goal" | "user";
}

const [configPath, seedPath, outPath] = process.argv.slice(2);
if (configPath === undefined || seedPath === undefined || outPath === undefined) throw new Error("usage: seed-agent-db.ts <config.yaml> <seed.json> <out.json>");
const config = loadConfig(configPath);
const seed = JSON.parse(readFileSync(seedPath, "utf8")) as { task: NewTask | null; project?: ProjectSeed };
const db = new AppDatabase(config.storage?.db_path ?? "data/blockhead.db");
db.runMigrations(MIGRATIONS);
const locations = new LocationsRepository(db);
const state = new AgentState({ bus: new EventBus(), locations, config });
state.boot();
const worldId = state.worldId;
if (worldId === null) throw new Error("agent state did not boot a world");
new BootstrapRepository(db).save(worldId, BootstrapStage.NORMAL_OPERATION);
let taskId: string | null = null;
let seededProject;
if (seed.project !== undefined) {
  if (seed.task?.type !== "build_project_slice") throw new Error("setup.project requires a build_project_slice goal");
  const { villageDesign, VILLAGE_ORDER } = await import("../../src/building/village.js");
  const { BuildProjectManager } = await import("../../src/agent/build-projects.js");
  const { Scheduler } = await import("../../src/agent/scheduler.js");
  const { BuildProjectsRepository } = await import("../../src/memory/build-projects.js");
  const kind = VILLAGE_ORDER.find((candidate) => `village:${candidate}` === seed.project!.structure);
  if (kind === undefined) throw new Error(`unsupported project structure: ${seed.project.structure}`);
  const bus = new EventBus();
  const tasks = new TasksRepository(db);
  const scheduler = new Scheduler({ bus, tasks });
  const projects = new BuildProjectsRepository(db);
  const manager = new BuildProjectManager(projects, scheduler, bus);
  const { project, task } = manager.createOrResume({
    userGoal: `Develop the land: build a ${kind.replace("_", " ")}`,
    structureType: seed.project.structure,
    source: seed.project.source ?? "goal",
    design: villageDesign(kind),
    origin: { ...seed.project.origin, dimension: "overworld" },
  });
  const phases = projects.getPhases(project.id);
  const phase = phases.find((candidate) => project.blueprint.operations[candidate.operationStart]?.phase === seed.project!.resume_phase);
  if (phase === undefined) throw new Error(`project ${seed.project.structure} has no phase ${seed.project.resume_phase}`);
  for (const earlier of phases.filter((candidate) => candidate.ordinal < phase.ordinal)) {
    earlier.status = "completed";
    earlier.verifiedOperations = earlier.totalOperations;
    earlier.attempts = 1;
    projects.updatePhase(earlier);
  }
  phase.status = "active";
  phase.attempts = 1;
  projects.updatePhase(phase);
  project.currentPhaseId = phase.id;
  project.resumeState = {
    currentOperationIndex: phase.operationStart,
    lastVerifiedOperationId: project.blueprint.operations[phase.operationStart - 1]?.id,
    completedRanges: phases.filter((candidate) => candidate.ordinal < phase.ordinal).map((candidate) => ({ start: candidate.operationStart, end: candidate.operationEnd })),
    interruptedCount: 0,
  };
  project.verificationState.verifiedOperations = phase.operationStart;
  projects.update(project);
  // Rebind the one slice created by the manager; cancelling it would cancel
  // its parent, and leaving it live would replay an already-completed phase.
  task.projectPhaseId = phase.id;
  task.parameters = { projectId: project.id, phaseId: phase.id, operationStart: phase.operationStart, operationEnd: phase.operationEnd, blueprintHash: project.blueprintHash };
  task.workKey = `build-project:${project.id}:${phase.id}`;
  task.resumeState = { operationStart: phase.operationStart, operationEnd: phase.operationEnd, currentOperationIndex: phase.operationStart, verified: 0, placed: 0, interruptions: 0 };
  tasks.update(task);
  taskId = task.id;
  seededProject = {
    id: project.id, phaseId: phase.id, operationStart: phase.operationStart, operationEnd: phase.operationEnd,
    operations: project.blueprint.operations.map((operation) => {
      if (operation.absolute === undefined) throw new Error(`frozen operation ${operation.id} has no absolute position`);
      return { ...operation, absolute: operation.absolute };
    }),
  };
} else if (seed.task !== null) {
  taskId = randomUUID();
  new TasksRepository(db).create({ ...seed.task, id: taskId, status: TaskStatus.QUEUED, createdAt: new Date().toISOString() });
}
db.close();
writeFileSync(outPath, JSON.stringify({ worldId, taskId, ...(seededProject === undefined ? {} : { project: seededProject }) }));

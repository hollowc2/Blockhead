/**
 * Seed a fresh agent DB before an eval attempt. Run as a child process with
 * the attempt's run directory as cwd (src/logger.ts opens logs/ relative to
 * cwd), so nothing here can touch a checkout's live data/ or logs/.
 *
 *   seed-agent-db.ts <config.yaml> <seed.json> <out.json>
 *
 * seed.json: { task: NewTask }. Uses the agent's own code for everything it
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

const [configPath, seedPath, outPath] = process.argv.slice(2);
if (configPath === undefined || seedPath === undefined || outPath === undefined) throw new Error("usage: seed-agent-db.ts <config.yaml> <seed.json> <out.json>");
const config = loadConfig(configPath);
const seed = JSON.parse(readFileSync(seedPath, "utf8")) as { task: NewTask | null };
const db = new AppDatabase(config.storage?.db_path ?? "data/blockhead.db");
db.runMigrations(MIGRATIONS);
const locations = new LocationsRepository(db);
const state = new AgentState({ bus: new EventBus(), locations, config });
state.boot();
const worldId = state.worldId;
if (worldId === null) throw new Error("agent state did not boot a world");
new BootstrapRepository(db).save(worldId, BootstrapStage.NORMAL_OPERATION);
let taskId: string | null = null;
if (seed.task !== null) {
  taskId = randomUUID();
  new TasksRepository(db).create({ ...seed.task, id: taskId, status: TaskStatus.QUEUED, createdAt: new Date().toISOString() });
}
db.close();
writeFileSync(outPath, JSON.stringify({ worldId, taskId }));

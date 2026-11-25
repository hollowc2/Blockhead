import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { trackChild } from "./server.js";
import type { LlmUsage } from "../harness/domain.js";
import { llmUsageFrom, type SpanRow } from "../harness/llm-usage.js";
import type { ProjectSetup, RelVec } from "./spec.js";

/** Only the agent's frozen operations may populate the completed prefix in the eval world. */
export interface SeededProject {
  id: string;
  phaseId: string;
  operationStart: number;
  operationEnd: number;
  operations: Array<{ id: string; material: string; absolute: RelVec & { dimension: string } }>;
}

/**
 * The agent under test is the real program: `src/index.ts` in its own node
 * process, the same entry point `npm start` runs, with an eval config. The
 * process has its own run directory as cwd (logs/, the agent DB, a link to
 * prompts/), so an eval run can never write into a checkout's live data/ or
 * logs/. Only what differs from production is overridden: the server, the
 * home, the DB path, every listener off, stockpile targets zero (a
 * scenario's goal is the only work), and the LLM endpoint.
 */

/** The program under test: what `npm start` runs (asserted in minecraft.test.ts). */
export const AGENT_ENTRY = "src/index.ts";

export interface AgentLaunch {
  /** The harness checkout (eval/ code, tsx). */
  root: string;
  /**
   * The checkout whose agent runs: `root` normally, or another commit's
   * worktree for a backfill (`--agent-root`). Its own config, prompts,
   * migrations and seeding code are used, so an older agent sees the DB and
   * config shape it was written for.
   */
  agentRoot?: string;
  runDir: string;
  server: { host: string; port: number; username: string; worldKey: string };
  owner: string;
  home: { x: number; y: number; z: number; protectedSize: number };
  /** null: no model reachable (deterministic rails only). */
  llmBaseUrl: string | null;
  /** `llm.mode` for the agent (research sandbox P6). Default rails. */
  llmMode?: "rails" | "planner";
}

export function buildEvalConfig(launch: AgentLaunch, base: Record<string, unknown>): Record<string, unknown> {
  const background = (base.background ?? {}) as Record<string, unknown>;
  return {
    ...base,
    server: { host: launch.server.host, port: launch.server.port, username: launch.server.username, world_key: launch.server.worldKey },
    agent: { name: launch.server.username, owner: launch.owner },
    home: { dimension: "overworld", x: launch.home.x, y: launch.home.y, z: launch.home.z, protected_size_x: launch.home.protectedSize, protected_size_z: launch.home.protectedSize },
    // A closed port when the scenario runs without a model: the client fails
    // fast and every caller takes its deterministic fallback.
    llm: { ...(base.llm as object ?? {}), base_url: launch.llmBaseUrl ?? "http://127.0.0.1:9", request_timeout_ms: 30_000, http_retries: 0, mode: launch.llmMode ?? "rails" },
    background: {
      ...background,
      stockpiles: { wood: 0, food: 0, fuel: 0, torches: 0 },
      stockpile_minimums: { wood: 0, food: 0, fuel: 0, torches: 0 },
      llm_decisions: launch.llmBaseUrl !== null,
    },
    storage: { ...(base.storage as object ?? {}), db_path: join(launch.runDir, "agent.db") },
    status: { enabled: false, host: "127.0.0.1", port: 38155 },
    dashboard: { enabled: false, host: "127.0.0.1", port: 38000, viewer_enabled: false, viewer_host: "127.0.0.1", viewer_port: 38001, public_viewer: { enabled: false, port: 38003, interactions: { questions_enabled: false, actions_enabled: false } } },
    tui: { enabled: false },
  };
}

function tsxLoader(root: string): string {
  return pathToFileURL(createRequire(join(root, "package.json")).resolve("tsx")).href;
}

function runNode(root: string, cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--import", tsxLoader(root), ...args], { cwd, env: agentEnv(), timeout: 60_000 }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${args[0]} failed: ${String(error)} ${stderr.slice(-600)}`));
      else resolve();
    });
  });
}

/** The operator token and any test-runner markers never reach the agent. */
function agentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  for (const key of ["BLOCKHEAD_OPERATOR_TOKEN", "NODE_TEST_CONTEXT", "NODE_TEST_WORKER_ID", "NODE_ENV"]) delete env[key];
  return env;
}

export class AgentProcess {
  private child: ChildProcess | null = null;
  readonly dbPath: string;
  readonly configPath: string;
  taskId: string | null = null;
  project: SeededProject | undefined;

  constructor(private readonly launch: AgentLaunch) {
    this.dbPath = join(launch.runDir, "agent.db");
    this.configPath = join(launch.runDir, "config.yaml");
  }

  private get agentRoot(): string {
    return this.launch.agentRoot ?? this.launch.root;
  }

  /** Write the config, link prompts/, and seed the DB with the goal task. */
  async prepare(task: Record<string, unknown> | null, project?: ProjectSetup): Promise<void> {
    const { root, runDir } = this.launch;
    const agentRoot = this.agentRoot;
    mkdirSync(runDir, { recursive: true });
    const prompts = join(runDir, "prompts");
    if (!existsSync(prompts)) symlinkSync(join(agentRoot, "prompts"), prompts);
    const base = parseYaml(readFileSync(join(agentRoot, "config", "minecraft.yaml"), "utf8")) as Record<string, unknown>;
    const config = stringifyYaml(buildEvalConfig(this.launch, base));
    writeFileSync(this.configPath, config);
    // Agents before the trace work read only `config/minecraft.yaml` from cwd
    // (no BLOCKHEAD_CONFIG); the run directory is cwd, so this copy is theirs.
    mkdirSync(join(runDir, "config"), { recursive: true });
    writeFileSync(join(runDir, "config", "minecraft.yaml"), config);
    const seedPath = join(runDir, "seed.json");
    const outPath = join(runDir, "seed-out.json");
    writeFileSync(seedPath, JSON.stringify({ task, ...(project === undefined ? {} : { project }) }));
    await runNode(agentRoot, runDir, [seedScript(root, agentRoot), this.configPath, seedPath, outPath]);
    const seeded = JSON.parse(readFileSync(outPath, "utf8")) as { taskId: string | null; project?: SeededProject };
    if (project !== undefined && seeded.project === undefined) throw new Error("agent seeder did not return the requested frozen project");
    this.taskId = seeded.taskId;
    this.project = seeded.project;
  }

  start(): void {
    const { runDir } = this.launch;
    const agentRoot = this.agentRoot;
    const out = createWriteStream(join(runDir, "agent.out"));
    const child = spawn(process.execPath, ["--import", tsxLoader(agentRoot), join(agentRoot, AGENT_ENTRY)], {
      cwd: runDir,
      env: agentEnv({ BLOCKHEAD_CONFIG: this.configPath, BLOCKHEAD_RUN_MODE: "eval", LOG_LEVEL: "info" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    trackChild(child);
    this.child = child;
  }

  get exited(): boolean {
    return this.child === null || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /**
   * Pause the agent (SIGSTOP) the moment its goal settles, so idle work it
   * starts next (a home-storage repair, a stockpile run) cannot move the
   * bot or open a door before the world is judged. The player stays online:
   * the server only drops a silent client after its 30 s keep-alive.
   */
  freeze(): void {
    if (this.child === null || this.exited || this.frozen) return;
    this.frozen = this.child.kill("SIGSTOP");
  }

  private frozen = false;

  /** SIGTERM (the agent's own graceful shutdown), SIGKILL after `graceMs`. */
  async stop(graceMs = 12_000): Promise<void> {
    const child = this.child;
    if (child === null || this.exited) return;
    const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    if (this.frozen) {
      child.kill("SIGCONT");
      this.frozen = false;
    }
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await done;
    clearTimeout(timer);
  }

  /** The seeded goal task's row as the agent last persisted it. */
  goalTask(): TaskRow | null {
    if (this.taskId === null) return null;
    const id = this.taskId;
    return this.query((db) => (db.prepare(`SELECT ${taskColumns(db)} FROM tasks WHERE id = ?`).get(id) as TaskRow | undefined) ?? null) ?? null;
  }

  /** The latest owner-sourced task created at or after `since` (chat goals). */
  latestUserTask(since: string): (TaskRow & { id: string }) | null {
    return this.query((db) => (db.prepare(`SELECT id, ${taskColumns(db)} FROM tasks WHERE source = 'user' AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(since) as (TaskRow & { id: string }) | undefined) ?? null) ?? null;
  }

  /** The latest goal created at or after `since` (a chat goal the rails turned into `start_goal`). */
  latestGoal(since: string): { status: string } | null {
    return this.query((db) => (db.prepare("SELECT status FROM goals WHERE created_at >= ? ORDER BY created_at DESC LIMIT 1").get(since) as { status: string } | undefined) ?? null) ?? null;
  }

  /** Planner mode: whether a plan started at or after `since`, and whether one has finished since. */
  planState(since: string): { started: boolean; finished: boolean } {
    return this.query((db) => {
      const rows = db.prepare("SELECT name FROM trace_spans WHERE kind = 'step' AND name LIKE 'plan:%' AND started_at >= ?").all(since) as Array<{ name: string }>;
      return { started: rows.some((row) => row.name === "plan:started"), finished: rows.some((row) => row.name !== "plan:started") };
    }) ?? { started: false, finished: false };
  }

  /** Reason codes on the run's trace spans, most frequent first. */
  traceReasons(limit = 5): Array<{ code: string; count: number }> {
    return this.query((db) => db.prepare("SELECT reason_code AS code, COUNT(*) AS count FROM trace_spans WHERE reason_code IS NOT NULL GROUP BY reason_code ORDER BY count DESC, code LIMIT ?").all(limit) as Array<{ code: string; count: number }>) ?? [];
  }

  /**
   * What the attempt asked of the model, from the agent's `llm` and plan
   * spans. Read after `stop()`: the tracer flushes its last spans on shutdown.
   */
  llmUsage(): LlmUsage | undefined {
    return this.query((db) => llmUsageFrom(db.prepare("SELECT kind, name, status, reason_code AS reasonCode, started_at AS startedAt, ended_at AS endedAt, attrs_json AS attrs FROM trace_spans WHERE kind IN ('llm', 'step')").all() as SpanRow[])) ?? undefined;
  }

  private query<T>(read: (db: Database.Database) => T): T | null {
    if (!existsSync(this.dbPath)) return null;
    let db: Database.Database | null = null;
    try {
      db = new Database(this.dbPath, { readonly: true, fileMustExist: true });
      return read(db);
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }
}

type TaskRow = { status: string; reasonCode: string | null; lastError: string | null };

/** Agents before the trace work have no `reason_code` column; it reads as null there. */
function taskColumns(db: Database.Database): string {
  const columns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const reason = columns.some((column) => column.name === "reason_code") ? "reason_code" : "NULL";
  return `status, ${reason} AS reasonCode, last_error AS lastError`;
}

/** File name of the seeding script copied into a foreign agent checkout. */
export const FOREIGN_SEED = ".agent-db-seed.ts";

/**
 * The DB seeding script for `agentRoot`. For the harness's own checkout it
 * is `eval/minecraft/seed-agent-db.ts`. Another checkout (an older commit,
 * usually with no eval/ of its own) gets a copy at its root whose imports
 * point at *its* `src/`, so the seed runs that commit's migrations and
 * repositories against the DB that commit's agent will open.
 */
export function seedScript(root: string, agentRoot: string): string {
  const own = join(root, "eval", "minecraft", "seed-agent-db.ts");
  if (agentRoot === root) return own;
  const target = join(agentRoot, FOREIGN_SEED);
  writeFileSync(target, rebaseSeedImports(readFileSync(own, "utf8")));
  return target;
}

export function rebaseSeedImports(source: string): string {
  // Project-only imports are lazy so legacy scenarios can still seed agents
  // from before village/project support existed.
  return source.replaceAll('"../../src/', '"./src/');
}

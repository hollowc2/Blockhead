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
  root: string;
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

  constructor(private readonly launch: AgentLaunch) {
    this.dbPath = join(launch.runDir, "agent.db");
    this.configPath = join(launch.runDir, "config.yaml");
  }

  /** Write the config, link prompts/, and seed the DB with the goal task. */
  async prepare(task: Record<string, unknown> | null): Promise<void> {
    const { root, runDir } = this.launch;
    mkdirSync(runDir, { recursive: true });
    const prompts = join(runDir, "prompts");
    if (!existsSync(prompts)) symlinkSync(join(root, "prompts"), prompts);
    const base = parseYaml(readFileSync(join(root, "config", "minecraft.yaml"), "utf8")) as Record<string, unknown>;
    writeFileSync(this.configPath, stringifyYaml(buildEvalConfig(this.launch, base)));
    const seedPath = join(runDir, "seed.json");
    const outPath = join(runDir, "seed-out.json");
    writeFileSync(seedPath, JSON.stringify({ task }));
    await runNode(root, runDir, [join(root, "eval", "minecraft", "seed-agent-db.ts"), this.configPath, seedPath, outPath]);
    this.taskId = (JSON.parse(readFileSync(outPath, "utf8")) as { taskId: string | null }).taskId;
  }

  start(): void {
    const { root, runDir } = this.launch;
    const out = createWriteStream(join(runDir, "agent.out"));
    const child = spawn(process.execPath, ["--import", tsxLoader(root), join(root, AGENT_ENTRY)], {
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

  /** SIGTERM (the agent's own graceful shutdown), SIGKILL after `graceMs`. */
  async stop(graceMs = 12_000): Promise<void> {
    const child = this.child;
    if (child === null || this.exited) return;
    const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await done;
    clearTimeout(timer);
  }

  /** The seeded goal task's row as the agent last persisted it. */
  goalTask(): { status: string; reasonCode: string | null; lastError: string | null } | null {
    if (this.taskId === null) return null;
    return this.query((db) => {
      const row = db.prepare("SELECT status, reason_code AS reasonCode, last_error AS lastError FROM tasks WHERE id = ?").get(this.taskId) as { status: string; reasonCode: string | null; lastError: string | null } | undefined;
      return row ?? null;
    }) ?? null;
  }

  /** The latest owner-sourced task created at or after `since` (chat goals). */
  latestUserTask(since: string): { id: string; status: string; reasonCode: string | null; lastError: string | null } | null {
    return this.query((db) => (db.prepare("SELECT id, status, reason_code AS reasonCode, last_error AS lastError FROM tasks WHERE source = 'user' AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(since) as { id: string; status: string; reasonCode: string | null; lastError: string | null } | undefined) ?? null) ?? null;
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

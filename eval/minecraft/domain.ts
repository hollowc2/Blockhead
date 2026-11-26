import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mineflayer from "mineflayer";
import type { AttemptResult, Domain, PredicateResult, SuiteSession } from "../harness/domain.js";
import type { CoreScenario } from "../harness/spec.js";
import { AgentProcess, type SeededProject } from "./agent.js";
import { startScriptedModel, type ScriptedModel } from "./scripted-model.js";
import { chatSettled } from "./settle.js";
import { evaluate, regionKey, unchangedRegions, type PredicateContext } from "./predicates.js";
import { isErrorReply, parsePosition, parseScore, parseTest } from "./rcon.js";
import { EvalServer, SERVER_PORT, SURFACE_Y } from "./server.js";
import { parseMinecraftParts, type MinecraftScenario, type MinecraftSetup, type RelVec } from "./spec.js";
import { stagePlayer } from "./stage.js";

/**
 * One attempt, in order: claim a fresh slot of the superflat (1,000 blocks
 * from every other attempt), force-load it, run the setup commands relative
 * to its origin, snapshot regions the invariants protect, stage the bot's
 * player, seed a fresh agent DB with the goal task, start the real agent,
 * wait for the task to settle or a budget to run out, judge every predicate
 * over RCON while the bot is still online, stop the agent, and read the
 * reason codes out of its trace.
 */

const PLAYER = "CobbleBob";
const OWNER = "EvalOwner";
const DEATHS = "evalDeaths";
const SLOT_SPACING = 1000;
/** Half-width of the force-loaded square around an origin (9x9 chunks). */
const SLOT_RADIUS = 64;
/** Snapshots of protected regions are cloned this far above the origin. */
const SNAPSHOT_DY = 150;
const TERMINAL = new Set(["completed", "failed", "cancelled", "blocked"]);
const POLL_MS = 1000;

/**
 * `root` is the harness checkout; `agentRoot` (default `root`) is the
 * checkout whose agent is under test, e.g. a worktree of an older commit
 * when checking that a scenario tells a fix from its parent.
 */
export function minecraftDomain(options: { root: string; agentRoot?: string }): Domain {
  const parsed = new Map<string, MinecraftScenario>();
  return {
    name: "minecraft",
    validate(scenario) {
      parsed.set(scenario.id, parseMinecraftParts(scenario));
    },
    async openSuite({ suiteId, keepArtifacts, log }) {
      const runRoot = join(tmpdir(), "blockhead-eval", suiteId);
      mkdirSync(runRoot, { recursive: true });
      // One world per suite; every scenario uses the first one's seed (seeds only matter for a template with terrain).
      const seed = [...parsed.values()][0]?.world.seed ?? 12345;
      const server = new EvalServer({ dir: join(runRoot, "server"), jar: join(options.root, "eval", ".cache", "server-1.21.4.jar"), bundlerDir: join(options.root, "eval", ".cache", "bundler"), seed, log });
      await server.start();
      for (const rule of ["doDaylightCycle false", "doWeatherCycle false", "doMobSpawning false", "doPatrolSpawning false", "doTraderSpawning false", "doInsomnia false", "doImmediateRespawn true", "spawnRadius 0", "announceAdvancements false", "randomTickSpeed 0", "doFireTick false", "mobGriefing false", "sendCommandFeedback false"]) {
        await server.command(`gamerule ${rule}`);
      }
      await server.command(`scoreboard objectives add ${DEATHS} deathCount`);
      await server.command("weather clear 1000000");
      let slot = 0;
      const session: SuiteSession = {
        async runAttempt(core, attempt) {
          const scenario = parsed.get(core.id) ?? parseMinecraftParts(core);
          slot += 1;
          const origin = { x: slot * SLOT_SPACING, y: SURFACE_Y, z: 0 };
          const runDir = join(runRoot, `${core.id}-${attempt}`);
          const result = await runAttempt({ root: options.root, agentRoot: options.agentRoot, server, core, scenario, origin, runDir, suiteId, slot, log });
          if (!keepArtifacts && result.outcome === "pass") rmSync(runDir, { recursive: true, force: true });
          else result.artifacts = runDir;
          return result;
        },
        async close() {
          await server.stop();
          if (!keepArtifacts) rmSync(join(runRoot, "server"), { recursive: true, force: true });
        },
      };
      return session;
    },
  };
}

interface AttemptInput {
  root: string;
  agentRoot?: string;
  server: EvalServer;
  core: CoreScenario;
  scenario: MinecraftScenario;
  origin: RelVec;
  runDir: string;
  suiteId: string;
  slot: number;
  log: (line: string) => void;
}

async function runAttempt(input: AttemptInput): Promise<AttemptResult> {
  const { server, core, scenario, origin, runDir } = input;
  const { setup } = scenario;
  const command = (text: string): Promise<string> => server.command(text);
  const must = async (text: string): Promise<string> => {
    const reply = await command(text);
    if (isErrorReply(reply)) throw new Error(`setup command failed: ${text} -> ${reply}`);
    return reply;
  };
  const abs = (v: RelVec): RelVec => ({ x: origin.x + v.x, y: origin.y + v.y, z: origin.z + v.z });
  const started = Date.now();
  let agent: AgentProcess | null = null;
  let owner: mineflayer.Bot | null = null;
  const resources: { model: ScriptedModel | null } = { model: null };
  const goal = scenario.goal;
  const prepareAgent = async (): Promise<AgentProcess> => {
    if (core.llm.startsWith("scripted:")) resources.model = await startScriptedModel(input.root, core.llm.slice("scripted:".length));
    const home = abs(setup.home);
    const prepared = new AgentProcess({
      root: input.root,
      ...(input.agentRoot === undefined ? {} : { agentRoot: input.agentRoot }),
      runDir,
      server: { host: "127.0.0.1", port: SERVER_PORT, username: PLAYER, worldKey: `eval-${input.suiteId}-${input.slot}` },
      owner: OWNER,
      home: { ...home, protectedSize: setup.home.protected_size },
      llmBaseUrl: core.llm === "off" ? null : core.llm === "live" ? (process.env.EVAL_LLM_URL ?? "http://127.0.0.1:8080") : resources.model!.baseUrl,
      llmMode: core.llm_mode,
    });
    await prepared.prepare("task" in goal ? {
      type: goal.task.type,
      priority: goal.task.priority,
      source: goal.task.source,
      objective: goal.task.objective ?? `eval: ${core.id}`,
      parameters: slotParams(goal.task.params, origin),
    } : null, setup.project === undefined ? undefined : { ...setup.project, origin: abs(setup.project.origin) });
    return prepared;
  };
  try {
    // 1. A fresh, loaded slot.
    await must(`forceload add ${origin.x - SLOT_RADIUS} ${origin.z - SLOT_RADIUS} ${origin.x + SLOT_RADIUS} ${origin.z + SLOT_RADIUS}`);
    await waitFor(async () => parseTest(await command(`execute if loaded ${origin.x - SLOT_RADIUS} ${origin.y} ${origin.z - SLOT_RADIUS}`)) === true
      && parseTest(await command(`execute if loaded ${origin.x + SLOT_RADIUS} ${origin.y} ${origin.z + SLOT_RADIUS}`)) === true, 15_000, "slot chunks did not load");
    await must(`time set ${setup.time}`);
    await must(`difficulty ${setup.difficulty}`);
    for (const [rule, value] of Object.entries(setup.gamerules)) await must(`gamerule ${rule} ${value}`);
    // 2. Project scenarios need the agent's frozen blueprint before world
    // setup. Apply scenario commands afterwards so half-done doorway edits
    // persist. Legacy scenarios still prepare their DB at step 5.
    if (setup.project !== undefined) agent = await prepareAgent();
    await setupWorld(setup, origin, agent?.project, must);
    // 3. Snapshots for blocks_unchanged.
    const snapshots = new Map<string, RelVec>();
    for (const region of unchangedRegions([...scenario.success, ...scenario.invariants])) {
      const a = abs(region.from), b = abs(region.to);
      const copy = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) + SNAPSHOT_DY, z: Math.min(a.z, b.z) };
      await must(`clone ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${copy.x} ${copy.y} ${copy.z}`);
      snapshots.set(regionKey(region.from, region.to), copy);
    }
    // 4. The bot's player, staged at the spawn with its kit.
    await must(`scoreboard players set ${PLAYER} ${DEATHS} 0`);
    const spawn = abs(setup.bot.spawn);
    await stagePlayer({ host: "127.0.0.1", port: SERVER_PORT, username: PLAYER, spawn, yaw: setup.bot.yaw, inventory: setup.bot.inventory, equipment: setup.bot.equipment, command });

    // 5. A fresh agent with the goal seeded.
    agent ??= await prepareAgent();
    const budgetMs = core.budgets.wall_seconds * 1000;
    const goalStarted = Date.now();
    agent.start();

    // 6. Wait for the agent to log in, then (chat goals) say the line.
    await waitFor(async () => parsePosition(await command(`data get entity ${PLAYER} Pos`)) !== null || agent!.exited, 90_000, "agent did not log in within 90s");
    if (agent.exited) throw new Error("agent process exited before logging in");
    const chatSince = new Date().toISOString();
    if ("chat" in goal) {
      owner = await joinOwner();
      await new Promise((resolve) => setTimeout(resolve, 2000));
      owner.chat(goal.chat);
    }

    // 7. Run until the goal settles or a budget runs out.
    let budget: AttemptResult["budget"];
    let deaths = 0;
    let task: ReturnType<AgentProcess["goalTask"]> = null;
    // Chat goals: the latest owner task alone does not say the attempt is
    // over (a plan or a goal may still be working); see settle.ts.
    let terminalKey: string | null = null;
    let terminalAt = 0;
    for (;;) {
      if ("task" in goal) {
        task = agent.goalTask();
        if (task !== null && TERMINAL.has(task.status)) break;
      } else {
        const latest = agent.latestUserTask(chatSince);
        task = latest;
        const key = latest !== null && TERMINAL.has(latest.status) ? `${latest.id}:${latest.status}` : null;
        if (key !== terminalKey) { terminalKey = key; terminalAt = Date.now(); }
        if (chatSettled({ task: latest, goal: agent.latestGoal(chatSince), plan: agent.planState(chatSince), terminalForMs: key === null ? 0 : Date.now() - terminalAt })) break;
      }
      deaths = parseScore(await command(`scoreboard players get ${PLAYER} ${DEATHS}`)) ?? 0;
      if (deaths > core.budgets.deaths) { budget = "deaths"; break; }
      if (Date.now() - goalStarted > budgetMs) { budget = "wall"; break; }
      if (agent.exited) throw new Error("agent process exited mid-attempt");
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    // Freeze the agent where the goal left it, then let the last movement
    // packets settle server-side. Without the freeze, idle work the agent
    // starts once the goal is done (home-storage repair, a walk back) moved
    // the bot and opened doors before the judging below.
    agent.freeze();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    deaths = parseScore(await command(`scoreboard players get ${PLAYER} ${DEATHS}`)) ?? deaths;
    task = ("task" in goal ? agent.goalTask() : agent.latestUserTask(chatSince)) ?? task;

    // 8. Judge (the bot is still online), then stop the agent.
    const ctx: PredicateContext = { command, player: PLAYER, origin, deathsObjective: DEATHS, finalReason: task?.reasonCode ?? null, finalTaskStatus: task?.status ?? null, snapshots };
    const success: PredicateResult[] = [];
    for (const predicate of scenario.success) success.push(await evaluate(predicate, ctx));
    const invariants: PredicateResult[] = [];
    for (const predicate of scenario.invariants) invariants.push(await evaluate(predicate, ctx));
    await agent.stop();
    const passed = success.every((p) => p.ok) && invariants.every((p) => p.ok) && deaths <= core.budgets.deaths;
    const llm = core.llm === "off" ? undefined : agent.llmUsage();
    return {
      ...(llm === undefined ? {} : { llm }),
      outcome: passed ? "pass" : budget !== undefined ? "budget_exhausted" : "fail",
      durationMs: Date.now() - goalStarted,
      deaths,
      success,
      invariants,
      reasons: agent.traceReasons(),
      finalReason: task?.reasonCode ?? null,
      agentStatus: task?.status ?? null,
      agentMessage: task?.lastError ?? null,
      ...(budget === undefined ? {} : { budget }),
    };
  } catch (error) {
    input.log(`[${core.id}] attempt error: ${String(error)}`);
    return { outcome: "error", durationMs: Date.now() - started, deaths: 0, success: [], invariants: [], reasons: agent?.traceReasons() ?? [], finalReason: agent?.goalTask()?.reasonCode ?? null, agentStatus: agent?.goalTask()?.status ?? null, agentMessage: agent?.goalTask()?.lastError ?? null, error: String(error) };
  } finally {
    try { owner?.quit(); } catch { /* gone */ }
    await agent?.stop().catch(() => undefined);
    await resources.model?.close();
    await command(`forceload remove ${origin.x - SLOT_RADIUS} ${origin.z - SLOT_RADIUS} ${origin.x + SLOT_RADIUS} ${origin.z + SLOT_RADIUS}`).catch(() => undefined);
  }
}

/** Populate only completed phases, then let commands perturb them before snapshots and staging. */
export async function setupWorld(setup: MinecraftSetup, origin: RelVec, project: SeededProject | undefined, command: (text: string) => Promise<unknown>): Promise<void> {
  if (project !== undefined) {
    for (const operation of project.operations.slice(0, project.operationStart)) {
      const at = operation.absolute;
      await command(`setblock ${at.x} ${at.y} ${at.z} minecraft:${operation.material}`);
    }
  }
  for (const text of setup.commands) await command(`execute positioned ${origin.x} ${origin.y} ${origin.z} run ${text}`);
  for (const container of setup.containers) {
    const at = { x: origin.x + container.at.x, y: origin.y + container.at.y, z: origin.z + container.at.z };
    for (const [index, stack] of container.items.entries()) await command(`item replace block ${at.x} ${at.y} ${at.z} container.${index} with minecraft:${stack.item} ${stack.count}`);
  }
}

/**
 * Goal parameters in a scenario are relative to the slot origin, like every
 * other coordinate in it: a top-level numeric `x`, `y` or `z` (travel_to's
 * destination) is moved to the slot. Without this a travel_to aimed at
 * world (0, 0, 20) from a slot 3,000 blocks out.
 */
export function slotParams(params: Record<string, unknown>, origin: RelVec): Record<string, unknown> {
  const out = { ...params };
  for (const axis of ["x", "y", "z"] as const) {
    if (typeof out[axis] === "number") out[axis] = (out[axis] as number) + origin[axis];
  }
  return out;
}

async function joinOwner(): Promise<mineflayer.Bot> {
  const bot = mineflayer.createBot({ host: "127.0.0.1", port: SERVER_PORT, username: OWNER, auth: "offline", version: "1.21.4", hideErrors: true });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("owner client did not spawn")), 30_000);
    bot.once("spawn", () => { clearTimeout(timer); resolve(); });
    bot.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  return bot;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

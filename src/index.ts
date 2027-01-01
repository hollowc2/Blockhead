import { assessPublicPhysicalState, assessPublicThreatState, bindPublicOwnerChatInterrupt, bindPublicSafetyInterrupts, PublicSafetyObservations } from "./agent/public-action-safety.js";
import { createPublicAdmission, gestureSafety } from "./agent/public-admission-wiring.js";
import { PublicProtocolObservations } from "./agent/public-protocol-observations.js";
import { StallWatch } from "./agent/stall-watch.js";
import { PublicActionController } from "./agent/public-actions.js";
import { PublicInteractions } from "./dashboard/public-interactions.js";
import { homedir } from "node:os";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { loadConfig } from "./config/load.js";
import { createCobbleBob } from "./minecraft/bot.js";
import { registerEvents } from "./minecraft/events.js";
import { logger, setLogEcho, closeLogs } from "./logger.js";
import { HostileTracker } from "./minecraft/entities.js";
import { TuiApp, shouldEnableTui, detectStdoutIsTty } from "./tui/app.js";
import { EventBus } from "./events/bus.js";
import { AppDatabase } from "./memory/database.js";
import { SqliteTraceStore } from "./trace/store.js";
import { newRunMetadata, onRunModel } from "./trace/run.js";
import { installTracer, Tracer } from "./trace/span.js";
import { ActionsRepository } from "./memory/actions.js";
import { MIGRATIONS } from "./memory/migrations.js";
import { LocationsRepository } from "./memory/locations.js";
import { BootstrapRepository } from "./memory/bootstrap.js";
import { SkillsRepository } from "./memory/skills.js";
import { StorageRepository } from "./memory/storage.js";
import { TasksRepository } from "./memory/tasks.js";
import { WorldProjectsRepository } from "./memory/world-projects.js";
import { BackgroundFailuresRepository } from "./memory/background-failures.js";
import { GoalsRepository } from "./memory/goals.js";
import { ResourceSitesRepository } from "./memory/resource-sites.js";
import { DeathEventsRepository } from "./memory/deaths.js";
import { setFailedStairStore } from "./skills/branch-mine.js";
import { DEATH_ZONE_MS, DEATH_ZONE_RADIUS, dangerZones } from "./minecraft/danger-zones.js";
import { AgentState } from "./agent/state.js";
import { Scheduler } from "./agent/scheduler.js";
import { WorldProjectManager } from "./agent/world-projects.js";
import { ActionWatchdog } from "./agent/watchdog.js";
import { TaskDispatcher } from "./agent/task-dispatcher.js";
import { DeathRecoveryManager } from "./agent/death-recovery.js";
import { BackgroundManager } from "./agent/background.js";
import { GoalManager } from "./agent/goals.js";
import { BlockerDesk } from "./agent/blockers.js";
import { registerGoalTools } from "./tools/goals.js";
import { BootstrapRunner } from "./skills/bootstrap-survival.js";
import { CollectResourceRunner } from "./skills/collect-resource.js";
import { DeathRecoveryRunner } from "./skills/death-recovery.js";
import { GatherFoodRunner } from "./skills/gather-food.js";
import { EnsureTorchesRunner } from "./skills/ensure-torches.js";
import { LightHomeRunner } from "./skills/light-home.js";
import { TidyHomeRunner } from "./skills/tidy-home.js";
import { DevelopLandRunner } from "./skills/develop-land.js";
import { VILLAGE_SITE } from "./building/village.js";
import { withdrawFirstOfEach, withdrawFromHomeChest } from "./minecraft/containers.js";
import { EnsureItemRunner } from "./skills/ensure-item.js";
import { NetherPortalRunner } from "./skills/nether-portal-runner.js";
import { DefenseRunner } from "./skills/defense.js";
import { SelfDefenseReflex } from "./agent/self-defense.js";
import { UtilityRunner } from "./skills/utility.js";
import { NightShelterRunner } from "./skills/night-shelter.js";
import { TaskPriority } from "./agent/task.js";
import { BootstrapStage } from "./agent/bootstrap.js";
import { NightShelterWatch, ownerWorkPending } from "./agent/night-shelter.js";
import { SuffocationWatch } from "./agent/suffocation-watch.js";
import { BreathWatch } from "./agent/breath-watch.js";
import { HungerWatch } from "./agent/hunger-watch.js";
import { DeliveryRunner } from "./skills/delivery.js";
import { OrganizeStorageRunner } from "./skills/organize-storage.js";
import { BaseBuilderRunner, baseLayoutFor } from "./skills/base.js";
import { StockpileManager } from "./agent/maintenance.js";
import { LlamaClient } from "./llm/client.js";
import { createPublicModel } from "./llm/public-model.js";
import { DecisionMaker } from "./llm/decider.js";
import { Planner } from "./agent/planner.js";
import { DebugLog } from "./llm/debug-log.js";
import { ToolRegistry } from "./tools/registry.js";
import { registerMovementTools } from "./tools/movement.js";
import { registerBootstrapTools } from "./tools/bootstrap.js";
import { registerResourceTools } from "./tools/resources.js";
import { registerStorageTools } from "./tools/storage.js";
import { registerBaseTools } from "./tools/base.js";
import { registerBuildDesignTool } from "./tools/build-design.js";
import { registerAcquisitionTools } from "./tools/acquire.js";
import { registerFoodTools } from "./tools/food.js";
import { registerCombatTools } from "./tools/combat.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerDeliveryTools } from "./tools/delivery.js";
import { registerUtilityTools } from "./tools/utility.js";
import { registerMemoryTools } from "./tools/memory.js";
import { registerTerrainTools } from "./tools/terrain.js";
import { TaskOutcomeTracker } from "./status/outcomes.js";
import { buildStatusSnapshot } from "./status/snapshot.js";
import { StatusServer } from "./status/server.js";
import { ConnectionStateMachine } from "./agent/connection-state.js";
import { stopWorldPrimitives } from "./agent/world-actions.js";
import { EventHistory } from "./dashboard/event-history.js";
import { DashboardTelemetryCollector } from "./dashboard/telemetry.js";
import { startDashboard } from "./dashboard/lifecycle.js";
import { ViewerManager } from "./dashboard/viewer.js";
import { createPrismarineViewerAdapter } from "./dashboard/prismarine-adapter.js";
import { cachedPublicState } from "./dashboard/public-state.js";
import { createViewerChat } from "./dashboard/viewer-chat.js";
import { createViewerCommand } from "./dashboard/viewer-command.js";
import { StoryFeed } from "./dashboard/story.js";
import { StoryRepository } from "./memory/story.js";
import { CommandTracker, createJobControl, projectJobs } from "./dashboard/jobs.js";
import { projectGearDetail, storedContents } from "./dashboard/gear.js";
import { readOwnerMap, RouteTracker } from "./dashboard/owner-map.js";
import { cachedPublicMinimap } from "./dashboard/public-minimap.js";
import { botHomeViewWorld, cachedHomeView } from "./dashboard/public-home-view.js";
import { createBuildPreview, createPreviewStart } from "./dashboard/build-preview.js";
import { readHistory, type UnresolvedProblem } from "./dashboard/history.js";
import { TaskStatus } from "./agent/task.js";
import { createWorldStatsReader } from "./dashboard/world-stats.js";
import { BroadcastTracker, readServerPlayerNames, VITALS_INTERVAL_MS } from "./dashboard/broadcast-inputs.js";
import type { DashboardSnapshot } from "./dashboard/types.js";
import { enableCreativeFlight } from "./minecraft/mode.js";
import { DestructiveAuthorizationRegistry } from "./policy/destructive-authorization.js";
import { mineshaftExitRoute, TerrainProjectRunner } from "./skills/terrain-project.js";
import { setEscapeRouteProvider, setMovementHold, setPickaxeFallback, setHomingRecovery, setOwnBlockOracle, setProtectedBreakCells } from "./minecraft/movement.js";
import { setBlockLedgerObserver } from "./minecraft/primitives.js";
import { PlacedBlocksRepository } from "./memory/placed-blocks.js";
import { craftPickaxeInField, recoverSuppliesInField } from "./skills/field-craft.js";
import { normalizeDimension } from "./minecraft/protection.js";
import { SurvivalInterruptCoordinator } from "./agent/survival-interrupts.js";
import { WorkSafetyCoordinator } from "./agent/work-safety.js";
import { ShutdownCoordinator, withTimeout } from "./agent/shutdown.js";

const config = loadConfig(process.env.BLOCKHEAD_CONFIG ?? "config/minecraft.yaml");
const connectionState = new ConnectionStateMachine();

// Process-lifetime services. Only the bot session (below) is rebuilt per
// connection attempt; the DB, scheduler, and memory are opened once so a long
// server outage does not reopen SQLite and re-run migrations on every retry.
const bus = new EventBus();
const eventHistory = new EventHistory({ bus });
const db = new AppDatabase(config.storage?.db_path ?? "data/blockhead.db");
db.runMigrations(MIGRATIONS);
// Research-sandbox traces (src/trace/): one `runs` row per process, spans
// batched into SQLite about once a second. Observation only; a trace write
// failure is logged and dropped, never surfaced to the agent.
const traceStore = new SqliteTraceStore(db.sql);
/** Spans and no-op counters older than this are pruned at startup and hourly. */
const TRACE_RETENTION_MS = 14 * 24 * 60 * 60_000;
const run = newRunMetadata({
  config,
  worldKey: config.server.world_key ?? null,
  model: config.dashboard?.public_viewer?.model_label ?? null,
  mode: process.env.BLOCKHEAD_RUN_MODE === "eval" ? "eval" : "live",
});
traceStore.startRun(run);
onRunModel((model) => traceStore.noteModel(run.runId, model));
let traceErrorsLogged = 0;
const tracer = new Tracer({
  runId: run.runId,
  sink: traceStore,
  onError: (error) => { if (traceErrorsLogged++ < 5) logger.warn({ err: String(error) }, "trace write failed; spans dropped"); },
});
installTracer(tracer);
logger.info({ runId: run.runId, gitSha: run.gitSha, configHash: run.configHash.slice(0, 12), mode: run.mode }, "run started");
const pruneTraces = (): void => {
  try {
    const pruned = traceStore.prune(new Date(Date.now() - TRACE_RETENTION_MS).toISOString());
    const stats = tracer.stats;
    logger.info({ prunedSpans: pruned.spans, prunedNoops: pruned.noops, written: stats.written, dropped: stats.dropped, noops: stats.noops }, "trace retention pass");
  } catch (error) {
    logger.warn({ err: String(error) }, "trace retention pass failed");
  }
};
pruneTraces();
const tracePruneTimer = setInterval(pruneTraces, 3_600_000);
tracePruneTimer.unref();
// The story feed persists so the viewer's history survives restarts.
const storyStore = new StoryRepository(db);
const storyFeed = new StoryFeed({ bus, store: storyStore });
const locations = new LocationsRepository(db);
const taskStore = new TasksRepository(db);
const buildProjects = new WorldProjectsRepository(db);
const actions = new ActionsRepository(db);
const backgroundFailures = new BackgroundFailuresRepository(db);
// Bound historical task growth before rehydrating the scheduler, so an old
// blocked task cannot be loaded into memory immediately before being pruned.
const taskRetentionCutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
taskStore.pruneSettled(taskRetentionCutoff, 32);
// Goal layer: process-lifetime coordinator (bus-driven, no bot) over the
// persisted goals table, so an active autonomous goal survives a restart.
// It is wired to the scheduler so replacing a goal cancels the superseded
// goal's tasks (active step cooperatively, queued steps outright).
const goalsRepo = new GoalsRepository(db);
const state = new AgentState({ bus, locations, config });
state.boot();
// Anti-loop watchdog (generic, above every skill): fingerprints each action
// (task type + normalized arguments), blocks an action that failed too many
// times for a cooldown window, and feeds the block reasons to the LLM.
const watchdog = new ActionWatchdog({
  maxFailures: config.watchdog?.max_failures,
  cooldownMs: (config.watchdog?.cooldown_seconds ?? 600) * 1000,
  persistence: actions,
  // A week-long loop (2026-11-08) never surfaced because each failure only
  // renewed a 10 minute block. Record where the bot was when it gave up.
  onEscalate: ({ action, failures, reason }) => {
    const liveBot = session?.bot;
    const self = liveBot?.entity?.position;
    logger.error({
      action, failures, reason, health: liveBot?.health, hunger: liveBot?.food,
      position: self === undefined ? null : { x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) },
    }, "ALERT: bot is stuck; an action keeps failing and needs intervention");
  },
});
watchdog.rehydrate();
const scheduler = new Scheduler({
  bus,
  tasks: taskStore,
  watchdog,
  worldActionTimeoutMs: config.world_actions?.timeout_ms,
});
scheduler.loadFromPersistence();
const destructiveAuthorizations = new DestructiveAuthorizationRegistry();
const buildProjectManager = new WorldProjectManager(buildProjects, scheduler, bus, destructiveAuthorizations, () => state.worldId);
// A dig that needs a pickaxe and has none (one broke mid-climb) makes one on the spot.
setPickaxeFallback((bot, signal) => craftPickaxeInField(bot, logger, signal));
setHomingRecovery((bot, signal) => recoverSuppliesInField(bot, logger, signal));
// The ledger of the bot's own blocks, which it may take back inside the
// protected home region (see policy/action-boundary).
const placedBlocks = new PlacedBlocksRepository(db);
setBlockLedgerObserver((bot, cell, blockName) => {
  const worldId = state.worldId;
  if (worldId === null) return;
  const dimension = normalizeDimension(bot.game?.dimension ?? "");
  if (blockName === null) placedBlocks.forget(worldId, dimension, cell);
  else placedBlocks.record(worldId, dimension, cell, blockName);
});
// The home base's cells, cached per home: its floor no route may dig, and
// none of it is fair game for a pocket escape.
let homeBaseCells: { key: string; all: Set<string>; floor: Set<string> } | null = null;
function baseCellsForHome(): { all: Set<string>; floor: Set<string> } | null {
  const home = state.home;
  if (home === null) return null;
  const key = `${home.dimension}:${Math.floor(home.x)},${Math.floor(home.y)},${Math.floor(home.z)}`;
  if (homeBaseCells?.key !== key) {
    const layout = baseLayoutFor(home);
    const k = (c: { x: number; y: number; z: number }): string => `${c.x},${c.y},${c.z}`;
    const floor = new Set([...layout.floorCells, layout.doorCells[0]!.offset(0, -1, 0)].map(k));
    const all = new Set([...floor, ...layout.wallCells.map(k), ...layout.roofCells.map(k), ...layout.doorCells.map(k), ...layout.chestSlots.map(k), k(layout.tableSlot), k(layout.furnaceSlot)]);
    homeBaseCells = { key, all, floor };
  }
  return homeBaseCells;
}
const sameDimensionAsHome = (bot: Bot): boolean => state.home !== null
  && normalizeDimension(bot.game?.dimension ?? "") === normalizeDimension(state.home.dimension);
setProtectedBreakCells((bot) => (sameDimensionAsHome(bot) ? baseCellsForHome()?.floor ?? null : null));
// Escaping a pocket may cut through the bot's own blocks, never a container,
// bed, door or station, nor the home base itself.
const KEEP_OWN_BLOCK = /chest|barrel|shulker|_bed$|_door$|trapdoor|fence_gate|crafting_table|furnace|smoker|anvil|enchanting|brewing|torch|lantern/;
setOwnBlockOracle((bot, cell, blockName) => {
  const worldId = state.worldId;
  if (worldId === null || KEEP_OWN_BLOCK.test(blockName)) return false;
  if (sameDimensionAsHome(bot) && baseCellsForHome()?.all.has(`${cell.x},${cell.y},${cell.z}`) === true) return false;
  return placedBlocks.placedHere(worldId, normalizeDimension(bot.game?.dimension ?? ""), cell, blockName);
});
// Failed branch-mine stair starts outlive restarts (a day, newest 64).
setFailedStairStore({
  list: (bot) => {
    const worldId = state.worldId;
    if (worldId === null) return [];
    const dimension = normalizeDimension((bot as Bot).game?.dimension ?? "");
    const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const rows = db.sql.prepare("SELECT x, y, z FROM failed_stair_starts WHERE world_id = ? AND dimension = ? AND failed_at >= ? ORDER BY failed_at DESC LIMIT 64")
      .all(worldId, dimension, since) as Array<{ x: number; y: number; z: number }>;
    return rows.map((row) => new Vec3(row.x, row.y, row.z));
  },
  add: (bot, at) => {
    const worldId = state.worldId;
    if (worldId === null) return;
    const dimension = normalizeDimension((bot as Bot).game?.dimension ?? "");
    db.sql.prepare(`INSERT INTO failed_stair_starts (world_id, dimension, x, y, z, failed_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(world_id, dimension, x, y, z) DO UPDATE SET failed_at = excluded.failed_at`)
      .run(worldId, dimension, Math.floor(at.x), Math.floor(at.y), Math.floor(at.z), new Date().toISOString());
  },
});
// Any trip that starts deep in a shaft the bot dug climbs out by its steps.
setEscapeRouteProvider((position, dimension) => {
  for (const project of buildProjects.loadMineshafts(config.server.world_key, normalizeDimension(dimension))) {
    if (project.payload.type !== "terrain") continue;
    const route = mineshaftExitRoute(project.payload.plan, position);
    if (route !== null) return route;
  }
  return null;
});
const rehydratedProjects = buildProjectManager.rehydrateAll();
const survivalInterrupts = new SurvivalInterruptCoordinator({ bus, scheduler, projects: buildProjectManager });
// A blasted home chest leaves its contents on the ground for five minutes:
// interrupt ordinary work to pick them up (tidy_home gathers home drops first).
bus.on("home.spill", ({ x, y, z, was }) => {
  scheduler.enqueue({
    type: "tidy_home",
    priority: TaskPriority.INTERRUPT,
    source: "system",
    objective: `Pick up what spilled from the ${was} at ${x}, ${y}, ${z}.`,
    parameters: { spill: true },
    workKey: "tidy-home-spill",
  });
  scheduler.claim();
});
const goals = new GoalManager({ bus, goals: goalsRepo, scheduler });
// Stuck work explains itself ("Need 18 glass; missing 18 sand. I can gather
// it.") and waits for the owner's "go ahead" or "change the plan".
const blockers = new BlockerDesk({ bus, scheduler, buildProjects: buildProjectManager, goals, announce: (message) => announceProject(message) });
blockers.adopt(rehydratedProjects.builds);
// Each command sent from the viewer is followed to the work it started.
const commandTracker = new CommandTracker({ bus, db, scheduler, task: (id) => taskStore.get(id), goals: () => goals, goal: (id) => goalsRepo.get(id) });

// Phase 4: the LLM only selects registered high-level tools; deterministic
// code (the movement tools) performs the mechanics.
const registry = new ToolRegistry();
registerMovementTools(registry);

const llm = config.llm ?? {
  base_url: "http://127.0.0.1:8080",
  request_timeout_ms: 30000,
  http_retries: 1,
  schema_retries: 1,
  chat_template_kwargs: true,
  max_tokens: 512,
  extra_body: undefined as Record<string, unknown> | undefined,
  model: undefined as string | undefined,
  api_key_env: undefined as string | undefined,
};
const debugLog = new DebugLog();
const llmApiKey = llm.api_key_env !== undefined ? process.env[llm.api_key_env] : undefined;
if (llm.api_key_env !== undefined && (llmApiKey === undefined || llmApiKey.length === 0)) {
  logger.warn({ env: llm.api_key_env }, "llm.api_key_env is unset; sending LLM calls without a bearer token");
}
const client = new LlamaClient({
  baseUrl: llm.base_url,
  timeoutMs: llm.request_timeout_ms,
  maxRetries: llm.http_retries,
  model: llm.model,
  chatTemplateKwargs: llm.chat_template_kwargs,
  maxTokens: llm.max_tokens,
  extraBody: llm.extra_body,
  headers: llmApiKey !== undefined && llmApiKey.length > 0 ? { Authorization: `Bearer ${llmApiKey}` } : undefined,
  onFailure: (failure) => debugLog.write({ event: `llm_${failure.kind}`, ...failure }),
});
const bootstrapStages = new BootstrapRepository(db);
const skills = new SkillsRepository(db);
// Phase 13 (spec 20.2 / 42): recent skill-library runs seed the decision
// few-shots when available (static prompts/decision.md examples fill the rest).
const decider = new DecisionMaker({ client, registry, debugLog, maxRetries: llm.schema_retries, skills });
// Research sandbox P6: planner mode is opt-in (`llm.mode: planner`); rails
// mode (the default) never constructs it, so production is unchanged.
const planner = config.llm?.mode === "planner"
  ? new Planner({ bus, scheduler, decider, maxRecoveries: config.llm.planner_max_recoveries })
  : undefined;
if (planner !== undefined) logger.info({ maxRecoveries: config.llm?.planner_max_recoveries }, "llm planner mode on");

const storage = new StorageRepository(db);
const sites = new ResourceSitesRepository(db);
const deaths = new DeathEventsRepository(db);
// Deaths in the last hour still mark their sites after a restart.
if (state.worldId !== null) {
  for (const death of deaths.list(state.worldId, 20)) {
    const age = Date.now() - Date.parse(death.createdAt);
    if (Number.isFinite(age) && age < DEATH_ZONE_MS) dangerZones.add(death, "died here", DEATH_ZONE_MS - age, DEATH_ZONE_RADIUS);
  }
}

// Tool registration is process-lifetime: the registry rejects duplicates and
// both registration functions resolve their per-session runners through the
// tool context at call time, so reconnect builds no stale registrations.
registerBootstrapTools(registry);
registerResourceTools(registry, scheduler);
// Phase 11: storage tools (spec 14.4). Like the others, registered once; the
// repository and scheduler are process-lifetime singletons.
registerStorageTools(registry, scheduler, storage, locations);
// Central stockpile base: the shed the chests, table, and furnace stockpile in.
registerBaseTools(registry, scheduler, buildProjectManager);
registerBuildDesignTool(registry, scheduler, buildProjectManager);
// Phase 13 (spec 14): the expanded tool set. Handlers enqueue FOREGROUND
// scheduler tasks exactly like the resource tools; every mechanic stays in
// deterministic skills. The memory/location tools act on the repository.
registerAcquisitionTools(registry, scheduler);
registerFoodTools(registry, scheduler);
registerCombatTools(registry, scheduler);
registerNavigationTools(registry, scheduler, locations);
registerDeliveryTools(registry, scheduler);
registerUtilityTools(registry, scheduler, deaths);
registerMemoryTools(registry, locations);
registerTerrainTools(registry, scheduler, buildProjectManager);
// Goal layer: start_goal / cancel_goal turn owner objectives into the one
// persistent autonomous goal the background driver pursues.
registerGoalTools(registry, goals);

// Phase 10: death coordination is bus-only (no bot), so one instance outlives
// connection attempts and recovery tracking survives a reconnect.
const deathManager = new DeathRecoveryManager({ bus, scheduler, state, deaths, config, logger, bootstrapOwnsKit: () => currentBootstrap !== null && currentBootstrap.currentStage !== null && currentBootstrap.currentStage !== BootstrapStage.NORMAL_OPERATION });
const taskOutcomes = new TaskOutcomeTracker({ bus });

// Long projects run across many slices; tell the owner when one finishes or
// stalls instead of leaving them to guess from silence.
function announceProject(message: string): void {
  try { session?.bot.chat(message); } catch { /* chat is best effort */ }
}
bus.on("world_project.completed", ({ project }) => {
  if (project.source !== "user") return;
  const checked = typeof project.verificationState.verified === "number" ? ` (${project.verificationState.verified} cells checked)` : "";
  announceProject(`Finished the ${project.kind}${checked}.`);
});
bus.on("world_project.blocked", ({ project }) => {
  if (project.source !== "user") return;
  announceProject(`The ${project.kind} is stuck: ${project.lastError ?? "unknown problem"}. Tell me to try again once it's sorted.`);
});
bus.on("build_project.verified", ({ project }) => {
  if (project.source !== "user") return;
  announceProject(`The ${project.structureType.replace(/_/g, " ")} is finished and checked.`);
});
const processStartedAt = Date.now();
let statusServer: StatusServer | null = null;
let dashboardServer: ReturnType<typeof startDashboard> = null;
const redactedViewerState = cachedPublicState((): DashboardSnapshot | Promise<DashboardSnapshot> => dashboardTelemetry.snapshot());
const publicAdmission = createPublicAdmission({
  session: () => session,
  connectionReady: () => connectionState.state === "READY",
  retreatHealth: () => config.policy?.health_retreat_threshold ?? 8,
  inDeathLoop: () => deathManager.inDeathLoop,
  scheduler,
  currentProject: () => buildProjectManager.currentProjectForBackground(),
  decisionThinking: () => decider.activity.thinking,
  activeGoal: () => goals.active(),
  bootstrapComplete: () => currentBootstrap !== null && !currentBootstrap.isRunning && currentBootstrap.completedStage === BootstrapStage.NORMAL_OPERATION,
});
const publicGestures = new PublicActionController({
  session: () => session?.bot ?? null,
  safe: gestureSafety(publicAdmission),
  tryRun: (signal, action) => scheduler.tryPublicWorldAction(signal, action),
});
// Public model answers go through the Aegis firewall on their own base URL.
// Owner and autonomous calls above keep using llm.base_url, unfiltered.
// See llm/public-model.ts for the enforcement, redirect, retry and settlement rules.
const publicModelConfig = config.dashboard?.public_viewer.interactions.model_questions;
const publicModel = publicModelConfig?.enabled
  ? createPublicModel({
    baseUrl: publicModelConfig.base_url,
    directBaseUrl: llm.base_url,
    timeoutMs: publicModelConfig.request_timeout_ms,
    onFailure: (failure) => debugLog.write({ event: `public_llm_${failure.kind}`, attempt: failure.attempt }),
  })
  : null;
if (publicModelConfig?.enabled && !publicModel) logger.error("model_questions.base_url must point at the Aegis firewall, not llm.base_url or an alias of it; public questions stay rules-based");
if (publicModel) {
  void publicModel.firewall.ensureReady().then(
    () => logger.info({ firewall: publicModel.firewall.status() }, "public model firewall ready"),
    () => logger.warn({ firewall: publicModel.firewall.status() }, "public model firewall not ready; public questions stay rules-based until it is"),
  );
}
const publicInteractions: PublicInteractions = new PublicInteractions({
  config: config.dashboard?.public_viewer.interactions ?? { questions_enabled: false, actions_enabled: false },
  gestures: publicGestures,
  ...(publicModel ? { modelAnswer: publicModel.answer, modelStatus: () => publicModel.firewall.status() } : {}),
  facts: () => ({
    connected: connectionState.state === "READY" && !!session?.bot.entity,
    health: session?.bot.health ?? null, hunger: session?.bot.food ?? null, time: state.timePhase,
    activity: publicGestures.available() ? "idle" : "working", actions: publicInteractions.availability().actions,
  }),
  log: record => logger.info(record, "public interaction"),
});
bindPublicSafetyInterrupts(bus, () => publicInteractions.cancel());
const viewerCommand = createViewerCommand({ deliver: (text) => {
  // Tracking starts first: delivery runs the command synchronously and
  // the tasks it enqueues must find their command open.
  const id = commandTracker.begin(text);
  try { deliverOwnerCommand(text); } catch (error) { commandTracker.discard(id); throw error; }
} });
const viewerAdapter = createPrismarineViewerAdapter({
  host: config.dashboard?.viewer_host ?? "127.0.0.1",
  publicViewer: config.dashboard?.public_viewer?.enabled === true
    ? { port: config.dashboard.public_viewer.port, maxConnections: config.dashboard.public_viewer.max_connections }
    : null,
  // Redacted allowlist of the dashboard snapshot; see dashboard/public-state.ts.
  publicInteractions,
  publicState: async () => ({ ...await redactedViewerState(), interactions: publicInteractions.availability() }),
  // The broadcast minimap: the private map's source, projected coarse and Bob-relative, shared for 2 s.
  publicMinimap: cachedPublicMinimap(() => readOwnerMap({ db, worldId: state.worldId, bot: session?.bot ?? null, routes: session?.routes ?? null, build: null, homeAndRouteOnly: true })),
  // The picture of home under the broadcast's minimap, rendered from the loaded world at most every 90 s while watched.
  publicHomeView: cachedHomeView(() => {
    const bot = session?.bot ?? null;
    const { home } = readOwnerMap({ db, worldId: state.worldId, bot, routes: null, build: null, homeAndRouteOnly: true });
    return { home, world: bot === null || home === null ? null : botHomeViewWorld(bot) };
  }, { onError: (error) => logger.warn({ err: String(error) }, "home view render failed") }),
  // Read-only viewer Q&A on the private shell: snapshot in, text out, no tools.
  chat: createViewerChat({ complete: (messages) => client.complete(messages), snapshot: (): DashboardSnapshot | Promise<DashboardSnapshot> => dashboardTelemetry.snapshot() }),
  command: viewerCommand,
  privateApi: {
    job: createJobControl({ scheduler, goals, blockers, builds: buildProjectManager }),
    preview: async (body) => {
      const result = await buildPreview(body);
      return result.ok ? { status: 200, body: { preview: result.preview, changes: result.changes } } : { status: result.status, body: { error: result.error } };
    },
    previewStart: createPreviewStart({ preview: (body) => buildPreview(body), send: viewerCommand }),
    history: async (since) => ({ status: 200, body: readHistory(storyStore, since, unresolvedProblems()) }),
    map: async () => {
      const project = buildProjectManager.currentProject()?.project ?? null;
      return { status: 200, body: readOwnerMap({
        db, worldId: state.worldId, bot: session?.bot ?? null, routes: session?.routes ?? null,
        build: project === null ? null : { ...project.origin, label: `Build: ${(project.userGoal || project.structureType).replace(/_/g, " ")}` },
      }) };
    },
  },
  logger,
});
const viewerManager = new ViewerManager({
  enabled: config.dashboard?.viewer_enabled ?? false,
  port: config.dashboard?.viewer_port ?? 3001,
  distance: config.dashboard?.viewer_distance ?? 6,
  dashboardPort: config.dashboard?.port ?? 3000,
  adapter: viewerAdapter,
  logger,
});

// The live bot session. `shutdown` and the bootstrap-resume hooks act on the
// session currently being attempted; between attempts this is null.
interface Session {
  bot: Bot;
  background: BackgroundManager;
  /** Phase 12: session-scoped hostile sensor feeding the dashboard. */
  hostile: HostileTracker;
  publicSafety: PublicSafetyObservations;
  publicProtocol: PublicProtocolObservations;
  /** Phase 12: session-scoped stockpile manager (dashboard readout). */
  maintenance: StockpileManager;
  dispatcher: TaskDispatcher;
  /** Fights back when a hostile attacks or closes in. */
  selfDefense: SelfDefenseReflex;
  workSafety: WorkSafetyCoordinator;
  /** Digs in for the night when there is no bed to sleep in. */
  nightShelter: NightShelterWatch;
  /** Walked trail and planned path for the private viewer's map. */
  routes: RouteTracker;
}
let session: Session | null = null;
let currentBootstrap: BootstrapRunner | null = null;

// Phase 1 dashboard telemetry is process-lifetime and read-only. It is
// constructed now so future dashboard transports can consume the same
// reconnect-safe snapshot without owning or mutating agent services.
// Lifetime stats for the viewer: the server's stats file (read-only) plus
// SELECT-only counts from SQLite.
const countCompletedBuilds = db.sql.prepare("SELECT COUNT(*) AS n FROM build_projects WHERE status = 'completed'");
const countDeaths = db.sql.prepare("SELECT COUNT(*) AS n FROM death_events WHERE world_id = ?");
const minecraftServerDir = config.dashboard?.minecraft_server_dir?.replace(/^~(?=\/)/, homedir()) ?? null;
const worldStats = createWorldStatsReader({
  serverDir: minecraftServerDir,
  username: config.server.username,
  dbCounts: () => ({
    buildsCompleted: (countCompletedBuilds.get() as { n: number }).n,
    deaths: state.worldId === null ? 0 : (countDeaths.get(state.worldId) as { n: number }).n,
  }),
  onError: (error) => logger.debug({ err: String(error) }, "world stats unavailable"),
});
// Broadcast inputs: a one-hour vitals ring sampled once a minute, and every
// player name seen (server lists, tab list, chat), so the public thinking
// filter keeps rejecting a name after that player leaves. Memory only.
const broadcastTracker = new BroadcastTracker();
function sampleBroadcast(): void {
  try {
    const bot = session?.bot;
    const connected = bot !== undefined && bot.entity !== null && bot.entity !== undefined;
    broadcastTracker.sampleVitals(Date.now(), connected ? state.self.health : null, connected ? state.self.food : null);
    broadcastTracker.noteNames([...readServerPlayerNames(minecraftServerDir), ...(connected ? Object.keys(bot.players ?? {}) : [])]);
  } catch (error) {
    logger.debug({ err: String(error) }, "broadcast sample failed");
  }
}
sampleBroadcast();
const broadcastSampler = setInterval(sampleBroadcast, VITALS_INTERVAL_MS);
broadcastSampler.unref();
bus.on("chat.command", ({ from }) => broadcastTracker.noteNames([from]));
// A bot standing still for most of an hour is stuck on a stale world; the
// reconnect loop brings it back with fresh chunks (see stall-watch.ts).
const stallWatch = new StallWatch();
bus.on("task.completed", () => stallWatch.reset());
const stallSampler = setInterval(() => {
  const bot = session?.bot;
  const self = bot?.entity?.position;
  if (bot === undefined || self === undefined || self === null || connectionState.state !== "READY") {
    stallWatch.reset();
    return;
  }
  // Company is a reason to stand still: the owner may have said to wait.
  const company = Object.values(bot.players ?? {}).some((player) => player.username !== bot.username
    && player.entity?.position !== undefined && player.entity.position.distanceTo(self) <= 32);
  if (company || bot.isSleeping) {
    stallWatch.reset();
    return;
  }
  if (!stallWatch.check(Date.now(), self)) return;
  logger.error({ position: { x: Math.floor(self.x), y: Math.floor(self.y), z: Math.floor(self.z) }, active: scheduler.active?.type ?? null },
    "stall: no movement for 45 minutes; reconnecting to resync the world");
  try { bot.quit("resyncing after a stall"); } catch { /* socket may already be gone */ }
}, 60_000);
stallSampler.unref();
const dashboardTelemetry = new DashboardTelemetryCollector({
  config,
  startedAtMs: processStartedAt,
  bot: () => session?.bot ?? null,
  maintenance: () => session?.maintenance ?? null,
  hostile: () => session?.hostile ?? null,
  state,
  scheduler,
  buildProjects: buildProjectManager,
  worldProjects: buildProjectManager,
  goals: () => goals,
  blockers,
  decider,
  client,
  eventHistory,
  story: storyFeed,
  worldStats: worldStats.current,
  broadcast: broadcastTracker,
  viewer: () => viewerManager.telemetry(),
  jobs: () => projectJobs({ scheduler, goals, projects: () => buildProjectManager.unfinishedProjects(), blockers: () => blockers.openBlockers() }, commandTracker.view()),
  gear: () => {
    const bot = session?.bot;
    if (bot === undefined || bot.entity === null || bot.entity === undefined) return null;
    const home = homeStored();
    return projectGearDetail({ bot, stored: home.stored, storageSeenAt: home.seenAt, targets: session?.maintenance.snapshot?.targets ?? null });
  },
});

/** What the home chests held when last opened. */
function homeStored(): ReturnType<typeof storedContents> {
  if (state.worldId === null) return { stored: null, seenAt: null };
  try { return storedContents(storage.list(state.worldId)); } catch { return { stored: null, seenAt: null }; }
}

const buildPreview = createBuildPreview({
  bot: () => session?.bot ?? null,
  state,
  config,
  projects: buildProjectManager,
  validateArgs: (tool, args) => registry.validateArgs(tool, args),
  stored: () => homeStored().stored,
});

/** Problems still open right now, for the viewer's "since your last visit". */
function unresolvedProblems(): UnresolvedProblem[] {
  const problems: UnresolvedProblem[] = [];
  if (session === null) problems.push({ kind: "system", title: "CobbleBob is offline", detail: connectionState.state, since: null });
  if (deathManager.inDeathLoop) problems.push({ kind: "system", title: "Death-loop brake is on", detail: "Recovery trips are paused after repeated deaths at one spot.", since: null });
  if (client.healthState === "failing") problems.push({ kind: "system", title: "The language model is failing", detail: client.lastFailure?.error ?? null, since: client.lastFailure === null ? null : new Date(client.lastFailure.at).toISOString() });
  const offers = blockers.openBlockers();
  for (const offer of offers) problems.push({ kind: "blocker", title: offer.summary, detail: "Open it in Jobs to go ahead or change the plan.", since: new Date(offer.openedAt).toISOString(), ref: `blocker:${offer.id}` });
  const project = buildProjectManager.currentProject()?.project ?? null;
  if (project !== null && project.status === "blocked" && !offers.some((offer) => offer.subject.kind === "build" && offer.subject.projectId === project.id)) {
    problems.push({ kind: "build", title: `The ${(project.userGoal || project.structureType).replace(/_/g, " ").replace(/\.$/, "")} is blocked`, detail: project.lastError ?? null, since: project.updatedAt, ref: `build:${project.id}` });
  }
  for (const task of scheduler.queued) {
    if (task.status === TaskStatus.BLOCKED) problems.push({ kind: "task", title: task.objective, detail: task.lastError ?? "blocked", since: task.lastProgressAt ?? task.createdAt, ref: `task:${task.id}` });
    else if (task.heldAt !== undefined) problems.push({ kind: "task", title: task.objective, detail: "Paused by you; resume it from Jobs.", since: task.heldAt, ref: `task:${task.id}` });
  }
  const goal = goals.active();
  if (goal?.pausedAt !== undefined) problems.push({ kind: "goal", title: goal.description, detail: "Goal paused by you.", since: goal.pausedAt, ref: `goal:${goal.id}` });
  return problems;
}

// Phase 12 (spec 33): the development dashboard runs for the whole process,
// across connect attempts, and reads session state through getters. It owns
// the terminal only when stdout is a TTY and the config allows it.
const tui = new TuiApp({
  bus,
  state,
  scheduler,
  decider,
  client,
  config,
  bot: () => session?.bot ?? null,
  maintenance: () => session?.maintenance ?? null,
  hostile: () => session?.hostile ?? null,
  goals: () => goals,
});
if (shouldEnableTui(config, detectStdoutIsTty())) {
  setLogEcho(false);
  tui.start();
}

statusServer = new StatusServer({
  operatorToken: process.env.BLOCKHEAD_OPERATOR_TOKEN,
  host: config.status?.host ?? "127.0.0.1",
  port: config.status?.port ?? 8155,
  logger,
  status: () => buildStatusSnapshot({
    startedAtMs: processStartedAt,
    player: session?.bot.username ?? null,
    connected: session?.bot.entity !== null && session?.bot.entity !== undefined,
    serverObservationAgeMs: session?.publicSafety.diagnostics().serverAgeMs ?? null,
    state: { self: state.self, timePhase: state.timePhase },
    scheduler,
    goal: goals.active(),
    queuedGoals: goals.queued(),
    decider,
    client: { endpoint: client.endpoint, modelName: client.modelName, healthState: client.healthState, reachable: client.healthState === "unknown" ? null : client.healthState === "ok", lastSuccessAt: client.lastSuccessAt, consecutiveFailures: client.consecutiveFailures, lastFailure: client.lastFailure, usage: client.usage },
    inDeathLoop: deathManager.inDeathLoop,
    outcomes: taskOutcomes,
    buildProjects: buildProjectManager,
  }),
  operator: {
    // Local operator channel: identical to the owner typing in chat, so the
    // whole deterministic + LLM command path is exercised.
    command: deliverOwnerCommand,
    publicInteractions: {
      // Private loopback GET only. Never pass these observations to public facts/state.
      status: () => ({
        ...(publicInteractions.diagnostics() as Record<string, unknown>),
        modelQueue: client.queueState,
        viewer: viewerAdapter.diagnostics(),
        admission: publicAdmission(session?.bot ?? null, true),
        // Hello and wave use the still threat profile; `admission` above is the strict turn profile.
        admissionStill: publicAdmission(session?.bot ?? null, true, "still"),
        physical: session ? assessPublicPhysicalState(session.bot, config.policy?.health_retreat_threshold ?? 8, true) : null,
        threats: session ? assessPublicThreatState(session.bot) : null,
        threatsStill: session ? assessPublicThreatState(session.bot, "still") : null,
        freshness: session?.publicSafety.diagnostics() ?? null,
        protocol: session?.publicProtocol.snapshot() ?? null,
      }),
      configure: raw => publicInteractions.configure(raw),
    },
  },
});
if (config.status?.enabled ?? true) statusServer.start();

function deliverOwnerCommand(text: string): string {
  publicInteractions.cancel();
  const bot = session?.bot;
  if (bot === undefined || bot.entity === null || bot.entity === undefined) throw new Error("bot not connected");
  if (text.length === 0) throw new Error("empty command");
  (bot.emit as (event: string, ...args: unknown[]) => boolean)("chat", config.agent?.owner ?? "Corey", text, null, null, null);
  return `delivered as ${config.agent?.owner ?? "Corey"}: ${text}`;
}

dashboardServer = startDashboard({
  enabled: config.dashboard?.enabled ?? true,
  host: config.dashboard?.host ?? "127.0.0.1",
  port: config.dashboard?.port ?? 3000,
  logger,
  snapshot: () => dashboardTelemetry.snapshot(),
});

// Keep the redacted status/Q&A shell available before the first bot connection and between sessions.
void viewerAdapter.startPublicShell({ port: config.dashboard?.viewer_port ?? 3001, dashboardPort: config.dashboard?.port ?? 3000 })
  .catch((error: unknown) => logger.warn({ err: String(error) }, "public viewer shell unavailable"));

process.on("exit", () => {
  taskOutcomes.dispose();
  eventHistory.dispose();
  storyFeed.dispose();
});

// Phase 8: bootstrap yielded to user work resumes when that work settles —
// the runner is idempotent and resumes from the persisted stage boundary.
const resumeBootstrapIfPending = (): void => {
  if (shuttingDown()) return;
  if (currentBootstrap !== null && currentBootstrap.currentStage !== null) {
    void currentBootstrap.run().catch((err: unknown) => {
      if (String(err).includes("yielded to owner work")) logger.info("bootstrap paused for owner work");
      else logger.error({ err: String(err) }, "supervised bootstrap resume failed");
    });
  }
};
// Owner work and self-defense never wait behind a multi-minute bootstrap
// stage: a reflex queued behind the FOOD stage let a spider kill the bot.
bus.on("task.created", ({ task }) => {
  const urgent = task.source === "user" || task.priority >= TaskPriority.REFLEX;
  if (urgent && currentBootstrap?.isRunning === true) currentBootstrap.yieldNow();
});
bus.on("task.completed", resumeBootstrapIfPending);
bus.on("task.failed", resumeBootstrapIfPending);
bus.on("task.cancelled", resumeBootstrapIfPending);

// Process shutdown (SIGTERM from `systemctl --user stop`, Ctrl-C in a
// terminal). Every step is time-bounded and a hard timer backs the whole
// sequence: a skill that ignores its abort signal must not hold the process
// until systemd's stop timeout SIGKILLs it (2026-09-27 on maia). The maia
// unit's TimeoutStopSec is 10s; the step bounds below sum to ~7s.
const SHUTDOWN_HARD_TIMEOUT_MS = 8_000;
const shutdownCoordinator = new ShutdownCoordinator({
  logger,
  hardTimeoutMs: SHUTDOWN_HARD_TIMEOUT_MS,
  steps: () => {
    const active = session;
    const bootstrapRunner = currentBootstrap;
    return [
      {
        name: "stop background work",
        run: () => {
          // No new task may start while the active one drains: settling it
          // would otherwise claim the next queued task.
          publicInteractions.shutdown();
          clearInterval(broadcastSampler);
          clearInterval(stallSampler);
          scheduler.halt();
          viewerManager.stop();
          viewerAdapter.close();
          if (active !== null) {
            viewerManager.stopFor(active.bot);
            active.background.stop();
            active.hostile.detach();
            active.publicSafety.detach();
            active.publicProtocol.detach();
            active.selfDefense.detach();
            active.workSafety.detach();
            active.nightShelter.detach();
          }
          goals.dispose();
          survivalInterrupts.dispose();
        },
      },
      {
        name: "abort active task",
        timeoutMs: 3000,
        run: async () => {
          // A service restart is operational, not an owner cancellation:
          // pause (abort the run's signal) so the task stays resumable. A
          // task that never settles is still ACTIVE in SQLite, which the next
          // process rehydrates and resumes like a crash.
          scheduler.requestPause();
          await Promise.all([
            bootstrapRunner?.stop(),
            active?.dispatcher.waitForIdle(),
          ]);
        },
      },
      {
        name: "stop world primitives",
        timeoutMs: 1000,
        run: async () => { if (active !== null) await stopWorldPrimitives(active.bot); },
      },
      {
        name: "disconnect bot",
        timeoutMs: 2000,
        run: async () => {
          if (active === null) return;
          const bot = active.bot;
          const ended = new Promise<void>((resolve) => { bot.once("end", () => resolve()); });
          try { bot.quit("shutting down"); } catch { /* socket may already be gone */ }
          if (await withTimeout(ended, 1500) === "timeout") {
            // The server never acknowledged: drop the TCP connection.
            bot._client.socket?.destroy();
          }
        },
      },
      {
        name: "close servers",
        run: () => {
          statusServer?.stop();
          dashboardServer?.stop();
          tui.stop();
          taskOutcomes.dispose();
        },
      },
      {
        name: "close database",
        run: () => {
          clearInterval(tracePruneTimer);
          installTracer(null);
          tracer.close();
          try { traceStore.endRun(run.runId, new Date().toISOString()); } catch { /* best effort */ }
          const checkpoint = db.checkpoint();
          db.close();
          logger.info({ checkpoint }, "database checkpointed and closed");
        },
      },
      {
        name: "close logs",
        timeoutMs: 1000,
        run: async () => {
          logger.info("shutdown complete; exiting");
          await Promise.all([debugLog.close(), closeLogs()]);
        },
      },
    ];
  },
});
function shuttingDown(): boolean { return shutdownCoordinator.inProgress; }

process.on("SIGINT", () => shutdownCoordinator.handleSignal("SIGINT"));
process.on("SIGTERM", () => shutdownCoordinator.handleSignal("SIGTERM"));

/**
 * Build one full bot session (bot + its skill graph) and run it until the
 * connection ends. Returns whether CobbleBob ever reached spawn.
 */
async function runSession(): Promise<"spawned" | "never-connected"> {
  connectionState.transition("CONNECTING");
  const bot = createCobbleBob(config);
  let spawned = false;
  const onEnded = new Promise<void>((resolve) => {
    bot.once("end", () => resolve());
  });

  // Phase 5.6: the bootstrap state machine. The runner persists each completed
  // stage (spec 7.2), so a restart resumes from exactly where bootstrap stopped.
  // Completing the last stage persists NORMAL_OPERATION, the "bootstrap done"
  // signal Phase 7 stockpile maintenance hooks into.
  const bootstrap = new BootstrapRunner({
    bot,
    state,
    config,
    bus,
    scheduler,
    stages: bootstrapStages,
    storage,
    skills,
    logger,
    // Phase 8: yield between stages when any task is active (including a
    // rehydrated task resumed at spawn) or an interrupt is pending; the
    // persisted stage boundary makes a later resume safe.
    shouldYield: () => scheduler.active !== null || scheduler.interruptPending,
  });

  // Phase 6: resource gathering. The runner searches with the uniform radius
  // contract, gathers deterministically, returns home, deposits into the home
  // chest (spec 23), and records SkillSuccess entries (spec 20.2).
  const collect = new CollectResourceRunner({
    bot,
    state,
    config,
    bus,
    storage,
    sites,
    skills,
    logger,
    deaths,
  });

  // Phase 7: background stockpile maintenance + idle proposal (spec 4.3, 29).
  // The runners are deterministic skills; the manager measures carried + home-
  // chest stock and restores deficits at BACKGROUND priority, and the
  // coordinator runs the gated idle loop, including the restricted Section
  // 4.3.1 proposal when fully healthy.
  const food = new GatherFoodRunner({ bot, state, config, bus, storage, skills, logger, deaths });
  const torches = new EnsureTorchesRunner({ bot, state, config, bus, storage, skills, logger });
  const lightHome = new LightHomeRunner({
    bot, state, storage, torches, logger,
    reservedCells: () => buildProjectManager.reservedCells(),
    // Deaths of the last three days in home's dimension.
    hazards: () => {
      const home = state.home;
      if (state.worldId === null || home === null) return [];
      const since = Date.now() - 3 * 24 * 60 * 60_000;
      return deaths.list(state.worldId, 40)
        .filter((d) => normalizeDimension(d.dimension) === normalizeDimension(home.dimension) && Date.parse(d.createdAt) >= since);
    },
  });
  const tidyHome = new TidyHomeRunner({ bot, state, logger, placedBlocks });
  // The bot's own buildings: one at a time, sourced as goal work (not owner work).
  const developmentBuilds = {
    busy: () => {
      // A development build blocked (an obstruction, a failed acquisition)
      // would hold the one-building slot forever: retry it every 5 minutes.
      const village = (project: { structureType?: string; source: string }) => project.source === "goal" && project.structureType?.startsWith("village:") === true;
      buildProjectManager.retryBlocked(village, 5 * 60_000);
      return buildProjectManager.hasUnfinished(village);
    },
    count: () => buildProjectManager.countProjects("village:"),
    start: (building: string, design: Parameters<typeof buildProjectManager.createOrResume>[0]["design"], origin: Parameters<typeof buildProjectManager.createOrResume>[0]["origin"]) => {
      buildProjectManager.createOrResume({ userGoal: `Develop the land: build a ${building.replace("_", " ")}`, structureType: `village:${building}`, source: "goal", design, origin });
    },
  };
  // The tree farm's plots live as named locations ("tree_farm_1", ...) at
// their centres, so they survive restarts; saplings come from the chest.
const TREE_FARM_SAPLINGS = ["birch_sapling", "oak_sapling", "spruce_sapling", "acacia_sapling", "cherry_sapling"];
const treeFarmStore = {
  load: () => {
    const home = state.home;
    if (state.worldId === null || home === null) return [];
    const plots: { dx: number; dz: number }[] = [];
    for (let i = 1; i <= 8; i++) {
      const saved = locations.getNamedLocation(state.worldId, `tree_farm_${i}`);
      if (saved === null) break;
      plots.push({ dx: saved.x - Math.floor(home.x), dz: saved.z - Math.floor(home.z) });
    }
    return plots;
  },
  save: (plots: readonly { dx: number; dz: number }[]) => {
    const home = state.home;
    if (state.worldId === null || home === null) return;
    plots.forEach((plot, index) => locations.saveNamedLocation(state.worldId!, { dimension: home.dimension, name: `tree_farm_${index + 1}`, x: Math.floor(home.x) + plot.dx, y: Math.floor(home.y), z: Math.floor(home.z) + plot.dz }));
  },
  fetchSaplings: async (signal?: AbortSignal) => {
    for (const name of TREE_FARM_SAPLINGS) {
      const { withdrawn } = await withdrawFromHomeChest(bot, state, storage, name, 10, logger, signal);
      if (withdrawn > 0) return;
    }
  },
};
// A hoe needs carried wood; a spare hoe, or a log or two, from the chest.
const HOE_WOOD = [["iron_hoe", "stone_hoe", "wooden_hoe"], ["oak_log", "birch_log", "spruce_log", "dark_oak_log", "acacia_log", "jungle_log", "cherry_log", "mangrove_log", "oak_planks", "birch_planks", "spruce_planks"], ["oak_log", "birch_log", "spruce_log", "oak_planks", "birch_planks", "spruce_planks"]] as const;
const developLand = new DevelopLandRunner({ bot, state, logger, reservedCells: () => new Set([...buildProjectManager.reservedCells(), ...buildProjectManager.siteCells("village:", VILLAGE_SITE)]), builds: developmentBuilds, fetchDirt: async (count, signal) => {
  const { withdrawn } = await withdrawFromHomeChest(bot, state, storage, "dirt", count, logger, signal);
  // No dirt in the chest (none came with the move to the new home): dig the
  // rest nearby, or every field levelling failed "missing fill material" (12
  // times on 2026-12-14 before the watchdog stood it down).
  if (withdrawn < count && signal?.aborted !== true) {
    const carried = bot.inventory.items().filter((item) => item.name === "dirt").reduce((sum, item) => sum + item.count, 0);
    await collect.run("grass_block", carried + count - withdrawn, { userRequested: true, deliver: false });
  }
}, fetchWood: async (signal) => { await withdrawFirstOfEach(bot, state, storage, HOE_WOOD, logger, signal); }, treeFarm: treeFarmStore, failures: backgroundFailures, materialsAvailable: () => {
  const supplies: Record<string, number> = {};
  for (const chest of storage.list(state.worldId ?? 0)) {
    if (chest.dimension !== state.home?.dimension) continue;
    for (const [name, count] of Object.entries(chest.lastContents ?? {})) supplies[name] = (supplies[name] ?? 0) + count;
  }
  return supplies;
} });
  const maintenance = new StockpileManager({ bot, state, config, bus, storage, scheduler, collect, food, torches, logger });

  // Phase 11: storage organization (spec 14.4, 22). The runner measures every
  // registered home chest, creates new chests when storage is full or a
  // category is disorganized, and moves items into the chest of their
  // category. The LLM only picks the tools; every craft, placement, and move
  // is deterministic code.
  const organizeStorage = new OrganizeStorageRunner({ bot, state, config, bus, storage, skills, logger });

  // Central stockpile base (spec 4.3 "improve basic infrastructure"): the
  // builder measures the shed (plank walls, roof, door), gathers planks, and
  // places the missing cells. Chests, the table, and the furnace land on its
  // blueprint slots, so the stockpile grows at one centralized location
  // instead of a scatter pile at the home column.
  const buildBase = new BaseBuilderRunner({ bot, state, config, bus, skills, logger, collect });

  // Phase 10: death recovery (spec 26). A death is recorded (site, dimension,
  // time) and ordinary work pauses; on respawn an EMERGENCY-priority task runs
  // the deterministic value-ordered recovery sweep, records the outcome, and
  // re-equips before the scheduler resumes the paused work.
  const deathRecovery = new DeathRecoveryRunner({ bot, state, config, bus, storage, deaths, skills, logger });

  // Phase 13 (spec 14): the expanded skill set. `ensure_item` composes the
  // gather/hunt runners plus crafting and smelting; defense, utility, and
  // delivery runners cover the remaining tools. Every one is deterministic
  // and one-at-a-time; the LLM only picks the registered tool name.
  const ensureItem = new EnsureItemRunner({ bot, state, config, bus, storage, sites, skills, collect, food, logger });
  const netherPortal = new NetherPortalRunner({ bot, state, ensureItem, logger });
  maintenance.setCharcoalProducer((quantity, signals) => ensureItem.run("charcoal", quantity, { mode: "ensure", signals }));
  const defense = new DefenseRunner({ bot, state, config, bus, skills, logger });
  const utility = new UtilityRunner({ bot, state, config, storage, logger });
  const nightShelterRunner = new NightShelterRunner({ bot, logger, ownerWorkPending: () => ownerWorkPending(scheduler) });
  const delivery = new DeliveryRunner({ bot, state, config, storage, logger });

  // Phase 8: the single executor binding scheduler tasks to skills. Subscribes
  // to `task.activated`, so the preemption cascade starts the next task the
  // moment the previous one settles.
  const terrainProjects = new TerrainProjectRunner(bot, { logger });
  const workSafety = new WorkSafetyCoordinator({ bot, bus, scheduler, logger, ready: () => connectionState.state === "READY" });
  workSafety.attach();
  const dispatcher = new TaskDispatcher({ bus, scheduler, state, bot, config, maintenance, storage, collect, food, torches, lightHome, tidyHome, netherPortal, developLand, deathRecovery, organizeStorage, buildBase, ensureItem, defense, utility, nightShelter: nightShelterRunner, bootstrap, delivery, buildProjects: buildProjectManager, terrainProjects, destructiveAuthorizations, placedBlocks, watchdog, logger });

  const background = new BackgroundManager({ bot, state, config, bus, scheduler, maintenance, collect, decider, bootstrap, organizeStorage, buildBase, storage, tasks: taskStore, backgroundFailures, goals, blockers, buildProjects: buildProjectManager, lightHome, tidyHome, netherPortal, developLand, logger, inDeathLoop: () => deathManager.inDeathLoop, recentDeathTimes: () => (state.worldId === null ? [] : deaths.list(state.worldId, 8).map((death) => Date.parse(death.createdAt))) });
  background.start();

  // Phase 12: the session's hostile sensor emits `hostile.detected` (spec 33
  // EVENT example) and feeds the dashboard's danger score. Session-scoped like
  // the rest of the bot wiring; detached when the connection ends.
  const hostile = new HostileTracker(bot, bus);
  hostile.attach();
  const publicSafety = new PublicSafetyObservations(bot);
  publicSafety.attach();
  const publicProtocol = new PublicProtocolObservations(bot);
  publicProtocol.attach();
  const selfDefense = new SelfDefenseReflex({ bot, bus, scheduler, logger });
  selfDefense.attach();
  // A bootstrap stage holds the world lease for minutes; the shelter must not
  // wait behind it at dusk, so it interrupts the stage like owner work does.
  const nightShelter = new NightShelterWatch({ bot, bus, scheduler, state, config, logger, yieldBootstrap: () => { if (bootstrap.isRunning) bootstrap.yieldNow(); } });
  nightShelter.attach();
  const hungerWatch = new HungerWatch({ bot, bus, scheduler, logger });
  hungerWatch.attach();
  bot.once("end", () => hungerWatch.detach());
  const breathWatch = new BreathWatch({ bot, logger });
  breathWatch.attach();
  setMovementHold(() => breathWatch.holdingControls);
  const suffocationWatch = new SuffocationWatch({ bot, logger });
  suffocationWatch.attach();
  bot.once("end", () => suffocationWatch.detach());
  bot.once("end", () => { breathWatch.detach(); setMovementHold(null); });
  bot.on("end", () => publicInteractions.cancel());
  bot.on("death", () => publicInteractions.cancel());
  bindPublicOwnerChatInterrupt(bot, config.agent?.owner ?? "Corey", () => publicInteractions.cancel());
  const routes = new RouteTracker(bot);
  session = { bot, background, hostile, publicSafety, publicProtocol, maintenance, dispatcher, selfDefense, nightShelter, workSafety, routes };
  currentBootstrap = bootstrap;

  registerEvents(bot, config, logger, {
    bus,
    state,
    scheduler,
    registry,
    decider,
    owner: config.agent?.owner ?? "Corey",
    bootstrap,
    tasks: taskStore,
    storage,
    maintenance,
    goals,
    worldProjects: buildProjectManager,
    blockers,
    planner,
  });

  // Bootstrap runs on first spawn; the runner is resumable and idempotent, so a
  // tool call or a later restart simply continues from the persisted stage.
  bot.once("spawn", () => {
    spawned = true;
    // A connect that completes mid-shutdown must not start any work.
    if (shuttingDown()) return;
    if (enableCreativeFlight(bot)) logger.info("creative mode detected; flight enabled");
    void viewerManager.startFor(bot);
    connectionState.transition("SPAWNED");
    void bootstrap.run().catch((err: unknown) => {
      if (String(err).includes("yielded to owner work")) logger.info("bootstrap paused for owner work");
      else logger.error({ err: String(err) }, "supervised bootstrap run failed");
    });
    // Phase 8: with the world available, resume a rehydrated ACTIVE task
    // (crashed mid-skill) from its persisted resume state, then reclaim the
    // queue so paused user work continues.
    if (scheduler.active !== null) {
      dispatcher.executeTracked(scheduler.active);
    }
    scheduler.activateNext();
    connectionState.transition("READY");
    connectionState.markStable();
  });

  await onEnded;

  // Bootstrap is session-scoped but the scheduler/world lease is process-
  // scoped. Release the old session's bootstrap lease before reconnecting;
  // otherwise every queued task on the new bot can wait behind bootstrap:1.
  await bootstrap.stop();

  // Request cancellation before session resources are torn down. The active
  // task remains leased until its dispatcher promise settles.
  // A network disconnect is not an owner cancellation. Park the active task
  // with its persisted resume state so the next session can continue it.
  // Process shutdown has its own explicit cancellation path.
  scheduler.requestPause();
  // Bounded: a task wedged on the dead connection must not keep the process
  // "active" but never reconnecting (2026-10-04 13:45 kick: 10+ minutes).
  const idle = await Promise.race([
    dispatcher.waitForIdle().then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), DISCONNECT_IDLE_TIMEOUT_MS)),
  ]);
  if (!idle) logger.error({ timeoutMs: DISCONNECT_IDLE_TIMEOUT_MS }, "active task did not settle after disconnect; reconnecting anyway");
  // The end event requests cleanup concurrently; await the same serialized
  // adapter here so reconnect cannot detach the session before windows and
  // movement/combat/collection plugins have actually stopped.
  await stopWorldPrimitives(bot);
  if (connectionState.state === "READY" || connectionState.state === "SPAWNED") connectionState.transition("INTERRUPTING");

  // Connection is over (never connected, or the game dropped us): tear down
  // the session-bound wiring so the next attempt starts clean. A graceful
  // shutdown already stopped the background manager and detached the hostile
  // sensor via the shutdown coordinator.
  background.stop();
  hostile.detach();
  publicSafety.detach();
  publicProtocol.detach();
  selfDefense.detach();
  workSafety.detach();
  nightShelter.detach();
  dispatcher.dispose();
  routes.dispose();
  session = null;
  currentBootstrap = null;
  if (connectionState.state === "INTERRUPTING") connectionState.transition("REINITIALIZING");
  if (connectionState.state !== "DISCONNECTED") connectionState.transition("DISCONNECTED");
  return spawned ? "spawned" : "never-connected";
}

/** Longest a disconnect waits for the active task to settle before reconnecting. */
const DISCONNECT_IDLE_TIMEOUT_MS = 30_000;

/** Backoff between connect attempts, capped at one probe per minute. */
function retryDelayMs(attempt: number): number {
  return connectionState.failureDelayMs();
}

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  // Not unref'd: between attempts this timer is the only thing keeping the
  // process alive, and an idle exit would abort the retry loop.
  setTimeout(resolve, ms);
  return promise;
};

// Connect loop. Initial failures and post-login disconnects share one
// supervised backoff loop; process-lifetime state survives server restarts.
let attempt = 0;
while (!shuttingDown()) {
  attempt += 1;
  const outcome = await runSession();
  if (shuttingDown()) break;
  if (outcome === "spawned") {
    logger.warn({ attempt }, "Minecraft connection ended; reconnecting with backoff");
  }
  const delayMs = retryDelayMs(attempt);
  logger.warn(
    {
      attempt,
      retryInSeconds: delayMs / 1000,
      server: `${config.server.host}:${config.server.port}`,
    },
    "could not connect to server; retrying",
  );
  await sleep(delayMs);
}

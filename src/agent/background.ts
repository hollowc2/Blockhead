import { homeHasPortal, portalCanAdvance } from "../skills/nether-portal-runner.js";
import { sealedIn } from "./self-defense.js";
import { randomUUID } from "node:crypto";
import { developmentExclusions, type DevelopmentDiagnostics } from "../skills/develop-land.js";
import { activeTracer } from "../trace/span.js";
import type { ReasonCode } from "../trace/reasons.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import type { Logger } from "pino";
import type { MinecraftConfig } from "../config/schema.js";
import type { EventBus } from "../events/bus.js";
import type { DecisionMaker } from "../llm/decider.js";
import type { NextGoalActionDecision, NextTaskDecision } from "../llm/schemas.js";
import type { BootstrapRunner } from "../skills/bootstrap-survival.js";
import type { CollectResourceRunner } from "../skills/collect-resource.js";
import { resourceLabel } from "../skills/skill-library.js";
import type { ToolContext } from "../tools/types.js";
import { STOCKPILE_PRIORITY_ORDER, type StockpileManager, type StockpileSnapshot } from "./maintenance.js";
import type { OrganizeStorageRunner } from "../skills/organize-storage.js";
import type { BaseBuilderRunner } from "../skills/base.js";
import { EVENING_TICK, isThundering } from "../skills/night-shelter.js";
import { missingIronKitFor, nextToolUpgradesFor } from "../skills/armor.js";
import type { Scheduler } from "./scheduler.js";
import { TaskPriority, TaskStatus, type Task } from "./task.js";
import type { AgentState } from "./state.js";
import { BootstrapStage } from "./bootstrap.js";
import type { GoalManager } from "./goals.js";
import type { BlockerDesk } from "./blockers.js";
import type { WorldProjectManager } from "./world-projects.js";
import { boundsKey, chestKey, criterionLabel, criterionProgress, evaluateSuccessCriteria, raiseMetCountCriteria, type AreaClearedCriterion, type Goal, type GoalFacts, type SuccessCriterion } from "./goal.js";
import { createFrozenTerrainPlan } from "../terrain/schema.js";
import { verifyClearArea } from "../terrain/verification.js";
import { normalizeDimension } from "../minecraft/protection.js";
import type { StorageRepository } from "../memory/storage.js";
import type { TasksRepository } from "../memory/tasks.js";
import type { BackgroundFailuresRepository } from "../memory/background-failures.js";
import { adoptHomeChests, findHomeChest, homeStorageUnloaded, pruneBlockedChests, rememberedChestContents } from "../minecraft/containers.js";
import { bareName } from "../minecraft/inventory.js";
import { isCreativeMode } from "../minecraft/mode.js";
import { actionFingerprint } from "./watchdog.js";
import { workReadiness } from "./work-readiness.js";
import { findBlocksNearPoint } from "../minecraft/world.js";
import { DAWN_TICK, isBedBlock } from "../skills/utility.js";
import { taskSafeToRun } from "./work-safety.js";

/**
 * Phase 7/13: the background coordinator (spec section 4.3). This is
 * CobbleBob's idle loop. Survival floors are deterministic rails — a
 * stockpile below its floor is restored at MAINTENANCE priority, preempting
 * even foreground work, because starvation is not a decision. Above the
 * floors the LLM director chooses the next background task from the
 * dispatcher-capable vocabulary. The deterministic shortage-then-storage
 * ladder runs only when the model is disabled or unreachable, so a dead LLM
 * never stalls the bot. Mechanics always stay code.
 */

/**
 * Event-driven re-evaluation delay: a settle event schedules one deferred
 * pass so the loop continues right after a task settles — and the delay is
 * the anti-thrash pace between a task ending and the next LLM decision, so
 * repeated settles never spin decisions faster than once per second.
 */
/** Deaths while one goal is active before it is given up. */
const GOAL_MAX_DEATHS = 2;
/** No background goal is started within this long of a death. */
const GOAL_AFTER_DEATH_PAUSE_MS = 60 * 60_000;
/** Nor while GOAL_MAX_DEATHS deaths fall within this window. */
const GOAL_UNSAFE_WINDOW_MS = 6 * 60 * 60_000;
const RE_CHECK_DELAY_MS = 1_000;
/**
 * After a director pick that did nothing (a "wait" or a vetoed choice), the
 * model is not asked again while its inputs are unchanged, up to this long:
 * the same inputs bring back the same no-op answer (2026-11-23, one model
 * call every 6-7 s). The cap re-checks what the digest does not capture.
 */
const UNCHANGED_REASK_MS = 10 * 60_000;

/** Horizontal standoff from home at which the bot counts as "home". */
const AUTO_SLEEP_HOME_RADIUS = 12;
/** At night an idle bot farther than this from home walks back. */
const NIGHT_HOME_RADIUS = 16;
/** With nothing to do, a bot farther than this from home waits there instead. */
const IDLE_HOME_RADIUS = 16;

/** Hunger at or above which a food crisis waits for a sword (see armBeforeFoodCrisis). */
const CRISIS_REARM_MIN_FOOD = 10;
const CRISIS_REARM_WINDOW_MS = 5 * 60_000;

export interface BackgroundManagerOptions {
  bot: Bot;
  state: AgentState;
  config: MinecraftConfig;
  bus: EventBus;
  scheduler: Scheduler;
  maintenance: StockpileManager;
  collect: CollectResourceRunner;
  decider: DecisionMaker;
  bootstrap: BootstrapRunner;
  /** Phase 11: storage organization runner, probed every idle tick. */
  organizeStorage: OrganizeStorageRunner;
  /** Central stockpile base: the structure builder, probed every idle tick. */
  buildBase: BaseBuilderRunner;
  /** Home storage registration; the idle loop re-establishes a missing home chest. */
  storage: StorageRepository;
  /** Task store feeding the director's compact recent-outcome digest. */
  tasks: TasksRepository;
  /** Durable failure cooldowns for deterministic background retries. */
  backgroundFailures?: BackgroundFailuresRepository;
  /**
   * Goal coordinator (optional: the goal layer is a bolt-on — harnesses and
   * configs without one run the director exactly as before).
   */
  goals?: GoalManager;
  /** Blocker explanations for the builds a goal waits on (shown to the goal LLM). */
  blockers?: BlockerDesk;
  /** Active durable construction projects suppress director replanning. */
  buildProjects?: WorldProjectManager;
  /** Home lighting: dark spots around home are torched before ordinary restores. */
  lightHome?: { darkSpots(): unknown[] };
  tidyHome?: { spareTables(): unknown[]; entranceObstructions?(): unknown[]; interiorObstructions?(): unknown[]; strayClutter?(): unknown[]; groundWork?(): number };
  /** Present when the nether portal goal is wired (owner goal, 2026-12-15). */
  netherPortal?: object;
  /** Idle-time land development: clear fields and plant them. */
  developLand?: { workDiagnostics?(): DevelopmentDiagnostics; hasWork(): boolean; nextWork?(accepts?: (work: { plot: string; kind: string }) => boolean): { plot: string; kind: string } | null };
  logger: Logger;
  /** Injectable wall clock (tests advance it to exercise the restore cooldown). */
  now?: () => number;
  /**
   * Phase 10 death-loop brake: when true, the bot is respawning into a kill
   * zone and recovery has stood down. The loop may not enqueue any restore
   * or proposal work — the wandering trips (night hunts) are what feed the
   * loop. Set by the session owner from DeathRecoveryManager.inDeathLoop.
   */
  inDeathLoop?: () => boolean;
  /** Times (ms) of the bot's recent deaths, newest first; the goal layer backs off around them. */
  recentDeathTimes?: () => readonly number[];
}

/**
 * Work that can actually take the bot: QUEUED or PAUSED. A BLOCKED task (a
 * build stopped by an obstacle, an anti-loop cooldown) also sits in the
 * queue; counting it as pending work silenced the idle loop for good.
 */
function isRunnable(task: Task): boolean {
  return (task.status === TaskStatus.QUEUED || task.status === TaskStatus.PAUSED) && task.heldAt === undefined;
}

/**
 * Why a stockpile kind is standing down this tick. Logged once per state
 * entry; the loop stays silent while the block holds.
 */
interface RestoreBlock {
  code: "COOLDOWN";
  message: string;
}

export class BackgroundManager {
  private readonly opts: BackgroundManagerOptions;
  private readonly now: () => number;
  get publicWorkPending(): boolean { return this.ticking || this.kickTimer !== null || this.recheckPending; }
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;
  private settledListeners: Array<() => void> = [];
  /** One pending event-driven re-evaluation (coalesced: burst events collapse). */
  private kickTimer: NodeJS.Timeout | null = null;
  /** A kick that arrived while a pass was in flight; re-run once after it finishes. */
  private recheckPending = false;
  /** Wall-clock of the last LLM director call (decision-interval throttle). */
  private lastDecisionAt: number | null = null;
  /** The last director pick did nothing: a "wait" or a vetoed choice. */
  private lastDecisionIdle = false;
  /** The director inputs that pick was made on (see `directorFingerprint`). */
  private lastDecisionFingerprint: string | null = null;
  /** Whether the pending kick's pass may skip the decision interval. */
  private kickEligible = false;

  /** Wall-clock of the last home-chest restore attempt (repair cooldown). */
  private lastHomeChestRepairAt: number | null = null;
  /** When a food crisis last waited for a sword (see `armBeforeFoodCrisis`). */
  private lastCrisisRearmAt: number | null = null;
  /**
   * Logs the owner last had the bot gather (a completed user
   * `collect_resource`). With no chest to deposit into, the bot keeps them
   * on itself for the owner; the home-chest repair must not craft them into
   * a table and a chest (owner-logs-kept-no-chest, 2026-11-23).
   */
  private ownerLogs = 0;

  /** Wall-clock of the last background goal establishment (re-arm cooldown). */
  private lastBackgroundGoalAt: number | null = null;

  /** Wall-clock of each kind's most recent failed restore attempt. */
  private readonly lastFailedAt = new Map<string, number>();
  /** Failure reason of the most recent failed restore attempt, per kind. */
  private readonly lastFailReason = new Map<string, string>();
  /** When each kind may retry; grows with consecutive failures. */
  private readonly retryAt = new Map<string, number>();
  /** Consecutive failed restores per kind; a success resets it. */
  private readonly failureStreak = new Map<string, number>();
  /** Last block code warn issued per key; one notice per block state entry. */
  private homeRecoveryAttemptedFor: number | undefined;
  private readonly lastBlockNotice = new Map<string, string>();

  constructor(options: BackgroundManagerOptions) {
    this.opts = options;
    this.now = options.now ?? Date.now;
    const now = this.now();
    for (const state of options.backgroundFailures?.loadAll() ?? []) {
      // This repository is shared with development. Expiry is meaningful
      // history for that owner, not permission for this manager to delete it.
      if (!isRestoreFailureKey(state.action)) continue;
      if (state.retryAt <= now) {
        options.backgroundFailures?.remove(state.action);
        continue;
      }
      this.lastFailedAt.set(state.action, state.failedAt);
      this.lastFailReason.set(state.action, state.reason);
      this.retryAt.set(state.action, state.retryAt);
      const base = this.baseCooldownMs();
      this.failureStreak.set(state.action, 1 + Math.max(0, Math.round(Math.log2(Math.max(1, (state.retryAt - state.failedAt) / base)))));
    }
  }

  /**
   * Start the periodic idle loop plus event-driven re-checks. The interval
   * re-measures stockpiles; settle events (task completed/failed/cancelled,
   * bootstrap complete) schedule a director kick so a fresh high-level LLM
   * decision happens shortly after work settles — for an idle/wait state
   * the periodic interval remains the fallback.
   */
  start(): void {
    if (this.timer !== null) return;
    const seconds = this.opts.config.background?.check_interval_seconds ?? 30;
    this.timer = setInterval(() => void this.tick(), Math.max(10, seconds) * 1000);
    this.timer.unref?.();

    const onSettled = (): void => this.scheduleKick();
    const onCompleted = ({ task }: { task: Task }): void => {
      if (task.source === "user") this.ownerLogs = ownerLogsDelivered(task);
      // The failed prerequisite has now changed: a confirmed recovery home
      // invalidates a bread *route* failure, but not a storage/food shortage.
      const recoveredBreadRoute = task.type === "go_home" && task.parameters.recoverSupplies === true
        && /could not return home/.test(this.lastFailReason.get("rearm:bread") ?? "");
      const key = recoveredBreadRoute ? "rearm:bread" : failureKey(task);
      if (key !== null) {
        this.failureStreak.delete(key);
        this.lastFailedAt.delete(key);
        this.lastFailReason.delete(key);
        this.retryAt.delete(key);
        this.lastBlockNotice.delete(key);
        this.opts.backgroundFailures?.remove(key);
      }
      this.scheduleKick(settleIsNews(task));
    };
    const onFailed = ({ task }: { task: Task }): void => {
      this.recordFailure(task);
      this.scheduleKick(settleIsNews(task));
    };
    // One-shot re-checks, retained so stop() detaches them: a session's
    // manager is rebuilt on reconnect and must not keep firing on a dead bot.
    // A goal settling (started/completed/blocked/cancelled) and a watchdog-
    // blocked task both need a fresh pass too.
    this.settledListeners = [
      this.opts.bus.on("task.completed", onCompleted),
      this.opts.bus.on("task.failed", onFailed),
      this.opts.bus.on("task.cancelled", onSettled),
      this.opts.bus.on("task.blocked", onSettled),
      this.opts.bus.on("bootstrap.complete", onSettled),
      this.opts.bus.on("goal.started", onSettled),
      this.opts.bus.on("goal.completed", onSettled),
      this.opts.bus.on("goal.blocked", onSettled),
      this.opts.bus.on("goal.cancelled", onSettled),
    ];
  }

  /** Stop the periodic loop and release its bus listeners (process/session shutdown). */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.kickTimer !== null) {
      clearTimeout(this.kickTimer);
      this.kickTimer = null;
    }
    for (const unsubscribe of this.settledListeners) unsubscribe();
    this.settledListeners = [];
  }

  /**
   * Schedule one event-driven re-evaluation shortly after a task settles.
   * Burst events coalesce into a single pending kick, so repeated settle
   * events can never stack a queue of decisions; the delayed pass runs
   * `tick` in decision-eligible mode, which allows a fresh LLM decision
   * even inside the decision-interval window (the delay is the anti-thrash
   * pace). A kick never schedules another kick — only settle events and the
   * periodic timer do — so the loop cannot recurse.
   */
  private scheduleKick(decisionEligible = true): void {
    this.kickEligible ||= decisionEligible;
    if (this.kickTimer !== null) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      const eligible = this.kickEligible;
      this.kickEligible = false;
      void this.tick(eligible);
    }, RE_CHECK_DELAY_MS);
    this.kickTimer.unref?.();
  }

  /**
   * One idle-loop pass. Re-entrancy-safe: concurrent calls collapse, so LLM
   * decisions are single-flight. A decision-eligible kick arriving while a
   * pass is in flight is retained and re-run exactly once after it finishes
   * — never concurrently — so a settle event is never lost to a running
   * decision.
   */
  async tick(decisionEligible = false): Promise<void> {
    if (this.ticking) {
      if (decisionEligible) this.recheckPending = true;
      return;
    }
    this.ticking = true;
    try {
      await this.runOnce(decisionEligible);
    } catch (err) {
      this.opts.logger.warn({ err: String(err) }, "background tick failed");
    } finally {
      this.ticking = false;
      if (this.recheckPending) {
        this.recheckPending = false;
        void this.tick(true);
      }
    }
  }

  private async runOnce(decisionEligible = false): Promise<void> {
    const { bot, bootstrap, scheduler, logger } = this.opts;

    // Expired watchdog blocks must be requeued even when no candidate was
    // previously selectable; candidate selection alone is intentionally lazy.
    const maintainExpiredBlocks = (scheduler as Scheduler & { maintainExpiredBlocks?: () => number }).maintainExpiredBlocks;
    maintainExpiredBlocks?.call(scheduler);

    // --- deterministic gates: only act from spawned, post-bootstrap idle. ---
    // Before login mineflayer's `bot.entity` is undefined, not null: a tick
    // there claimed the queued task, which failed `not_ready` before spawn.
    if (bot.entity == null) return;
    if (isCreativeMode(bot)) {
      // A survival task may have been rehydrated before the mode update was
      // observed. Creative mode makes those tasks both unnecessary and
      // harmful: cancel them so they cannot preempt an owner's build.
      if (scheduler.active !== null && scheduler.active.source !== "user") scheduler.requestCancel();
      for (const task of [...scheduler.queued]) {
        if (task.source !== "user") scheduler.cancel(task.id);
      }
      return;
    }
    if (bootstrap.completedStage !== BootstrapStage.NORMAL_OPERATION) return;
    if (this.opts.maintenance.isBusy() || this.opts.organizeStorage.isRunning || this.opts.buildBase.isRunning) return;

    // Stale background/idle tasks (e.g. a PAUSED maintenance task rehydrated
    // from a restart, or one interrupted by user work) are regenerated on
    // demand; the plan below is fresh. Goal tasks are the same: a watchdog-
    // A queued background task left by an earlier plan is pruned here and the
    // next goal decision re-plans. PAUSED work is a resumable checkpoint and
    // must remain available. User tasks are never touched.
    for (const task of [...scheduler.queued]) {
      // A build project's slice carries the project with it: cancelling it
      // cancels the whole build (a reopened development cottage, 16:47
      // 2026-10-05). Project work is never pruned.
      if (
        task.status === TaskStatus.QUEUED &&
        task.projectId === undefined &&
        (task.source === "background" || task.source === "director" || task.source === "goal")
      ) {
        scheduler.cancel(task.id);
      }
    }

    // Phase 10 death-loop brake: the bot is dying at the same kill zone on
    // every respawn. Restoring stockpiles would only send it wandering back
    // into the hazard, so the loop measures nothing and enqueues nothing
    // while the brake holds. The death manager surfaced the loop once; the
    // user relocates the bot or the spawn.
    if (this.opts.inDeathLoop?.() === true) return;

    const projectView = this.opts.buildProjects?.currentProjectForBackground() ?? null;
    const resumableProject = projectView !== null
      && projectView.project.source === "user"
      && (projectView.project.status === "active" || projectView.project.status === "paused" || projectView.project.status === "verifying");

    // Phase 8: home storage is load-bearing for every deposit/stockpile
    // path — a missing chest makes restores deliver nothing and retry
    // forever ("hunted the food but could not deposit it"). Bootstrap runs
    // the STORAGE stage once and persists NORMAL_OPERATION, so it never
    // re-runs; normal operation re-establishes the chest here instead.
    // Runs before the measurement so a crisis never acts on a chestless
    // home. It runs only from idle: any active task (owner, goal, system or
    // a background restore) or runnable foreground work blocks it. The probe
    // takes the world lease, so behind an active task it used to wait for
    // the task to end and then walk the bot home ahead of the goal's next
    // step. Idle comes back between tasks, so the repair is deferred, not
    // starved; a failed repair still falls through to the regular check
    // below — the cooldown paces retries instead of starving crises.
    const userBound = homeChestRepairDeferred(scheduler);
    const repairCooldownMs = (this.opts.config.background?.restore_cooldown_seconds ?? 60) * 1000;
    const tickNow = this.now();
    if (
      !userBound &&
      (this.lastHomeChestRepairAt === null || tickNow - this.lastHomeChestRepairAt >= repairCooldownMs)
    ) {
      const homeChest = await this.worldProbe(async () => findHomeChest(bot, this.opts.state, this.opts.storage));
      if (homeChest === null && !homeStorageUnloaded(bot, this.opts.state, this.opts.storage)) {
        this.lastHomeChestRepairAt = tickNow;
        logger.warn("home chest missing; restoring home storage");
        const restored = await this.worldProbe(() => this.opts.bootstrap.restoreHomeChest({ keepLogs: this.ownerLogs }));
        if (!restored.ok) {
          logger.warn({ reason: restored.reason }, "home chest restore failed; retrying after cooldown");
        }
      }
    }

    // Probes are world reads and container repair can mutate the world. They
    // use the same scheduler lease as foreground tasks, closing the race
    // between an idle tick and a task becoming active.
    const adopted = adoptHomeChests(bot, this.opts.state, this.opts.storage);
    if (adopted > 0) logger.info({ adopted }, "registered unregistered chests at home");
    const blocked = pruneBlockedChests(bot, this.opts.state, this.opts.storage);
    if (blocked > 0) logger.info({ blocked }, "unregistered chests whose lid is blocked");
    const snapshot = await this.worldProbe((signal) => this.opts.maintenance.check(signal));

    // Phase 8 (spec 5.4): a stockpile below its survival floor is a crisis —
    // escalate to MAINTENANCE priority and preempt whatever is running, even
    // a foreground user task. Food falls first, so hunger is restored before
    // the interrupted user work resumes.
    const crisis = this.opts.maintenance.crisisDeficit(snapshot);
    if (crisis !== null) {
      // A restore that just failed stands down (see restoreBlock) instead of
      // re-enqueuing on every settled tick — the 1s retry loop that got
      // CobbleBob kicked for chat spam. Actionable crises still preempt
      // immediately.
      if (this.kindBlocked(crisis.kind)) return;
      if (crisis.kind === "food" && this.armBeforeFoodCrisis(bot)) return;
      logger.info(
        { kind: crisis.kind, current: crisis.current, deficit: crisis.deficit },
        "stockpile below survival floor; preempting",
      );
      this.opts.maintenance.runMaintenance(crisis, { preempt: true });
      return; // the task-settled hook re-checks when the run ends.
    }

    // A project owns the foreground while it is active or resumable. At a
    // slice boundary, let the existing automatic sleep skill run first when
    // the bot is home at night; the project task then resumes from its
    // persisted checkpoint after sleep completes. A running slice is never
    // cancelled merely because night began.
    if (resumableProject && scheduler.active === null && this.shouldSleepAtHome()) {
      scheduler.enqueue({
        type: "sleep",
        priority: TaskPriority.INTERRUPT,
        source: "background",
        objective: "Sleep until morning before resuming construction.",
        parameters: {},
        workKey: "automatic-night-sleep",
      });
      scheduler.claim();
      return;
    }

    // The LLM director never replans around an active/resumable foreground
    // project. Known deterministic prerequisites remain owned by the project
    // manager and are allowed to rehydrate independently.
    if (resumableProject) return;

    // Phase 13: the LLM director decides what to do next. Foreground user
    // work always owns the floor, and a running task is left alone — the
    // task-settled hook re-checks the moment a run ends.
    if (scheduler.active !== null) return;
    // Safety-deferred autonomous work still owns its checkpoint, but cannot
    // take the floor yet. Let the readiness path supply its prerequisites
    // (notably carried food) instead of deadlocking behind queued re-arm work.
    // Owner/system tasks remain authoritative through taskSafeToRun.
    if (scheduler.queued.some((task) => task.priority >= TaskPriority.FOREGROUND && isRunnable(task) && taskSafeToRun(bot, task))) return;

    // A home-dependent bread failure is a route problem, not proof that no
    // local work is possible. Attempt a distinct recovery once per failed
    // bread trip; retain its cooldown and every paused equipment checkpoint.
    const breadFailure = this.lastFailedAt.get("rearm:bread");
    if (breadFailure !== undefined && this.homeRecoveryAttemptedFor !== breadFailure
      && /could not return home/.test(this.lastFailReason.get("rearm:bread") ?? "")
      && workReadiness(bot)?.item === "bread") {
      this.homeRecoveryAttemptedFor = breadFailure;
      scheduler.enqueue({ type: "go_home", priority: TaskPriority.MAINTENANCE, source: "background",
        objective: "Rebuild supplies nearby and find a supported route home.",
        parameters: { recoverSupplies: true }, workKey: `home-recovery:${breadFailure}` });
      scheduler.claim();
      return;
    }

    // Night without owner work: go home and stay there. Background errands
    // far from home at night are how the bot dies and loses its inventory.
    if (this.nightFalling() || isThundering(this.opts.bot)) {
      const home = this.opts.state.home;
      const self = this.opts.bot.entity?.position;
      // Walled in, the night shelter has the night: a trip home dug out of the
      // cell into the mobs outside, the reflex walled in again, and the two
      // took turns 1400 times in 30 minutes (2026-12-11 12:50-13:20).
      if (home !== null && self !== undefined && self !== null && Math.hypot(self.x - home.x, self.z - home.z) > NIGHT_HOME_RADIUS && !sealedIn(this.opts.bot)) {
        scheduler.enqueue({
          type: "go_home",
          priority: TaskPriority.BACKGROUND,
          source: "background",
          objective: "Head home for the night.",
          parameters: {},
          workKey: "night-return-home",
        });
        scheduler.claim();
        return;
      }
    }

    // Phase 13 (spec 9): automatic night sleep is code-owned. When the bot is
    // idle, home, and it is night, it sleeps instead of starting new work.
    if (this.shouldSleepAtHome()) {
      const home = this.opts.state.home;
      const self = this.opts.bot.entity?.position;
      if (home !== null && self !== null && Math.hypot(self.x - home.x, self.z - home.z) <= AUTO_SLEEP_HOME_RADIUS) {
        scheduler.enqueue({
          type: "sleep",
          priority: TaskPriority.BACKGROUND,
          source: "background",
          objective: "Sleep until morning.",
          parameters: {},
        });
        scheduler.claim();
        return;
      }
    }

    // Light up home before ordinary work: unlit forest around home spawned
    // the mobs that killed the bot eight times in eight minutes and blew up
    // the home chest (2026-10-04 20:13-20:21).
    // Terminal goal bookkeeping must still run while rearming/healing.
    const unsafeGoal = this.opts.goals?.active();
    if (unsafeGoal !== null && unsafeGoal !== undefined) {
      const deaths = (this.opts.recentDeathTimes?.() ?? []).filter(at => at >= Date.parse(unsafeGoal.createdAt)).length;
      if (deaths >= GOAL_MAX_DEATHS) this.opts.goals!.cancel(`given up after ${deaths} deaths working toward it`);
    }
    // A bed already carried goes down before anything else: no other work
    // runs at night, and without it the night is spent failing to shelter.
    if (carriesBed(bot) && !this.kindBlocked("bed") && homeLacksBed(bot, this.opts.state.home)
      && !scheduler.queued.some((task) => task.workKey === "obtain-bed")) {
      logger.info("carrying a bed and home has none; placing it");
      scheduler.enqueue({ type: "obtain_bed", priority: TaskPriority.BACKGROUND, source: "background", objective: "Place the carried bed at home.", parameters: {}, workKey: "obtain-bed" });
      scheduler.claim();
      return;
    }
    const readiness = workReadiness(bot);
    // Ground around the house comes before readiness: the rearm fetches food
    // from the home chest, and the crater is what keeps the bot from getting
    // there. Waiting on food left the ground pass, and so home, out of reach
    // (2026-12-20 15:00).
    if (readiness !== null && this.opts.tidyHome?.groundWork !== undefined && !this.kindBlocked("tidy") && !this.tidyHeld()
      && !this.nightFalling() && bot.health > 10) {
      const ground = await this.worldProbe(async () => this.opts.tidyHome!.groundWork!());
      const probe = { type: "tidy_home", source: "background", parameters: {} } as unknown as Task;
      if (ground > 0 && taskSafeToRun(bot, probe)) {
        logger.info({ ground, waitingOn: readiness.reason }, "putting back ground around the house before restocking");
        scheduler.enqueue({ type: "tidy_home", priority: TaskPriority.BACKGROUND, source: "background", objective: `Tidy home: put back ${ground} blocks of ground around the house.`, parameters: {}, workKey: "tidy-home" });
        scheduler.claim();
        return;
      }
    }
    if (readiness !== null) {
      if (this.lastBlockNotice.get("readiness") !== readiness.reason) {
        logger.info({ reason: readiness.reason }, "background waiting for safe work readiness");
        this.lastBlockNotice.set("readiness", readiness.reason);
      }
      // Only what may run now: a bread run held for the night was enqueued
      // and cancelled every second (2026-12-09 15:52).
      const rearm = readiness.item === undefined ? null : { type: "ensure_item", source: "background", parameters: { item: readiness.item } } as unknown as Task;
      if (readiness.item !== undefined && !this.kindBlocked(`rearm:${readiness.item}`) && rearm !== null && taskSafeToRun(bot, rearm)) {
        scheduler.enqueue({ type: "ensure_item", priority: TaskPriority.MAINTENANCE, source: "background", objective: readiness.reason, parameters: { item: readiness.item, quantity: readiness.quantity ?? 1, carried: true }, workKey: `background:rearm:${readiness.item}` });
        scheduler.claim();
      }
      return;
    }
    this.lastBlockNotice.delete("readiness");
    if (this.opts.tidyHome !== undefined && !this.kindBlocked("tidy") && !this.tidyHeld() && !this.nightFalling()) {
      const obs = await this.worldProbe(async () =>
        (this.opts.tidyHome!.entranceObstructions?.().length ?? 0) + (this.opts.tidyHome!.interiorObstructions?.().length ?? 0));
      if (obs > 0) {
        logger.info({ obstructions: obs }, "home has doorway or interior obstructions; tidying");
        scheduler.enqueue({
          type: "tidy_home",
          priority: TaskPriority.BACKGROUND,
          source: "background",
          objective: `Tidy home: clear ${obs} home obstructions.`,
          parameters: {},
          workKey: "tidy-home",
        });
        scheduler.claim();
        return;
      }
    }
    if (this.opts.lightHome !== undefined && !this.kindBlocked("light")) {
      const dark = await this.worldProbe(async () => this.opts.lightHome!.darkSpots().length);
      if (dark > 0) {
        logger.info({ dark }, "home has dark spots; lighting it");
        scheduler.enqueue({
          type: "light_home",
          priority: TaskPriority.BACKGROUND,
          source: "background",
          objective: `Light up home: ${dark} dark spots.`,
          parameters: {},
          workKey: "light-home",
        });
        scheduler.claim();
        return;
      }
    }
    // Spare crafting tables wall off cells around home (a pocket held the
    // bot for 7 hours on 2026-12-08); pick them up by day.
    if (this.opts.tidyHome !== undefined && !this.kindBlocked("tidy") && !this.tidyHeld() && !this.nightFalling()) {
      const spare = await this.worldProbe(async () => this.opts.tidyHome!.spareTables().length);
      const clutter = spare > 0 ? 0 : await this.worldProbe(async () => this.opts.tidyHome!.strayClutter?.().length ?? 0);
      const ground = spare > 0 || clutter > 0 ? 0 : await this.worldProbe(async () => this.opts.tidyHome!.groundWork?.() ?? 0);
      if (spare > 0 || clutter > 0 || ground > 0) {
        logger.info({ spare, clutter, ground }, "home has spare crafting tables, stray blocks or dug-out ground; tidying");
        scheduler.enqueue({
          type: "tidy_home",
          priority: TaskPriority.BACKGROUND,
          source: "background",
          objective: spare > 0 ? `Tidy home: pick up ${spare} spare crafting tables.` : clutter > 0 ? `Tidy home: take down ${clutter} stray blocks around the house.` : `Tidy home: put back ${ground} blocks of ground around the house.`,
          parameters: {},
          workKey: "tidy-home",
        });
        scheduler.claim();
        return;
      }
    }

    // No bed at home means walling in on the surface every night: bootstrap
    // deferred the bed for want of sheep and never retried (2026-10-22 to
    // 11-28). By day, near home, hunt sheep and place one; failures back off.
    // A bed already carried goes down at any hour: on 2026-12-09 the bot came
    // back from a death with the home bed in its pack and failed to shelter
    // all night beside the spot it belonged in. It comes before the house and
    // the iron kit: after a creeper blast at the new home neither of those
    // finished for hours, the bed step never got its turn, and every night
    // went to field shelters and phantoms (2026-12-13).
    if (!this.kindBlocked("bed") && ((!this.nightFalling() && !isThundering(bot)) || carriesBed(bot))
      && homeLacksBed(bot, this.opts.state.home)) {
      logger.info("no bed at home; getting wool and placing one");
      scheduler.enqueue({
        type: "obtain_bed",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Get three wool and place a bed at home.",
        parameters: {},
        workKey: "obtain-bed",
      });
      scheduler.claim();
      return;
    }

    // The home bed outside the house (left in the open when a stray shell
    // came down, 2026-12-20) goes inside once the house has room. At night
    // too: it is a few seconds at the door, and the bed left floating
    // outside could not be slept in.
    if (!this.kindBlocked("bed")
      && await this.worldProbe(async () => this.opts.bootstrap.bedToMoveInside?.() ?? null) !== null) {
      logger.info("home bed stands outside the house; moving it in");
      scheduler.enqueue({ type: "obtain_bed", priority: TaskPriority.BACKGROUND, source: "background", objective: "Move the home bed inside the house.", parameters: {}, workKey: "obtain-bed" });
      scheduler.claim();
      return;
    }

    // A house over the bed and chests comes before the iron kit: the kit is
    // lost at every death, the house is not. At the new home the upgrade
    // always ran first, the base never got its turn, and pillager patrols
    // shot the bot at its open-air spawn over and over (deaths 601-626,
    // 2026-12-13); a creeper had already blown up the open-air chests.
    if (await this.buildHouseFirst()) return;

    // The shield and iron armor kit (owner request 2026-10-21) comes before
    // goals and land development: as the last rung of the deterministic
    // ladder the upgrade never ran in 12 hours and four deaths (2026-10-22).
    if (this.opts.config.behavior?.auto_upgrade_tools !== false && !this.kindBlocked("upgrade")
      && !this.nightFalling() && !isThundering(bot) && missingIronKitFor(bot).length + nextToolUpgradesFor(bot).length > 0) {
      logger.info({ missing: [...missingIronKitFor(bot).map((piece) => piece.item), ...nextToolUpgradesFor(bot)] }, "iron kit or tools missing; upgrading equipment");
      scheduler.enqueue({
        type: "upgrade_equipment",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Make and put on a shield and iron armor, then iron tools.",
        parameters: {},
      });
      scheduler.claim();
      return;
    }

    // The owner's nether portal (2026-12-15) comes after the iron kit: the
    // casting trips go deep after lava. Near home only, where a standing
    // portal can be seen; by day, like the other errands.
    if (this.opts.netherPortal !== undefined && !this.kindBlocked("portal") && !this.nightFalling() && !isThundering(bot)
      && missingIronKitFor(bot).length === 0 && nearHome(bot, this.opts.state.home, PORTAL_CHECK_HOME_RADIUS)
      && await this.worldProbe(async () => !homeHasPortal(bot, this.opts.state.home) && portalCanAdvance(bot))) {
      logger.info("no nether portal at home; working toward one");
      scheduler.enqueue({
        type: "build_nether_portal",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Cast obsidian from lava, then build and light a nether portal by home.",
        parameters: {},
        workKey: "nether-portal",
      });
      scheduler.claim();
      return;
    }

    // The goal layer (when wired): an active autonomous goal owns the idle
    // floor. The step either resolves the goal (criteria met / blocked /
    // cancelled), enqueues one goal task, or stands by; when it handles the
    // tick it returns and the director does not also decide.
    if ((this.opts.config.background?.llm_decisions ?? true) && (this.opts.decider.backgroundRetryAt ?? 0) <= this.now()) {
      if (await this.runGoalStep(snapshot, decisionEligible)) return;
    }

    // Free time develops the land (owner request, 2026-10-05): with every
    // stockpile at target, by day and out of storms, finish the base, then
    // clear and plant the next field. The director only ever chose "wait".
    if (await this.developWhenIdle(snapshot)) return;

    if (!(this.opts.config.background?.llm_decisions ?? true) || (this.opts.decider.backgroundRetryAt ?? 0) > this.now()) {
      await this.deterministicFallback(snapshot);
      return;
    }

    // At most one decision per interval on the periodic/fallback path;
    // within the window the bot stands by, honoring the model's "wait" for
    // the whole interval. A decision-eligible pass (a task just settled)
    // decides right away — the 1s kick delay already paced the re-check.
    // The deterministic ladder runs only when the model itself fails.
    const intervalMs = (this.opts.config.background?.llm_decision_interval_seconds ?? 60) * 1000;
    const now = this.now();
    if (!decisionEligible && this.lastDecisionAt !== null && now - this.lastDecisionAt < intervalMs) return;

    try {
      const buildCheck = await this.worldProbe(() => this.opts.buildBase.needsAttention());
      // A pick that did nothing, on inputs that have not changed since, would
      // come back the same: stand by instead of asking again (up to the cap).
      const fingerprint = this.directorFingerprint(snapshot, buildCheck);
      if (!decisionEligible && this.lastDecisionIdle && fingerprint === this.lastDecisionFingerprint
        && this.lastDecisionAt !== null && now - this.lastDecisionAt < UNCHANGED_REASK_MS) return;
      const decision = await this.opts.decider.decideNextTask(
        { from: "system", instruction: "Choose the next background task." },
        this.toolContext(),
        this.buildSituation(snapshot, buildCheck),
      );
      this.lastDecisionAt = now;
      this.lastDecisionFingerprint = fingerprint;
      const applied = this.applyDirectedDecision(decision, snapshot);
      this.lastDecisionIdle = !applied || decision.task.type === "wait";
      if (!applied) await this.deterministicFallback(snapshot);
    } catch (err) {
      // Model down or invalid output: the deterministic ladder keeps the bot
      // working, and the interval is honored before the next attempt.
      logger.warn({ err: String(err) }, "director decision failed; falling back to deterministic ladder");
      this.lastDecisionAt = now;
      this.lastDecisionIdle = false;
      this.lastDecisionFingerprint = null;
      await this.deterministicFallback(snapshot);
    }
  }

  private lastIdleNotice: { key: string; at: number } | null = null;

  /** Emit state transitions at most once a minute; repeated ticks never become log/trace volume.
   * Read only the evidence captured by the deciding planner pass, including its memoized answer.
   */
  private idleDeclined(gate: string, detail: Record<string, unknown> = {}, code: ReasonCode = "scheduler.idle_locked_out"): false {
    const key = JSON.stringify({ gate, code, ...detail });
    const now = this.now();
    if (this.lastIdleNotice?.key !== key && (this.lastIdleNotice === null || now - this.lastIdleNotice.at >= 60_000)) {
      this.lastIdleNotice = { key, at: now };
      this.opts.logger.info({ gate, reasonCode: code, ...detail }, "idle development declined");
      try { activeTracer()?.start("step", "idle:development", null, { gate, ...detail }).end("ok", { code, detail: { gate, ...detail } }); }
      catch { /* Observability cannot change scheduling. */ }
    }
    return false;
  }

  private idlePlannerDeclined(gate: string, buildCooldown: boolean, rejected: Record<string, string[]> = {}): false {
    const diagnostics = this.opts.developLand?.workDiagnostics?.();
    const exclusions = diagnostics === undefined ? {} : developmentExclusions(diagnostics);
    const locked = buildCooldown || diagnostics === undefined || diagnostics.unavailable !== undefined || diagnostics.rejected.length > 0
      || ["deferred", "level_skip", "tidy_skip", "maintenance_cooldown", "sapling_cooldown", "build_busy", "unloaded", "site_unloaded"].some(reason => exclusions[reason] !== undefined);
    return this.idleDeclined(gate, { exclusions, unavailable: diagnostics?.unavailable, buildBusy: diagnostics?.buildBusy, buildingDue: diagnostics?.buildingDue, buildCooldown, rejected }, locked ? "scheduler.idle_locked_out" : "scheduler.idle_no_work");
  }

  /** True when the land planner's next step is planting or setting aside the tree farm. */
  private async treeWorkPlanned(develop: NonNullable<BackgroundManagerOptions["developLand"]>): Promise<boolean> {
    if (develop.nextWork === undefined) return false;
    const next = await this.worldProbe(async () => develop.nextWork!()).catch(() => null);
    return next !== null && next !== undefined && (next.kind === "plant_trees" || next.kind === "tree_farm");
  }

  /** Enqueue base repair or one land-development step when the bot is free. True when it enqueued. */
  private async developWhenIdle(snapshot: StockpileSnapshot): Promise<boolean> {
    const develop = this.opts.developLand;
    // A shortage waiting out its restore cooldown does not hold the land up:
    // with wood short and no oak left near home (development had cleared it)
    // the bot stood idle in daylight for 15 minutes (2026-10-06 00:32).
    if (develop === undefined) return this.idleDeclined("disabled");
    const deficit = snapshot.deficits.find((candidate) => !this.kindBlocked(candidate.kind));
    // Planting trees is how a wood shortage ends: 2 logs short with no oak
    // left near home, the restore failed again and again while this gate
    // held back the tree farm that would have fixed it (2026-12-11 21:00).
    if (deficit !== undefined && !(deficit.kind === "wood" && await this.treeWorkPlanned(develop))) return this.idleDeclined("stockpile_deficit", { deficit: deficit.kind });
    if (this.nightFalling()) return this.idleDeclined("night");
    if (isThundering(this.opts.bot)) return this.idleDeclined("thunder");
    const scheduler = this.opts.scheduler;
    if (scheduler.active !== null || scheduler.queued.some((task) => task.status === TaskStatus.QUEUED)) return this.idleDeclined("queue_busy");
    const buildCooldown = this.kindBlocked("build");
    if (!buildCooldown) {
      const buildCheck = await this.worldProbe(() => this.opts.buildBase.needsAttention());
      if (buildCheck.needsWork) {
        this.opts.logger.info({ reason: buildCheck.reason }, "base structure incomplete; starting build");
        scheduler.enqueue({ type: "build_base", priority: TaskPriority.BACKGROUND, source: "background", objective: "Build the base structure at home.", parameters: {} });
        scheduler.claim();
        return true;
      }
    }
    if (this.kindBlocked("develop")) return this.idleDeclined("develop_cooldown");
    const work = await this.worldProbe(async () => develop.hasWork());
    if (!work) return this.idlePlannerDeclined("has_work_false", buildCooldown);
    const blocked = new Set(scheduler.blockedActions().map(block => block.action));
    const rejected: Record<string, string[]> = {};
    const accepts = (candidate: { plot: string; kind: string }): boolean => {
      const cause = this.kindBlocked(`develop:${candidate.plot}`) ? "plot_cooldown"
        : blocked.has(actionFingerprint("develop_land", candidate)) ? "watchdog" : null;
      if (cause === null) return true;
      const plots = rejected[cause] ??= [];
      if (!plots.includes(candidate.plot)) plots.push(candidate.plot);
      return false;
    };
    const planned = develop.nextWork === undefined ? null : await this.worldProbe(async () => develop.nextWork!(accepts));
    if (develop.nextWork !== undefined && planned === null) return this.idlePlannerDeclined("next_work_null", buildCooldown, rejected);
    if (planned?.kind === "survey_home") {
      if (blocked.has(actionFingerprint("go_home", {}))) return this.idleDeclined("survey_home_watchdog");
      scheduler.enqueue({ type: "go_home", priority: TaskPriority.BACKGROUND, source: "background", objective: "Return home to survey eligible development work.", parameters: {}, workKey: "develop-land:survey-home" });
      scheduler.claim();
      return true;
    }
    // Defensive for integrations without the predicate-aware planner.
    if (planned !== null && !accepts(planned)) return this.idleDeclined("accepts_rejected", { planned, rejected });
    this.opts.logger.info({}, "free time; developing the land");
    scheduler.enqueue({ type: "develop_land", priority: TaskPriority.BACKGROUND, source: "background", objective: "Clear and plant the next field around home.", parameters: planned ?? {}, workKey: planned === null ? "develop-land" : `develop-land:${planned.kind}:${planned.plot}` });
    scheduler.claim();
    return true;
  }

  /**
   * Night, or evening close enough to it that new errands would run into the
   * dark: the bot stays home and goes to bed (the sleep skill waits for
   * bedtime) instead of walking off at 12,000 to be caught out.
   */
  private nightFalling(): boolean {
    const timeOfDay = this.opts.bot.time?.timeOfDay;
    if (typeof timeOfDay === "number" && timeOfDay > DAWN_TICK) return false;
    return this.opts.state.timePhase === "night" || (typeof timeOfDay === "number" && timeOfDay >= EVENING_TICK);
  }

  private shouldSleepAtHome(): boolean {
    if (this.opts.config.behavior?.auto_sleep === false || (!this.nightFalling() && !isThundering(this.opts.bot))) return false;
    const home = this.opts.state.home;
    const self = this.opts.bot.entity?.position;
    if (home === null || self == null || Math.hypot(self.x - home.x, self.z - home.z) > AUTO_SLEEP_HOME_RADIUS) return false;
    // With no bed the sleep task can only fail; the night shelter covers the
    // night instead. 144 such failures raised a stuck alert (2026-11-30).
    return !homeLacksBed(this.opts.bot, home);
  }

  private async worldProbe<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const run = (this.opts.scheduler as Scheduler & {
      runWorldAction?: <R>(owner: string, signal: AbortSignal, action: () => Promise<R>) => Promise<R>;
    }).runWorldAction;
    if (typeof run !== "function") return work(new AbortController().signal);
    const controller = new AbortController();
    try {
      return await run.call(this.opts.scheduler, `background-probe:${randomUUID()}`, controller.signal, () => work(controller.signal)) as T;
    } finally {
      // A probe owns a real lease. Retire its signal when the probe settles so
      // a reconnect cannot retain a session-scoped waiter or runner.
      controller.abort(new Error("background probe settled"));
    }
  }

  /**
   * Record a failed restore so the per-kind cooldown knows where to start
   * counting. Deterministic bookkeeping keyed by the restore task:
   * `stockpile_maintenance` -> the stockpile kind, `collect_resource` -> the
   * resource. Both loop-owned sources count toward the anti-loop cooldown —
   * the deterministic background rails and LLM-director picks — while user
   * work that fails is never the loop's to re-run.
   */
  private recordFailure(task: Task): void {
    const key = failureKey(task);
    if (key === null) return;
    const failedAt = this.now();
    const reason = task.lastError ?? "skill failed";
    this.lastFailedAt.set(key, failedAt);
    this.lastFailReason.set(key, reason);
    // Back off exponentially: with no animals (or no trees) in range, a
    // fixed one-minute retry sends the bot on the same fruitless trek all day.
    const streak = (this.failureStreak.get(key) ?? 0) + 1;
    this.failureStreak.set(key, streak);
    const cooldownMs = Math.min(MAX_RESTORE_COOLDOWN_MS, this.baseCooldownMs() * 2 ** (streak - 1));
    this.retryAt.set(key, failedAt + cooldownMs);
    this.opts.backgroundFailures?.upsert({ action: key, failedAt, retryAt: failedAt + cooldownMs, reason });
  }

  private baseCooldownMs(): number {
    return (this.opts.config.background?.restore_cooldown_seconds ?? 60) * 1000;
  }

  /**
   * Deterministic "may this kind's restore run now" gate. The single
   * read-only blocker is a restore that failed within the cooldown window.
   * There is deliberately no bot-state block for food: `gather_food`
   * reordered its hunt so a *nearby* animal is killed even at low health
   * (passives cannot fight back; auto-eat turns the meat into regen), and
   * the skill itself reports LOW_HEALTH when nothing is huntable. Re-running
   * after cooldown is how the bot notices the world changed. Nothing here
   * consults the LLM.
   */
  private restoreBlock(key: string): RestoreBlock | null {
    const failedAt = this.lastFailedAt.get(key);
    if (failedAt === undefined) return null;
    const remainingMs = (this.retryAt.get(key) ?? failedAt + this.baseCooldownMs()) - this.now();
    if (remainingMs <= 0) {
      this.lastFailedAt.delete(key);
      this.retryAt.delete(key);
      this.lastFailReason.delete(key);
      this.lastBlockNotice.delete(key);
      this.opts.backgroundFailures?.remove(key);
      return null;
    }
    return {
      code: "COOLDOWN",
      message: `restore failed (${this.lastFailReason.get(key) ?? "previous restore failed"}); retry in ${Math.ceil(remainingMs / 1000)}s`,
    };
  }

  /**
   * True when the kind must stand down this tick. Logs exactly ONE warn per
   * block state entry, so a 60s cooldown does not spam the log every second
   * — the tick returns silently while the block holds, and stops game chat
   * entirely (the skills throttle their own announcements as a second layer).
   */
  /** Queue build_base when home has no house yet (see the call site). */
  private async buildHouseFirst(): Promise<boolean> {
    if (this.kindBlocked("build") || this.nightFalling()) return false;
    const shell = await this.worldProbe(() => this.opts.buildBase.needsAttention());
    if (!shell.needsWork) return false;
    this.opts.logger.info({ reason: shell.reason }, "home has no house yet; building it before the iron kit");
    this.opts.scheduler.enqueue({
      type: "build_base",
      priority: TaskPriority.BACKGROUND,
      source: "background",
      objective: "Build the base structure at home.",
      parameters: {},
      workKey: "build-base",
    });
    this.opts.scheduler.claim();
    return true;
  }

  /**
   * A food crisis right after a respawn sent the bot farming with empty
   * hands, and the first zombie killed it (deaths 596-597, 2026-12-13): the
   * crisis came before the rearm. While the bot itself is not hungry, make
   * the stone sword first (seconds at home). Once per window, so a sword
   * that cannot be made never holds food back.
   */
  private armBeforeFoodCrisis(bot: Bot): boolean {
    if (!Number.isFinite(bot.food) || bot.food < CRISIS_REARM_MIN_FOOD || bot.inventory?.items === undefined) return false;
    if (bot.inventory.items().some((item) => item.count > 0 && item.name.endsWith("_sword"))) return false;
    const now = this.now();
    if (this.lastCrisisRearmAt !== null && now - this.lastCrisisRearmAt < CRISIS_REARM_WINDOW_MS) return false;
    this.lastCrisisRearmAt = now;
    this.opts.logger.info({ food: bot.food }, "food crisis with no weapon; arming first");
    this.opts.scheduler.enqueue({
      type: "ensure_item",
      priority: TaskPriority.MAINTENANCE,
      source: "maintenance",
      objective: "Re-arm before gathering food: stone_sword.",
      parameters: { item: "stone_sword", quantity: 1 },
      workKey: "rearm:stone_sword",
    });
    this.opts.scheduler.claim();
    return true;
  }

  /**
   * The anti-loop watchdog holds tidy_home. Enqueued anyway, the held task
   * took every background tick for ten minutes and nothing else ran
   * (2026-12-20 13:04).
   */
  private tidyHeld(): boolean {
    const fingerprint = actionFingerprint("tidy_home", {});
    return this.opts.scheduler.blockedActions().some(block => block.action === fingerprint);
  }

  private kindBlocked(key: string): boolean {
    const block = this.restoreBlock(key);
    if (block === null) return false;
    if (this.lastBlockNotice.get(key) !== block.code) {
      this.lastBlockNotice.set(key, block.code);
      this.opts.logger.warn({ kind: key, block: block.message }, "background restore standing by");
    }
    return true;
  }

  /**
   * Phase 7 door-stop ladder: restore the prioritized shortage, then
   * storage, then stand by. Only used when the LLM director is disabled or
   * the model call failed — the bot keeps working while the LLM is down.
   */
  private async deterministicFallback(snapshot: StockpileSnapshot): Promise<void> {
    // Ordinary restores stay at BACKGROUND priority: they only run when no
    // foreground work owns the floor. Same cooldown gate as the crisis path.
    // A kind on cooldown passes to the next one: a fuel restore failing on a
    // wedged furnace (22:21-23:12) left wood and torches unrestored behind it.
    const tried = new Set<string>();
    let candidates = snapshot.deficits;
    let deficit = this.opts.maintenance.prioritize(snapshot);
    while (deficit !== null && !tried.has(deficit.kind) && this.kindBlocked(deficit.kind)) {
      const blocked: string = deficit.kind;
      tried.add(blocked);
      candidates = candidates.filter((candidate) => candidate.kind !== blocked);
      deficit = candidates.length === 0 ? null : this.opts.maintenance.prioritize({ ...snapshot, deficits: candidates });
    }
    if (deficit !== null && !tried.has(deficit.kind)) {
      this.opts.logger.info({ kind: deficit.kind, deficit: deficit.deficit }, "stockpile shortage; starting maintenance");
      this.opts.maintenance.runMaintenance(deficit);
      return; // the task-settled hook re-checks when the run ends.
    }
    // Every shortage on cooldown: the rest of the ladder still runs.

    // The centralized stockpile shed comes before storage expansion: chests,
    // the table, and the furnace land on blueprint slots inside it, so the
    // structure is the first infrastructure a healthy bot builds.
    const buildCheck = await this.worldProbe(() => this.opts.buildBase.needsAttention());
    if (!this.kindBlocked("build") && buildCheck.needsWork) {
      this.opts.logger.info({ reason: buildCheck.reason }, "base structure incomplete; starting build");
      this.opts.scheduler.enqueue({
        type: "build_base",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Build the base structure at home.",
        parameters: {},
      });
      this.opts.scheduler.claim();
      return;
    }

    // Phase 11: home storage is the next background need (spec 22).
    const storageCheck = await this.worldProbe((signal) => this.opts.organizeStorage.needsAttention(signal));
    if (storageCheck.needsWork) {
      this.opts.logger.info({ reason: storageCheck.reason }, "storage needs organization; starting storage pass");
      this.opts.scheduler.enqueue({
        type: "organize_storage",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Organize home storage by category, expanding when full.",
        parameters: {},
      });
      this.opts.scheduler.claim();
      return;
    }

    // Phase 13 (spec 10.2): opportunistic tool upgrades run only when
    // nothing else needs the floor (and not on a failure cooldown).
    if (this.opts.config.behavior?.auto_upgrade_tools !== false) {
      if (this.kindBlocked("upgrade")) return;
      this.opts.logger.info({}, "stockpiles healthy; checking for tool upgrades");
      this.opts.scheduler.enqueue({
        type: "upgrade_equipment",
        priority: TaskPriority.BACKGROUND,
        source: "background",
        objective: "Upgrade tools when resources allow.",
        parameters: {},
      });
      this.opts.scheduler.claim();
      return;
    }

    this.opts.logger.info({ levels: snapshot.levels }, "stockpiles healthy; standing by");
  }

  /**
   * The curated situation digest handed to the director (spec 19: concise,
   * high-signal — never raw world dumps): measured stockpiles and shortages,
   * time of day, and every recent failed restore so the model can weigh
   * retries with facts instead of guessing.
   */
  private buildSituation(
    snapshot: StockpileSnapshot,
    buildCheck: { needsWork: boolean; reason: string | null },
  ): string {
    const lines: string[] = [];
    if (snapshot.deficits.length === 0) {
      lines.push("Stockpiles: all at or above target.");
    } else {
      const shortages = snapshot.deficits
        .map((d) => `${d.kind} ${d.current}/${d.target} (${d.deficit} short)`)
        .join("; ");
      lines.push(`Stockpiles: ${shortages}.`);
    }
    // The model kept choosing restores for full stockpiles, which the veto
    // skips; name the kinds a restore would actually act on.
    const actionable = this.actionableStockpileKinds(snapshot);
    lines.push(`Stockpile restores that can act now: ${actionable.length > 0 ? actionable.join(", ") : "none (choose stockpile_maintenance only for a kind listed here)"}.`);
    lines.push(
      `Base structure: ${buildCheck.needsWork ? `incomplete (${buildCheck.reason ?? "needs work"})` : "complete"}.`,
    );
    lines.push(`Time of day: ${this.opts.state.timePhase ?? "unknown"}.`);

    const failures: string[] = [];
    const now = this.now();
    const cooldowns = [...this.retryAt].filter(([, at]) => at > now);
    if (cooldowns.length > 0) lines.push(`Unavailable work (choose another task or wait): ${cooldowns.map(([key, at]) => `${key} retry in ${Math.ceil((at - now) / 1000)}s`).join("; ")}.`);
    for (const [key, at] of this.lastFailedAt) {
      const ageMin = Math.max(0, Math.round((now - at) / 60_000));
      failures.push(`${key} restore failed (${this.lastFailReason.get(key) ?? "no reason recorded"}) ${ageMin}m ago`);
    }
    if (failures.length > 0) lines.push(`Recent failures: ${failures.join("; ")}.`);

    // Anti-loop watchdog blocks: the scheduler gate already holds these
    // actions, and the director must not keep proposing them.
    const blocks = this.opts.scheduler.blockedActions();
    if (blocks.length > 0) {
      lines.push(
        `Blocked actions (do not retry until the cooldown expires): ${blocks
          .map((b) => `${b.action} (${b.reason}; retry in ${b.retryInSeconds}s)`)
          .join("; ")}.`,
      );
    }

    return lines.join("\n");
  }

  /** Stockpile kinds short of target and not cooling down after a failed restore. */
  private actionableStockpileKinds(snapshot: StockpileSnapshot): string[] {
    const now = this.now();
    return snapshot.deficits
      .map((deficit) => deficit.kind)
      .filter((kind) => (this.retryAt.get(kind) ?? 0) <= now);
  }

  /**
   * What the director's choice depends on, minus the clock: which restores
   * can act, the base, the time of day, the active goal, the cooldowns,
   * failures and watchdog blocks. Counts and countdowns are left out so they do not look like news.
   */
  private directorFingerprint(snapshot: StockpileSnapshot, buildCheck: { needsWork: boolean }): string {
    const now = this.now();
    return JSON.stringify({
      restores: this.actionableStockpileKinds(snapshot),
      build: buildCheck.needsWork,
      phase: this.opts.state.timePhase ?? null,
      goal: this.opts.goals?.active()?.id ?? null,
      cooldowns: [...this.retryAt].filter(([, at]) => at > now).map(([key]) => key).sort(),
      failures: [...this.lastFailedAt.keys()].sort(),
      blocked: this.opts.scheduler.blockedActions().map((block) => block.action).sort(),
    });
  }

  /**
   * Execute one validated director decision: map it onto a scheduler task the
   * TaskDispatcher can run. Deterministic vetoes still apply — a directed
   * stockpile restore for a kind cooling down after a failure (or with no
   * real deficit) is skipped, and the model's "wait" stands for the
   * interval. The chosen task is claimed immediately so it becomes ACTIVE
   * and the dispatcher runs it.
   */
  private applyDirectedDecision(decision: NextTaskDecision, snapshot: StockpileSnapshot): boolean {
    const { scheduler, maintenance, bus, logger } = this.opts;
    const task = decision.task;
    bus.emit("director.decided", { task: task.type, rationale: decision.rationale ?? null });

    switch (task.type) {
      case "wait": {
        logger.info({}, "director standing by");
        // Waiting is done at home. Out of work at a field 25 blocks off, the
        // bot stood beside a cave mouth for four minutes until zombies came
        // up and killed it at full health (death 536, 2026-12-10).
        const home = this.opts.state.home;
        const self = this.opts.bot.entity?.position;
        if (home !== null && self !== undefined && self !== null && Math.hypot(self.x - home.x, self.z - home.z) > IDLE_HOME_RADIUS) {
          scheduler.enqueue({
            type: "go_home",
            priority: TaskPriority.BACKGROUND,
            source: "background",
            objective: "Nothing to do; wait at home.",
            parameters: {},
            workKey: "idle-return-home",
          });
          scheduler.claim();
        }
        return true;
      }
      case "collect_resource": {
        if (this.kindBlocked(`resource:${task.resource}`)) return false;
        const quantity = Math.min(task.quantity, AUTONOMOUS_GATHER_MAX);
        scheduler.enqueue({
          type: "collect_resource",
          priority: TaskPriority.BACKGROUND,
          source: "director",
          objective: `Gather ${quantity} ${resourceLabel(task.resource)}.`,
          parameters: { resource: task.resource, quantity },
        });
        scheduler.claim();
        return true;
      }
      case "stockpile_maintenance": {
        const deficit = snapshot.deficits.find((d) => d.kind === task.kind);
        if (deficit === undefined) {
          logger.info({ kind: task.kind }, "directed maintenance for a full stockpile; skipping");
          return false;
        }
        // kindBlocked logs the standing-by notice itself.
        if (this.kindBlocked(task.kind)) return false;
        maintenance.runMaintenance(deficit);
        return true;
      }
      case "organize_storage":
        scheduler.enqueue({
          type: "organize_storage",
          priority: TaskPriority.BACKGROUND,
          source: "director",
          objective: "Organize home storage by category, expanding when full.",
          parameters: {},
        });
        scheduler.claim();
        return true;
      case "build_base":
        // A failed build stands down into the same per-kind cooldown.
        if (this.kindBlocked("build")) return false;
        scheduler.enqueue({
          type: "build_base",
          priority: TaskPriority.BACKGROUND,
          source: "director",
          objective: "Build the base structure at home.",
          parameters: {},
        });
        scheduler.claim();
        return true;
      case "go_home":
        scheduler.enqueue({
          type: "go_home",
          priority: TaskPriority.BACKGROUND,
          source: "director",
          objective: "Return home.",
          parameters: {},
        });
        scheduler.claim();
        return true;
    }
  }

  /** The same deterministic environment the chat tools act on. */
  private toolContext(): ToolContext {
    return {
      bot: this.opts.bot,
      state: this.opts.state,
      config: this.opts.config,
      bus: this.opts.bus,
      scheduler: this.opts.scheduler,
      bootstrap: this.opts.bootstrap,
      maintenance: this.opts.maintenance,
      storage: this.opts.storage,
      tasks: this.opts.tasks,
      goals: this.opts.goals,
    };
  }

  /**
   * Goal layer (bolt-on): one active autonomous goal owns the idle floor.
   * Returns true when this tick was handled by the goal machinery, false to
   * fall through to the normal director/ladder path.
   *
   * Order of business:
   *  1. If the success criteria are all satisfied right now, the goal is
   *     complete — deterministically, no LLM call.
   *  2. If no goal is active, try the one canned background recipe (healthy
   *     stockpiles, no pickaxe, cooldown elapsed).
   *  3. Otherwise choose ONE next action for the goal, throttled exactly like
   *     the director's decisions.
   */
  private async runGoalStep(
    snapshot: StockpileSnapshot,
    decisionEligible: boolean,
  ): Promise<boolean> {
    const goals = this.opts.goals;
    if (goals === undefined) return false;

    const goal = goals.active();
    if (goal === null) return this.maybeEstablishGoal(snapshot);

    // A goal that keeps killing the bot is given up: four deaths in 35
    // minutes on iron trips for the mining-expedition goal (18:54-19:27,
    // 2026-10-05), each respawn sent straight back into the caves.
    const deathsDuringGoal = (this.opts.recentDeathTimes?.() ?? []).filter((at) => at >= Date.parse(goal.createdAt)).length;
    if (deathsDuringGoal >= GOAL_MAX_DEATHS) {
      goals.cancel(`given up after ${deathsDuringGoal} deaths working toward it`);
      this.opts.logger.warn({ goalId: goal.id, deaths: deathsDuringGoal }, "goal abandoned after repeated deaths");
      return true;
    }

    // Nor is the next step taken right after a death: the respawned bot was
    // sent straight back to the trip that killed it and drowned three
    // minutes later (2026-10-06 02:50, 02:54).
    const lastDeath = (this.opts.recentDeathTimes?.() ?? [])[0];
    if (lastDeath !== undefined && this.now() - lastDeath < GOAL_AFTER_DEATH_PAUSE_MS) return false;

    this.bindGoalProjects(goal);
    const facts = this.goalFacts(goal.successCriteria, snapshot);
    const check = evaluateSuccessCriteria(goal, facts);
    if (check.satisfied && goal.successCriteria.length > 0) {
      // Met before the goal took a single step: the owner wants more, not
      // an instant "done".
      const raised = goal.source === "owner" && goal.recentResults.length === 0 && goal.currentStep === null
        ? raiseMetCountCriteria(goal.successCriteria, facts)
        : null;
      if (raised !== null) {
        goals.updateCriteria(goal.id, raised);
        this.opts.logger.info({ goalId: goal.id, criteria: raised.map(criterionLabel) }, "goal criteria already met at start; raised to require new work");
        return true;
      }
      goals.complete("success criteria met");
      this.opts.logger.info({ goalId: goal.id }, "goal completed by criteria");
      return true;
    }

    // The owner paused this goal: no new step until they resume it. The
    // director's own upkeep still runs.
    if (goal.pausedAt !== undefined) return false;

    // A build the goal is waiting on that can never verify ends the goal:
    // nothing the goal driver chooses can finish a failed or cancelled build.
    for (const criterion of check.unmet) {
      if (this.opts.buildProjects === undefined) break;
      if (criterion.kind !== "building_verified" || criterion.target !== "project" || criterion.projectId === undefined) continue;
      const status = facts.projects?.[criterion.projectId];
      if (status === "failed" || status === "cancelled" || status === undefined) {
        goals.block(`build ${criterion.projectName ?? criterion.projectId} is ${status ?? "gone"}`);
        return true;
      }
    }

    // The goal's own project work is still queued or running: let it finish
    // instead of asking the model for another step on top of it.
    if (this.goalProjectWorkPending(goal)) return true;

    // Same decision throttle as the director: at most one LLM decision per
    // interval, bypassed only when a settle-kick made this pass eligible.
    const intervalMs = (this.opts.config.background?.llm_decision_interval_seconds ?? 60) * 1000;
    const now = this.now();
    if (!decisionEligible && this.lastDecisionAt !== null && now - this.lastDecisionAt < intervalMs) return true;

    this.lastDecisionAt = now;
    return this.decideGoalStep(goal.id, snapshot);
  }

  /**
   * Facts to evaluate goal criteria against: stockpile levels (carried +
   * stored) and carried + equipped item counts. Equipment lives on the
   * entity, not `bot.inventory`, so a count must look in both places — an
   * equipped pickaxe is still a carried pickaxe for readiness.
   */
  private goalFacts(
    criteria: readonly SuccessCriterion[],
    snapshot: StockpileSnapshot,
  ) {
    const needsInventory = criteria.some((c) => c.kind === "inventory");
    const inventory: Record<string, number> = {};
    if (needsInventory) {
      for (const item of this.opts.bot.inventory.items()) {
        const name = bareName(item.name);
        inventory[name] = (inventory[name] ?? 0) + item.count;
      }
      const equipment = this.opts.bot.entity?.equipment ?? [];
      for (const equipped of equipment) {
        if (equipped === null) continue;
        const name = bareName(equipped.name);
        inventory[name] = (inventory[name] ?? 0) + 1;
      }
      for (const c of criteria) {
        if (c.kind === "inventory") inventory[c.item] ??= 0;
      }
    }
    const facts: GoalFacts = { stockpile: snapshot.levels, inventory };
    const here = normalizeDimension(String(this.opts.bot.game?.dimension ?? "overworld"));
    for (const c of criteria) {
      if (c.kind === "building_verified" && c.target === "base") {
        facts.baseVerified = this.opts.buildBase.verifiedComplete?.() ?? false;
      } else if (c.kind === "building_verified" && c.projectId !== undefined) {
        const status = this.opts.buildProjects?.getProject(c.projectId)?.status;
        if (status !== undefined) (facts.projects ??= {})[c.projectId] = status;
      } else if (c.kind === "chest_contains") {
        const contents = rememberedChestContents(this.opts.state.worldId, c.chest, this.opts.storage);
        if (contents !== null) (facts.chests ??= {})[chestKey(c.chest)] = contents;
      } else if (c.kind === "area_cleared" && normalizeDimension(c.dimension) === here) {
        // The same cell rule the clear-area verifier applies; an unloaded
        // cell reads unobserved and keeps the box unmet.
        const inspection = verifyClearArea(this.opts.bot, c.bounds, 1);
        const data = inspection.data;
        if (data !== undefined) (facts.areas ??= {})[boundsKey(c.dimension, c.bounds)] = { inspected: data.inspected, verified: data.verified };
      }
    }
    return facts;
  }

  /**
   * Bind each unbound building_verified project criterion to a concrete
   * build the first time one matches (the owner may queue "finish the house"
   * before or after starting it), and persist the binding.
   */
  private bindGoalProjects(goal: Goal): void {
    const projects = this.opts.buildProjects;
    if (projects === undefined) return;
    let changed = false;
    const criteria = goal.successCriteria.map((criterion): SuccessCriterion => {
      if (criterion.kind !== "building_verified" || criterion.target !== "project" || criterion.projectId !== undefined) return criterion;
      const project = projects.findForGoal(criterion.match, goal.createdAt);
      if (project === null) return criterion;
      changed = true;
      this.opts.logger.info({ goalId: goal.id, projectId: project.id, userGoal: project.userGoal }, "goal bound to build project");
      return { ...criterion, projectId: project.id, projectName: project.userGoal.slice(0, 60) };
    });
    if (changed) this.opts.goals?.updateCriteria(goal.id, criteria);
  }

  /** True while runnable scheduler work belongs to a project this goal is tracking. */
  private goalProjectWorkPending(goal: Goal): boolean {
    const ids = new Set<string>();
    for (const c of goal.successCriteria) {
      if ((c.kind === "building_verified" || c.kind === "area_cleared") && "projectId" in c && c.projectId !== undefined) ids.add(c.projectId);
    }
    if (ids.size === 0) return false;
    const scheduler = this.opts.scheduler;
    if (scheduler.active?.projectId !== undefined && ids.has(scheduler.active.projectId)) return true;
    return scheduler.queued.some((task) => task.projectId !== undefined && ids.has(task.projectId) && isRunnable(task));
  }

  /**
   * The one canned background goal: with every stockpile at/above target and
   * no usable pickaxe anywhere, establish "prepare for a mining expedition"
   * with the readiness criteria the user described. Gated by a cooldown so a
   * completed goal is not instantly re-armed on the next healthy tick.
   */
  private maybeEstablishGoal(snapshot: StockpileSnapshot): boolean {
    const goals = this.opts.goals;
    if (goals === undefined || goals.active() !== null) return false;

    const targets = snapshot.targets;
    for (const kind of STOCKPILE_PRIORITY_ORDER) {
      if (snapshot.levels[kind] < targets[kind]) return false;
    }

    const criteria: SuccessCriterion[] = [
      { kind: "stockpile", stockpile: "food", min: 32 },
      { kind: "stockpile", stockpile: "torches", min: 64 },
      { kind: "inventory", item: "iron_pickaxe", min: 1 },
    ];
    const facts = this.goalFacts(criteria, snapshot);
    if ((facts.inventory?.["iron_pickaxe"] ?? 0) > 0) return false;

    const cooldownMs = (this.opts.config.background?.goal_cooldown_seconds ?? 900) * 1000;
    const now = this.now();
    // No expedition right after a death: the respawned bot has stone tools
    // and no armor, and the last trip is what killed it.
    const deathTimes = this.opts.recentDeathTimes?.() ?? [];
    const lastDeath = deathTimes[0];
    if (lastDeath !== undefined && now - lastDeath < GOAL_AFTER_DEATH_PAUSE_MS) return false;
    // Two deaths in the last few hours: stay home longer. The 1-hour pause
    // alone ran out at 20:27 and the expedition died again at 20:30.
    if (deathTimes.filter((at) => now - at < GOAL_UNSAFE_WINDOW_MS).length >= GOAL_MAX_DEATHS) return false;
    if (this.lastBackgroundGoalAt !== null && now - this.lastBackgroundGoalAt < cooldownMs) return false;

    this.lastBackgroundGoalAt = now;
    goals.start({ description: "Prepare for a mining expedition.", source: "background", successCriteria: criteria });
    return true;
  }

  /**
   * One validated goal decision: map the LLM's single next action onto a
   * goal-sourced scheduler task (with the goal's id so results can be traced
   * back), set the goal's current step, and claim the slot — or settle the
   * goal terminal states (`complete` / `abandon`). Model failures stand the
   * tick down; the periodic interval re-checks.
   */
  private async decideGoalStep(goalId: string, snapshot: StockpileSnapshot): Promise<boolean> {
    const goals = this.opts.goals!;
    const goal = goals.active();
    if (goal === null || goal.id !== goalId) return false;

    const situation = this.buildGoalSituation(goal, snapshot);
    let decision: NextGoalActionDecision;
    try {
      decision = await this.opts.decider.decideGoalAction(
        { from: "system", instruction: "Choose the next action toward the goal." },
        this.toolContext(),
        situation,
      );
    } catch (err) {
      // Model down or invalid output: keep the goal, stand down this tick.
      this.opts.logger.warn({ err: String(err), goalId }, "goal decision failed; standing by");
      return true;
    }

    const action = decision.action;
    this.opts.bus.emit("director.decided", { task: action.type, rationale: decision.rationale ?? null });

    if (action.type === "wait") {
      goals.recordStandingBy(action.type);
      this.opts.logger.info({ goalId }, "goal standing by");
      return true;
    }
    if (action.type === "complete") {
      // A measured definition of done outranks the model's verdict: with
      // criteria on the goal, "complete" only lands when the world agrees
      // (the driver completes it deterministically the moment it does).
      if (goal.successCriteria.length > 0) {
        const facts = this.goalFacts(goal.successCriteria, snapshot);
        const unmet = evaluateSuccessCriteria(goal, facts).unmet;
        if (unmet.length > 0) {
          goals.recordNote("complete", "failed", `not done yet: ${unmet.map((c) => criterionProgress(c, facts)).join("; ")}`);
          this.opts.logger.info({ goalId, unmet: unmet.map(criterionLabel) }, "goal completion refused; criteria unmet");
          return true;
        }
      }
      goals.complete(decision.rationale ?? "goal achieved");
      return true;
    }
    if (action.type === "abandon") {
      goals.cancel(decision.rationale ?? "gave up on the goal");
      return true;
    }

    if (action.type === "resume_build") return this.resumeGoalBuild(goal);
    if (action.type === "clear_area") return this.startGoalClear(goal, snapshot);

    const args = actionArguments(action);
    if (action.type === "collect_resource") args.quantity = Math.min(action.quantity, AUTONOMOUS_GATHER_MAX);
    if (action.type === "deliver_items") {
      // Deliveries go to the goal's own frozen chest: the unmet criterion for
      // this item first, else any chest criterion the goal names.
      const chests = goal.successCriteria.filter((c): c is Extract<SuccessCriterion, { kind: "chest_contains" }> => c.kind === "chest_contains");
      const facts = this.goalFacts(chests, snapshot);
      const unmet = evaluateSuccessCriteria({ successCriteria: chests }, facts).unmet as typeof chests;
      const target = unmet.find((c) => c.item === bareName(action.item)) ?? chests.find((c) => c.item === bareName(action.item)) ?? unmet[0] ?? chests[0];
      if (target === undefined) {
        goals.recordNote(action.type, "failed", "the goal names no chest to deliver into");
        return true;
      }
      args.item = bareName(action.item);
      args.chest = target.chest;
    }
    if (action.type === "stockpile_maintenance") {
      // The restore needs a target and deficit: bare `{kind}` replanned to a
      // zero deficit and settled instantly, and the goal re-chose the same
      // no-op every 4 seconds for 17 hours ("torches stockpile >= 128" at 66,
      // 2026-10-24). Restore toward the goal's own threshold when it asks for
      // more than the everyday target.
      const target = Math.max(
        snapshot.targets[action.kind],
        ...goal.successCriteria.map((c) => (c.kind === "stockpile" && c.stockpile === action.kind ? c.min : 0)),
      );
      const current = snapshot.levels[action.kind];
      if (current >= target) {
        goals.recordStandingBy(action.type, `${action.kind} already at ${current} (target ${target}); choose a different action`);
        this.opts.logger.info({ goalId, kind: action.kind, current, target }, "goal stockpile step already satisfied; not dispatched");
        return true;
      }
      Object.assign(args, { target, current, deficit: Math.min(target - current, AUTONOMOUS_GATHER_MAX) });
    }
    const parameters = { ...args, goalId };
    const stepLabel = goalStepLabel(action.type, args);
    goals.setCurrentStep(stepLabel);
    this.opts.scheduler.enqueue({
      type: action.type,
      priority: TaskPriority.BACKGROUND,
      source: "goal",
      objective: `[goal] ${stepLabel}`,
      parameters,
    });
    this.opts.scheduler.claim();
    this.opts.logger.info({ goalId, type: action.type }, "goal step dispatched");
    return true;
  }

  /** resume_build: reopen and schedule the build the goal is tracking. */
  private resumeGoalBuild(goal: Goal): boolean {
    const goals = this.opts.goals!;
    const criterion = goal.successCriteria.find((c): c is Extract<SuccessCriterion, { kind: "building_verified"; target: "project" }> =>
      c.kind === "building_verified" && c.target === "project");
    if (criterion === undefined || criterion.projectId === undefined || this.opts.buildProjects === undefined) {
      goals.recordNote("resume_build", "failed", criterion === undefined
        ? "the goal tracks no build project (use build_base for the home shed)"
        : "no matching build project has been started yet; the owner must start it");
      return true;
    }
    const task = this.opts.buildProjects.resumeProject(criterion.projectId);
    if (task === null) {
      goals.recordNote("resume_build", "failed", `build ${criterion.projectName ?? criterion.projectId} has no work left to schedule`);
      return true;
    }
    goals.setCurrentStep(`resume build ${criterion.projectName ?? ""}`.trim());
    goals.recordNote("resume_build", "completed", `resumed build ${criterion.projectName ?? criterion.projectId}`);
    this.opts.scheduler.claim();
    this.opts.logger.info({ goalId: goal.id, projectId: criterion.projectId, taskId: task.id }, "goal resumed build project");
    return true;
  }

  /**
   * clear_area: create (or resume — same frozen geometry, same hash) the
   * terrain clear for the goal's first unmet area box and remember the
   * project so its progress holds off further decisions.
   */
  private startGoalClear(goal: Goal, snapshot: StockpileSnapshot): boolean {
    const goals = this.opts.goals!;
    const areas = goal.successCriteria.filter((c): c is AreaClearedCriterion => c.kind === "area_cleared");
    const facts = this.goalFacts(areas, snapshot);
    const area = areas.find((c) => !evaluateSuccessCriteria({ successCriteria: [c] }, facts).satisfied) ?? areas[0];
    if (area === undefined || this.opts.buildProjects === undefined) {
      goals.recordNote("clear_area", "failed", "the goal names no area to clear");
      return true;
    }
    const dimension = normalizeDimension(area.dimension);
    try {
      const plan = createFrozenTerrainPlan({
        world: this.opts.config.server.world_key,
        dimension,
        anchor: { ...area.anchor, dimension },
        bounds: area.bounds,
        specification: { kind: "clear", anchor: area.anchorKind, width: area.width, length: area.length, height: area.height },
      });
      const result = this.opts.buildProjects.createTerrainProject({ userGoal: `[goal] ${goal.description}`, source: "goal", plan });
      this.opts.scheduler.claim();
      goals.updateCriteria(goal.id, goal.successCriteria.map((c) => (c === area ? { ...area, projectId: result.project.id } : c)));
      goals.setCurrentStep(`clear ${area.width}x${area.length} area`);
      goals.recordNote("clear_area", "completed", `${result.resumed ? "resumed" : "started"} clearing ${area.width}x${area.length}x${area.height}`);
      this.opts.logger.info({ goalId: goal.id, projectId: result.project.id, resumed: result.resumed }, "goal clear-area project started");
    } catch (err) {
      goals.recordNote("clear_area", "failed", `could not start the clear: ${err instanceof Error ? err.message : String(err)}`);
    }
    return true;
  }

  /**
   * The goal context digest handed to the LLM: the objective, its criteria,
   * where it is now, and what the last few actions accomplished — plus the
   * same high-signal situation lines the director sees.
   */
  private buildGoalSituation(goal: Goal, snapshot: StockpileSnapshot): string {
    const lines: string[] = [
      `Objective: ${goal.description}`,
      `Source: ${goal.source}`,
    ];
    if (goal.successCriteria.length > 0) {
      lines.push(`Success criteria (complete when all are met): ${goal.successCriteria.map(criterionLabel).join("; ")}.`);
      const facts = this.goalFacts(goal.successCriteria, snapshot);
      lines.push(`Measured now: ${goal.successCriteria.map((c) => criterionProgress(c, facts)).join("; ")}.`);
    }
    if (goal.currentStep !== null) lines.push(`Current step: ${goal.currentStep}.`);
    // A build the goal waits on that is stuck says what it lacks, so the next
    // step can fetch it (collect_resource / ensure_item) before resume_build.
    for (const c of goal.successCriteria) {
      if (c.kind !== "building_verified" || c.target !== "project" || c.projectId === undefined) continue;
      const blocker = this.opts.blockers?.forProject(c.projectId);
      if (blocker !== null && blocker !== undefined) lines.push(`Build blocker: ${blocker.summary}`);
    }
    if (goal.recentResults.length > 0) {
      const outcomes = goal.recentResults
        .map((r) => `${r.action} ${r.outcome}${r.message ? ` (${r.message})` : ""}`)
        .join("; ");
      lines.push(`Recent results: ${outcomes}.`);
    }
    lines.push(`Time of day: ${this.opts.state.timePhase ?? "unknown"}.`);
    const blocks = this.opts.scheduler.blockedActions();
    if (blocks.length > 0) {
      lines.push(
        `Blocked actions (do not retry until the cooldown expires): ${blocks
          .map((b) => `${b.action} (${b.reason}; retry in ${b.retryInSeconds}s)`)
          .join("; ")}.`,
      );
    }
    return lines.join("\n");
  }
}

/**
 * The action's concrete parameters (the goal id is added by the caller).
 * Discriminated-union narrowing: each branch contributes its own fields.
 */
function actionArguments(
  action: {
    type: string;
  } & Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(action)) {
    if (key !== "type" && value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * One trip's worth for self-chosen gathering. The schema allows 1024 for
 * owner-sized orders, and the model reached for that maximum ("collect 1024
 * iron_ore" for one pickaxe), then retried it until the watchdog stepped in.
 */
export const AUTONOMOUS_GATHER_MAX = 64;

/** Short step label for a goal action ("collect 16 food" / "craft an iron pickaxe"). */
function goalStepLabel(type: string, args: Record<string, unknown>): string {
  switch (type) {
    case "collect_resource":
      return `collect ${String(args.quantity ?? "?")} ${String(args.resource ?? "?")}`;
    case "ensure_item":
      return `ensure ${String(args.quantity ?? "?")} ${String(args.item ?? "?")}`;
    case "stockpile_maintenance":
      return `restore ${String(args.kind ?? "?")} stockpile`;
    case "organize_storage":
      return "organize storage";
    case "build_base":
      return "build the base";
    case "go_home":
      return "go home";
    case "upgrade_equipment":
      return "upgrade equipment";
    case "deliver_items":
      return `deliver ${String(args.quantity ?? "?")} ${String(args.item ?? "?")}`;
    default:
      return type;
  }
}

/** How close the bot must be for home's chunks to be trusted as loaded. */
const BED_CHECK_HOME_RADIUS = 32;
/** Within this of home a standing portal can be seen, so its absence is real. */
const PORTAL_CHECK_HOME_RADIUS = 32;

/** True when the bot is within `radius` (across) of home. */
function nearHome(bot: Bot, home: AgentState["home"], radius: number): boolean {
  const self = bot.entity?.position;
  return home !== null && self !== undefined && self !== null && Math.hypot(self.x - home.x, self.z - home.z) <= radius;
}
/** The sleep skill's bed search radius around home. */
const HOME_BED_RADIUS = 16;

/**
 * True when the bot is near home and no bed stands within the sleep skill's
 * reach of it. Far from home the chunks may be unloaded, so it says false.
 */
/** What the last look at home found, per bot: away from home, the bed cannot be seen. */
const lastBedLook = new WeakMap<object, { home: string; lacks: boolean }>();

/**
 * True when home has no bed. Away from home the last look decides: read as
 * "has a bed" whenever the bot was out mining, the bed repair never ran by
 * day, and after a creeper took the bed every night went to a dug shelter
 * (2026-12-15 21:44 onward; the dusk trip home was too late for wool).
 */
export function homeLacksBed(bot: Bot, home: AgentState["home"]): boolean {
  const self = bot.entity?.position;
  if (home === null || self === undefined || self === null) return false;
  const key = `${home.dimension}:${Math.floor(home.x)},${Math.floor(home.z)}`;
  if (Math.hypot(self.x - home.x, self.z - home.z) > BED_CHECK_HOME_RADIUS) {
    const last = lastBedLook.get(bot);
    return last !== undefined && last.home === key && last.lacks;
  }
  const point = new Vec3(home.x, home.y, home.z);
  const lacks = findBlocksNearPoint(bot, point, isBedBlock, HOME_BED_RADIUS, 1).length === 0;
  lastBedLook.set(bot, { home: key, lacks });
  return lacks;
}

/** Longest a failing background restore waits before trying again. */
const MAX_RESTORE_COOLDOWN_MS = 30 * 60_000;

/**
 * Whether a settled task is news the director should hear about before its
 * interval is up. The manager's own background work (fallback ladder, night
 * return, re-arm) settling is not: a vetoed pick's fallback upgrade check
 * completing in 50 ms kicked a fresh model call every 6-7 s (2026-11-23).
 */
function settleIsNews(task: Task): boolean {
  return task.source !== "background";
}

/**
 * The home-chest repair waits for idle: an active task of any source, a
 * runnable owner or foreground task, or a pending interrupt defers it.
 */
export function homeChestRepairDeferred(scheduler: Pick<Scheduler, "active" | "queued" | "interruptPending">): boolean {
  return scheduler.active !== null
    || scheduler.queued.some((task) => (task.source === "user" || task.priority >= TaskPriority.FOREGROUND) && isRunnable(task))
    || scheduler.interruptPending;
}

/** Logs a completed owner task gathered for the owner (0 for any other task). */
export function ownerLogsDelivered(task: Task): number {
  if (task.type !== "collect_resource") return 0;
  const resource = String(task.parameters.resource ?? "");
  const quantity = Number(task.parameters.quantity ?? 0);
  return /_(log|wood|stem|hyphae)$/.test(resource) && Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0;
}

/** Only the restore manager may expire these shared-repository records. */
function isRestoreFailureKey(action: string): boolean {
  return ["wood", "food", "fuel", "torches", "upgrade", "build", "light", "develop", "bed"].includes(action)
    || /^(resource|develop|rearm):/.test(action);
}

/** The per-kind cooldown key of a loop-owned restore task, or null. */
function failureKey(task: Task): string | null {
  if (task.source !== "background" && task.source !== "director") return null;
  if (task.type === "stockpile_maintenance") {
    const kind = String(task.parameters.kind ?? "");
    return kind === "" ? null : kind;
  }
  if (task.type === "collect_resource") {
    const resource = String(task.parameters.resource ?? "");
    return resource === "" ? null : `resource:${resource}`;
  }
  if (task.type === "upgrade_equipment") return "upgrade";
  if (task.type === "build_base") return "build";
  if (task.type === "light_home") return "light";
  if (task.type === "tidy_home") return "tidy";
  if (task.type === "obtain_bed") return "bed";
  if (task.type === "build_nether_portal") return "portal";
  if (task.type === "develop_land") return task.parameters.plot === undefined ? "develop" : `develop:${String(task.parameters.plot)}`;
  if (task.type === "ensure_item") return `rearm:${String(task.parameters.item ?? "")}`;
  return null;
}

/** A bed item in the inventory. */
export function carriesBed(bot: Bot): boolean {
  return bot.inventory?.items?.().some((item) => /(?:^|_)bed$/.test(item.name)) === true;
}

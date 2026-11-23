import { randomUUID } from "node:crypto";
import type { EventBus } from "../events/bus.js";
import type { PlanDecision, PlanStep, RecoveryActionType, RecoveryDecision } from "../llm/schemas.js";
import type { DecisionInput } from "../llm/context.js";
import type { ToolContext } from "../tools/types.js";
import { REASON_CODES, isReasonCode, type ReasonCode } from "../trace/reasons.js";
import { activeTracer } from "../trace/span.js";
import { logger } from "../logger.js";
import type { Scheduler } from "./scheduler.js";
import { TaskPriority, type Task } from "./task.js";

/**
 * Planner mode (research sandbox P6, `llm.mode: planner`).
 *
 * In rails mode an owner instruction becomes one validated tool call, and a
 * failure is left to the deterministic rails (watchdog, requeue, the
 * skill's own retries). In planner mode the model does two more jobs, so
 * that model quality can actually change outcomes:
 *
 *  - decomposition: the instruction becomes an ordered list of steps from a
 *    closed vocabulary (`PlanStepSchema`); each step is enqueued exactly as
 *    the owner tool would enqueue it (FOREGROUND, source "user") and the
 *    next one starts when it completes;
 *  - recovery: when a step fails, the model sees the reason code, its
 *    detail and the plan so far, and picks one recovery from the options
 *    that code allows (`recoveryOptions`).
 *
 * The rails stay the fallback. A plan the model cannot produce falls back to
 * the single-tool decision (the caller runs it); a recovery the model cannot
 * produce, or one past the budget, stops the plan and leaves the failed
 * step's own result standing, which is exactly what rails mode does. The
 * model never emits code, commands or coordinates; gifts go only to the
 * player who gave the instruction.
 *
 * Plans live in memory: a restart drops the rest of a plan (the running
 * step is persisted like any owner task and still finishes).
 */

export interface PlannerDecider {
  decidePlan(input: DecisionInput, ctx: ToolContext): Promise<PlanDecision>;
  decideRecovery(input: DecisionInput, ctx: ToolContext, failure: string, allowed: readonly RecoveryActionType[]): Promise<RecoveryDecision>;
}

export interface PlannerOptions {
  bus: EventBus;
  scheduler: Pick<Scheduler, "enqueue" | "claim" | "cancel">;
  decider: PlannerDecider;
  /** Model-chosen recoveries allowed per plan. */
  maxRecoveries: number;
  /** Deferral for the next step; tests run it synchronously. */
  defer?: (run: () => void) => void;
  now?: () => number;
}

/** The per-session hooks: the tool context for decisions and the chat line out. */
export interface PlannerSession {
  context(): ToolContext;
  say(text: string): void;
}

/** Recoveries one failing step may use before the plan stops. */
export const MAX_STEP_RECOVERIES = 2;

export type PlanOutcome = "completed" | "gave_up" | "fallback" | "cancelled" | "superseded";

interface ActivePlan {
  id: string;
  from: string;
  instruction: string;
  steps: PlanStep[];
  index: number;
  recoveries: number;
  /** Recoveries spent on the current step. */
  stepRecoveries: number;
  /** One unchanged retry per step: a second identical attempt rarely differs. */
  stepRetried: boolean;
  taskId: string | null;
  startedAt: number;
  /** Settled step lines for the recovery prompt ("collect_resource birch_log x3: failed (target.not_found)"). */
  history: string[];
}

export class Planner {
  private readonly opts: PlannerOptions;
  private readonly defer: (run: () => void) => void;
  private readonly now: () => number;
  private session: PlannerSession | null = null;
  private plan: ActivePlan | null = null;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: PlannerOptions) {
    this.opts = options;
    this.defer = options.defer ?? ((run) => { setImmediate(run); });
    this.now = options.now ?? Date.now;
    const bus = options.bus;
    this.unsubscribers.push(
      bus.on("task.completed", ({ task }) => this.onSettled(task, "completed")),
      bus.on("task.failed", ({ task }) => this.onSettled(task, "failed")),
      bus.on("task.blocked", ({ task }) => this.onSettled(task, "blocked")),
      bus.on("task.cancelled", ({ task }) => this.onSettled(task, "cancelled")),
    );
  }

  /** Bind the live bot session (rebuilt on every reconnect). */
  attach(session: PlannerSession): void { this.session = session; }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
  }

  /** The running plan's steps and position, for status surfaces and tests. */
  get active(): { id: string; steps: readonly PlanStep[]; index: number; recoveries: number } | null {
    const plan = this.plan;
    return plan === null ? null : { id: plan.id, steps: plan.steps, index: plan.index, recoveries: plan.recoveries };
  }

  /**
   * Plan an owner instruction. True when the planner took it (a plan
   * started, or the model answered with a reply only); false when the model
   * could not plan it, so the caller falls back to the rails decision.
   */
  async handleInstruction(from: string, instruction: string): Promise<boolean> {
    const session = this.session;
    if (session === null) return false;
    let decision: PlanDecision;
    try {
      decision = await this.opts.decider.decidePlan({ from, instruction }, session.context());
    } catch (err) {
      logger.warn({ err: String(err), instruction }, "plan decision failed; falling back to the rails decision");
      return false;
    }
    if (this.plan !== null) this.finish("superseded", "replaced by a new instruction", true);
    if (decision.steps.length === 0) {
      session.say(decision.reply ?? "I don't have a way to do that.");
      return true;
    }
    const plan: ActivePlan = {
      id: randomUUID(),
      from,
      instruction,
      steps: [...decision.steps],
      index: 0,
      recoveries: 0,
      stepRecoveries: 0,
      stepRetried: false,
      taskId: null,
      startedAt: this.now(),
      history: [],
    };
    this.plan = plan;
    logger.info({ planId: plan.id, steps: plan.steps.map(stepLabel) }, "plan started");
    // Marks a plan in flight for observers (evals wait for its `plan:<outcome>`).
    try { activeTracer()?.start("step", "plan:started", null, { planId: plan.id, steps: plan.steps.length }).end("ok"); } catch { /* observation only */ }
    session.say(decision.reply ?? `Plan: ${plan.steps.map(stepLabel).join(", then ")}.`);
    this.dispatch(plan);
    return true;
  }

  private dispatch(plan: ActivePlan): void {
    if (this.plan !== plan) return;
    const step = plan.steps[plan.index];
    if (step === undefined) { this.finish("completed", "every step done"); return; }
    const task = this.opts.scheduler.enqueue({
      type: step.type,
      priority: TaskPriority.FOREGROUND,
      source: "user",
      objective: `[plan] ${stepLabel(step)}`,
      parameters: { ...stepParameters(step, plan.from), planId: plan.id, planStep: plan.index },
    });
    plan.taskId = task.id;
    logger.info({ planId: plan.id, step: plan.index, taskId: task.id, label: stepLabel(step) }, "plan step dispatched");
    this.opts.scheduler.claim();
  }

  private onSettled(task: Task, outcome: "completed" | "failed" | "blocked" | "cancelled"): void {
    const plan = this.plan;
    if (plan === null || task.id !== plan.taskId) return;
    const step = plan.steps[plan.index]!;
    plan.taskId = null;
    plan.history.push(`${stepLabel(step)}: ${outcome}${outcome === "completed" ? "" : ` (${task.reasonCode ?? "unclassified"})`}`);
    if (outcome === "cancelled") { this.finish("cancelled", "the step was cancelled"); return; }
    if (outcome === "completed") {
      plan.index += 1;
      plan.stepRecoveries = 0;
      plan.stepRetried = false;
      // Settling runs inside the scheduler's own transition: enqueue after it.
      this.defer(() => this.dispatch(plan));
      return;
    }
    // A blocked owner task stays queued as live work; the plan owns what
    // happens next, so it must not also come back on its own.
    if (outcome === "blocked") this.opts.scheduler.cancel(task.id);
    this.defer(() => { void this.recover(plan, task); });
  }

  private async recover(plan: ActivePlan, task: Task): Promise<void> {
    if (this.plan !== plan) return;
    const session = this.session;
    const step = plan.steps[plan.index]!;
    if (session === null) { this.finish("fallback", "no session for a recovery decision"); return; }
    if (plan.recoveries >= this.opts.maxRecoveries || plan.stepRecoveries >= MAX_STEP_RECOVERIES) {
      this.fallback(plan, task, "recovery budget spent");
      return;
    }
    const code: ReasonCode = isReasonCode(task.reasonCode) ? task.reasonCode : "unclassified";
    const allowed = recoveryOptions(code, plan.stepRetried);
    let decision: RecoveryDecision;
    try {
      decision = await this.opts.decider.decideRecovery({ from: plan.from, instruction: plan.instruction }, session.context(), failureText(plan, step, task, code), allowed);
    } catch (err) {
      logger.warn({ err: String(err), planId: plan.id }, "recovery decision failed; leaving the failure to the rails");
      if (this.plan === plan) this.fallback(plan, task, "model gave no valid recovery");
      return;
    }
    // A new instruction may have replaced the plan while the model thought.
    if (this.plan !== plan) return;
    plan.recoveries += 1;
    plan.stepRecoveries += 1;
    const action = decision.action;
    logger.info({ planId: plan.id, step: plan.index, code, recovery: action.type }, "plan recovery chosen");
    switch (action.type) {
      case "retry":
        plan.stepRetried = true;
        break;
      case "prepend":
        plan.steps.splice(plan.index, 0, ...action.steps);
        break;
      case "replace":
        plan.steps.splice(plan.index, 1, ...action.steps);
        plan.stepRecoveries = 0;
        plan.stepRetried = false;
        break;
      case "skip":
        plan.index += 1;
        plan.stepRecoveries = 0;
        plan.stepRetried = false;
        break;
      case "give_up":
        session.say(action.message ?? `I can't finish that: ${task.lastError ?? "the step failed"}.`);
        this.finish("gave_up", action.message ?? "the model gave up");
        return;
    }
    this.dispatch(plan);
  }

  /** The rails outcome: the failed step's result stands and the plan stops. */
  private fallback(plan: ActivePlan, task: Task, why: string): void {
    const step = plan.steps[plan.index];
    this.session?.say(`I couldn't ${step === undefined ? "finish that" : stepLabel(step)}: ${task.lastError ?? "the step failed"}.`);
    this.finish("fallback", why);
  }

  private finish(outcome: PlanOutcome, note: string, cancelRunning = false): void {
    const plan = this.plan;
    if (plan === null) return;
    this.plan = null;
    if (cancelRunning && plan.taskId !== null) this.opts.scheduler.cancel(plan.taskId);
    const attrs = { planId: plan.id, steps: plan.steps.length, done: Math.min(plan.index, plan.steps.length), recoveries: plan.recoveries, note, ms: this.now() - plan.startedAt };
    logger.info({ ...attrs, outcome }, "plan finished");
    // One `step` span per plan so evals and the scorecard can count plan
    // outcomes and recoveries without parsing logs. Observation only.
    try {
      activeTracer()?.start("step", `plan:${outcome}`, null, attrs).end(outcome === "completed" ? "ok" : outcome === "gave_up" || outcome === "fallback" ? "failed" : "cancelled");
    } catch { /* observation only */ }
  }
}

/**
 * The recoveries a failure's reason code allows. Policy refusals can only be
 * skipped or given up (the model must not route around a safety rule);
 * hazards and health may not be retried unchanged; every other failure may
 * retry once unchanged, run prerequisite steps first, swap the step for
 * others, skip it, or give up.
 */
export function recoveryOptions(code: ReasonCode, alreadyRetried: boolean): RecoveryActionType[] {
  const info = REASON_CODES[code];
  if (info.category === "policy" || code === "target.protected") return ["skip", "give_up"];
  const options: RecoveryActionType[] = [];
  const retryable = info.retryable && info.category !== "hazard" && info.category !== "health";
  if (retryable && !alreadyRetried) options.push("retry");
  options.push("prepend", "replace", "skip", "give_up");
  return options;
}

/** The task parameters a step enqueues with: exactly what the owner tool would pass. */
export function stepParameters(step: PlanStep, from: string): Record<string, unknown> {
  const { type: _type, ...args } = step;
  return step.type === "give_item" ? { ...args, player: from } : { ...args };
}

/** Short human label ("collect 3 birch_log", "go home"). */
export function stepLabel(step: PlanStep): string {
  switch (step.type) {
    case "collect_resource": return `collect ${step.quantity} ${step.resource}`;
    case "ensure_item": return `get ${step.quantity} ${step.item}`;
    case "craft_item": return `craft ${step.quantity} ${step.item}`;
    case "smelt_item": return `smelt ${step.quantity} ${step.item}`;
    case "gather_food": return `gather ${step.quantity} food`;
    case "give_item": return `give ${step.quantity} ${step.item}`;
    case "store_items": return step.filter === undefined ? "store items" : `store ${step.filter}`;
    case "upgrade_equipment": return "upgrade equipment";
    case "organize_storage": return "organize storage";
    case "build_base": return "build the base";
    case "go_home": return "go home";
  }
}

/** The failure as the recovery prompt shows it: no raw world dump, just the explanation. */
function failureText(plan: ActivePlan, step: PlanStep, task: Task, code: ReasonCode): string {
  let detail = "";
  if (task.reasonDetail !== undefined) {
    try { detail = JSON.stringify(task.reasonDetail).slice(0, 600); } catch { detail = ""; }
  }
  const remaining = plan.steps.slice(plan.index + 1).map(stepLabel);
  return [
    `Owner instruction: "${plan.instruction}"`,
    `Plan so far: ${plan.history.join("; ") || "(none)"}`,
    `Failed step: ${stepLabel(step)} (${JSON.stringify(step)})`,
    `Failure code: ${code}: ${REASON_CODES[code].description}`,
    `Message: ${task.lastError ?? "(none)"}`,
    ...(detail === "" ? [] : [`Detail: ${detail}`]),
    `Remaining steps after this one: ${remaining.length === 0 ? "(none)" : remaining.join(", ")}`,
  ].join("\n");
}

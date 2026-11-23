import type { LlamaClient, LlmMessage } from "./client.js";
import { buildStateSnapshot, type DecisionInput, type StateSnapshot } from "./context.js";
import { buildDirectorMessages, buildGoalDecisionMessages, buildMessages, buildPlanMessages, buildRecoveryMessages, fewShotsFromSkills } from "./prompt.js";
import { AgentDecisionSchema, NextGoalActionSchema, NextTaskSchema, PlanDecisionSchema, RecoveryDecisionSchema, type AgentDecision, type NextGoalActionDecision, type NextTaskDecision, type PlanDecision, type RecoveryDecision } from "./schemas.js";
import type { DebugLog } from "./debug-log.js";
import { currentSpan, withSpan } from "../trace/span.js";
import type { SkillsRepository } from "../memory/skills.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolContext } from "../tools/types.js";

export interface DecisionMakerOptions { client: LlamaClient; registry: ToolRegistry; debugLog: DebugLog; maxRetries: number; skills?: SkillsRepository; }
export type LlmRuntimeState = "READY" | "PAUSED" | "DEGRADED";
const FEW_SHOT_FETCH = 8;
export interface LlmActivity { thinking: boolean; callType: "owner_instruction" | "background_director" | "goal_decision" | "plan" | "recovery" | null; startedAt: string | null; }
export interface LlmCallRecord { at: number; latencyMs: number; tool: string; rationale: string | null; success: boolean; error: string | null; }
/**
 * A successful decision; failed calls never replace it, so the latest reasoning survives an outage.
 * `spectator` is the model's optional viewer-facing line (director and goal calls only); it is
 * kept off `lastCall`, which owner status surfaces copy whole.
 */
export interface LlmDecisionRecord { at: number; latencyMs: number; tool: string; rationale: string | null; spectator?: string | null; callType: NonNullable<LlmActivity["callType"]>; }
/** Decision times kept for the hourly count; the director decides about once a minute. */
const DECISION_WINDOW_MS = 3_600_000, MAX_DECISION_TIMES = 1_000;

type ParsedResult<T> = { decision: T; raw: string; startedAt: number };

export class DecisionMaker {
  private readonly client: LlamaClient;
  private readonly registry: ToolRegistry;
  private readonly debugLog: DebugLog;
  private readonly maxRetries: number;
  private readonly skills?: SkillsRepository;
  private lastCallRecord: LlmCallRecord | null = null;
  private lastDecisionRecord: LlmDecisionRecord | null = null;
  private readonly decisionTimes: number[] = [];
  private readonly activeCalls = new Map<number, { callType: NonNullable<LlmActivity["callType"]>; startedAt: number }>();
  private nextActivityId = 0;
  private runtime: LlmRuntimeState = "READY";
  private retryAt = 0;
  constructor(options: DecisionMakerOptions) { this.client = options.client; this.registry = options.registry; this.debugLog = options.debugLog; this.maxRetries = options.maxRetries; this.skills = options.skills; }
  get lastCall(): LlmCallRecord | null { return this.lastCallRecord; }
  get lastDecision(): LlmDecisionRecord | null { return this.lastDecisionRecord; }
  /** Successful decisions completed at or after `sinceMs` (at most the last hour is kept). */
  decisionsSince(sinceMs: number): number { return this.decisionTimes.filter((at) => at >= sinceMs).length; }
  get activity(): LlmActivity {
    const active = [...this.activeCalls.entries()].at(-1)?.[1];
    return active === undefined
      ? { thinking: false, callType: null, startedAt: null }
      : { thinking: true, callType: active.callType, startedAt: new Date(active.startedAt).toISOString() };
  }
  get runtimeState(): LlmRuntimeState { return this.runtime; }
  get backgroundRetryAt(): number { return this.retryAt; }
  resume(): void { this.runtime = "READY"; this.retryAt = 0; }

  async decide(input: DecisionInput, ctx: ToolContext): Promise<AgentDecision> {
    return this.withActivity("owner_instruction", async (startedAt) => {
      const snapshot = buildStateSnapshot(ctx, input); this.logRequest(snapshot);
      const shots = this.skills ? fewShotsFromSkills(this.skills.recent({ limit: FEW_SHOT_FETCH })) : [];
      const result = await this.completeWithRepair(AgentDecisionSchema, buildMessages(snapshot, this.registry.describe(), shots), "agent_decision");
      const decision = result.decision as AgentDecision;
      this.resume();
      this.logResult(decision, result.raw, Date.now() - startedAt);
      this.recordDecision("owner_instruction", { at: startedAt, latencyMs: Date.now() - startedAt, tool: decision.decision.type === "tool" ? decision.decision.tool : "respond", rationale: concise(decision.rationale) });
      return decision;
    });
  }

  async decideNextTask(input: DecisionInput, ctx: ToolContext, situation: string): Promise<NextTaskDecision> {
    return this.withActivity("background_director", async (startedAt) => {
      const snapshot = buildStateSnapshot(ctx, input); this.logRequest(snapshot, { event: "director_decision", situation });
      const result = await this.completeWithRepair(NextTaskSchema, buildDirectorMessages(snapshot, situation), "director_decision");
      const decision = result.decision as NextTaskDecision;
      this.resume();
      this.logResult(decision, result.raw, Date.now() - startedAt);
      this.recordDecision("background_director", { at: startedAt, latencyMs: Date.now() - startedAt, tool: decision.task.type, rationale: concise(decision.rationale), spectator: decision.spectator ?? null });
      return decision;
    });
  }

  async decideGoalAction(input: DecisionInput, ctx: ToolContext, context: string): Promise<NextGoalActionDecision> {
    return this.withActivity("goal_decision", async (startedAt) => {
      const snapshot = buildStateSnapshot(ctx, input); this.logRequest(snapshot, { event: "goal_decision", goal_context: context });
      const result = await this.completeWithRepair(NextGoalActionSchema, buildGoalDecisionMessages(snapshot, context), "goal_decision");
      const decision = result.decision as NextGoalActionDecision;
      this.resume();
      this.logResult(decision, result.raw, Date.now() - startedAt);
      this.recordDecision("goal_decision", { at: startedAt, latencyMs: Date.now() - startedAt, tool: decision.action.type === "complete" ? "complete_goal" : decision.action.type === "abandon" ? "abandon_goal" : decision.action.type, rationale: concise(decision.rationale), spectator: decision.spectator ?? null });
      return decision;
    });
  }

  /**
   * Planner mode (research sandbox P6): break an owner instruction into
   * ordered steps. Invalid output throws like every decision; the planner
   * then falls back to the rails' single-tool `decide`.
   */
  async decidePlan(input: DecisionInput, ctx: ToolContext): Promise<PlanDecision> {
    return this.withActivity("plan", async (startedAt) => {
      const snapshot = buildStateSnapshot(ctx, input); this.logRequest(snapshot, { event: "plan_decision" });
      const result = await this.completeWithRepair(PlanDecisionSchema, buildPlanMessages(snapshot), "plan_decision", normalizePlan);
      const decision = result.decision as PlanDecision;
      this.resume();
      this.logResult(decision, result.raw, Date.now() - startedAt);
      this.recordDecision("plan", { at: startedAt, latencyMs: Date.now() - startedAt, tool: decision.steps.map((step) => step.type).join(">") || "respond", rationale: concise(decision.rationale) });
      return decision;
    });
  }

  /**
   * Planner mode: choose a recovery for a failed plan step. `allowed` is the
   * option set the failure's reason code permits; an answer outside it is
   * invalid output (repaired like a schema error, then thrown).
   */
  async decideRecovery(input: DecisionInput, ctx: ToolContext, failure: string, allowed: readonly RecoveryDecision["action"]["type"][]): Promise<RecoveryDecision> {
    return this.withActivity("recovery", async (startedAt) => {
      const snapshot = buildStateSnapshot(ctx, input); this.logRequest(snapshot, { event: "recovery_decision", failure, allowed });
      const schema = {
        parse: (value: unknown): RecoveryDecision => {
          const decision = RecoveryDecisionSchema.parse(value);
          if (!allowed.includes(decision.action.type)) throw new Error(`recovery "${decision.action.type}" is not allowed here; choose one of: ${allowed.join(", ")}`);
          return decision;
        },
      };
      const result = await this.completeWithRepair(schema, buildRecoveryMessages(snapshot, failure, allowed), "recovery_decision", normalizeRecovery);
      const decision = result.decision;
      this.resume();
      this.logResult(decision, result.raw, Date.now() - startedAt);
      this.recordDecision("recovery", { at: startedAt, latencyMs: Date.now() - startedAt, tool: decision.action.type, rationale: concise(decision.rationale) });
      return decision;
    });
  }

  private withActivity<T>(callType: NonNullable<LlmActivity["callType"]>, action: (startedAt: number) => Promise<T>): Promise<T> {
    // One `llm` span per decision; the HTTP completions (and any repair
    // retries) nest under it. The chosen tool is read from the record the
    // decision just wrote.
    return withSpan("llm", `decide:${callType}`, () => this.withActivityUntraced(callType, action), {
      attrs: { callType },
      settle: () => ({ status: "ok", attrs: { tool: this.lastDecisionRecord?.tool ?? null, latencyMs: this.lastDecisionRecord?.latencyMs ?? null } }),
      failReason: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        const code = message.startsWith("model returned invalid output") ? "llm.invalid_decision"
          : /timed? ?out|deadline|TimeoutError/i.test(message) ? "llm.timeout" : "llm.unavailable";
        return { code, detail: { error: message.slice(0, 300) } };
      },
    });
  }

  private async withActivityUntraced<T>(callType: NonNullable<LlmActivity["callType"]>, action: (startedAt: number) => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const id = this.nextActivityId++;
    this.activeCalls.set(id, { callType, startedAt });
    try { return await action(startedAt); }
    catch (error) {
      this.retryAt = Date.now() + 60_000;
      this.recordLastCall({ at: startedAt, latencyMs: Date.now() - startedAt, tool: "unknown", rationale: null, success: false, error: conciseError(error) });
      throw error;
    } finally { this.activeCalls.delete(id); }
  }

  private async completeWithRepair<T extends object>(schema: { parse(input: unknown): T }, initial: LlmMessage[], eventPrefix: string, normalize: (parsed: unknown) => unknown = normalizeDecision): Promise<ParsedResult<T>> {
    let messages = initial;
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const startedAt = Date.now();
      let raw: string;
      try {
        raw = await this.client.complete(messages);
      } catch (error) {
        this.runtime = "DEGRADED";
        throw error;
      }
      let parsed: unknown;
      try { parsed = extractJson(raw); }
      catch (err) {
        lastError = err;
        currentSpan()?.setAttrs({ invalidAttempts: attempt + 1 });
        this.debugLog.write({ event: `${eventPrefix}_parse_error`, attempt: attempt + 1, raw_response: raw, error: String(err) });
        if (attempt < this.maxRetries) messages = repairMessages(messages, raw, String(err), "valid JSON");
        continue;
      }
      try {
        const decision = schema.parse(normalize(parsed));
        if (attempt > 0) this.debugLog.write({ event: `${eventPrefix}_corrected_retry_success`, attempt: attempt + 1 });
        return { decision, raw, startedAt };
      } catch (err) {
        lastError = err;
        currentSpan()?.setAttrs({ invalidAttempts: attempt + 1 });
        this.debugLog.write({ event: `${eventPrefix}_schema_validation_failure`, attempt: attempt + 1, raw_response: raw, error: String(err) });
        if (attempt < this.maxRetries) messages = repairMessages(messages, raw, String(err), "the expected JSON schema");
      }
    }
    this.runtime = "PAUSED";
    throw new Error(`model returned invalid output after ${this.maxRetries + 1} attempts: ${String(lastError)}`);
  }

  // Execution outcomes belong to the scheduler watchdog. Identical valid
  // proposals can succeed repeatedly, or be vetoed without ever running.

  private logRequest(snapshot: StateSnapshot, extra: Record<string, unknown> = {}): void { this.debugLog.write({ event: "agent_decision", ...extra, from: snapshot.from, instruction: snapshot.instruction, state_snapshot: snapshot, tools: this.registry.names() }); }
  private logResult(decision: unknown, raw: string, durationMs: number): void { this.debugLog.write({ event: "agent_decision_result", llm_response: raw, decision, duration_ms: durationMs }); }
  private recordLastCall(record: LlmCallRecord): void { this.lastCallRecord = record; }
  private recordDecision(callType: LlmDecisionRecord["callType"], call: Omit<LlmDecisionRecord, "callType">): void {
    const { spectator: _spectator, ...last } = call;
    this.recordLastCall({ ...last, success: true, error: null });
    this.lastDecisionRecord = { ...call, callType };
    const now = Date.now();
    this.decisionTimes.push(now);
    while (this.decisionTimes.length > MAX_DECISION_TIMES || (this.decisionTimes[0] ?? now) < now - DECISION_WINDOW_MS) this.decisionTimes.shift();
  }
}

function concise(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= 240 ? normalized : `${normalized.slice(0, 237)}...`;
}

function conciseError(error: unknown): string {
  const message = concise(error instanceof Error ? error.message : String(error)) ?? "unknown error";
  return message.replace(/\b(api[_ -]?key|token|password|secret)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}

function repairMessages(messages: readonly LlmMessage[], raw: string, error: string, shape: string): LlmMessage[] {
  return [...messages, { role: "assistant", content: raw }, { role: "user", content: `Your previous response was invalid: ${error}. Return only ${shape}. Do not include markdown, prose, or any other structure.` }];
}

/**
 * Accept the common near-misses of a small local model before validation:
 * `"action": "upgrade_equipment"` for `"action": {"type": "upgrade_equipment"}`
 * (Qwen3.5-9B on its first goal decisions, 2026-10-05) and `reason` for
 * `rationale`. Arguments given beside a bare action name move into it.
 * The spectator line is read under its camelCase/snake_case spellings too,
 * and lifted out of the action when the model nests it there.
 */
export function normalizeDecision(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return parsed;
  const out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  liftSpectator(out, out);
  for (const key of ["action", "task"]) {
    const value = out[key];
    if (typeof value !== "string") continue;
    const inner: Record<string, unknown> = { type: value };
    for (const [name, arg] of Object.entries(out)) {
      if (name === key || name === "rationale" || name === "reason" || name === "spectator") continue;
      inner[name] = arg;
      delete out[name];
    }
    out[key] = inner;
  }
  // Arguments nested under "parameters" (or params/args/arguments) belong
  // on the action itself: Qwen3.5-9B answered {"task": "collect_resource",
  // "parameters": {...}} for every director call 2026-10-05 22:16-22:56.
  for (const key of ["action", "task"]) {
    const value = out[key];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const inner: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const wrapper of ["parameters", "params", "args", "arguments"]) {
      const nested = inner[wrapper];
      if (typeof nested !== "object" || nested === null || Array.isArray(nested)) continue;
      delete inner[wrapper];
      for (const [name, arg] of Object.entries(nested as Record<string, unknown>)) if (inner[name] === undefined) inner[name] = arg;
    }
    liftSpectator(inner, out);
    out[key] = inner;
  }
  if (out.rationale === undefined && typeof out.reason === "string") out.rationale = out.reason;
  delete out.reason;
  if (typeof out.rationale === "string" && out.rationale.length > 300) out.rationale = out.rationale.slice(0, 300);
  return out;
}

/**
 * Planner near-misses: a step named by `tool`/`action`/`name` instead of
 * `type`, its arguments nested under parameters/args/arguments, or the step
 * list under `plan`.
 */
export function normalizePlan(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return parsed;
  const out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  if (out.steps === undefined && Array.isArray(out.plan)) { out.steps = out.plan; delete out.plan; }
  if (Array.isArray(out.steps)) out.steps = out.steps.map(normalizeStep);
  if (out.rationale === undefined && typeof out.reason === "string") out.rationale = out.reason;
  delete out.reason;
  if (typeof out.rationale === "string" && out.rationale.length > 300) out.rationale = out.rationale.slice(0, 300);
  return out;
}

/** Recovery near-misses: the decision near-misses, plus loosely shaped steps. */
export function normalizeRecovery(parsed: unknown): unknown {
  const out = normalizeDecision(parsed);
  if (typeof out !== "object" || out === null) return out;
  const action = (out as Record<string, unknown>).action;
  if (typeof action === "object" && action !== null && Array.isArray((action as Record<string, unknown>).steps)) {
    (action as Record<string, unknown>).steps = ((action as Record<string, unknown>).steps as unknown[]).map(normalizeStep);
  }
  return out;
}

function normalizeStep(step: unknown): unknown {
  if (typeof step !== "object" || step === null || Array.isArray(step)) return step;
  const out: Record<string, unknown> = { ...(step as Record<string, unknown>) };
  if (out.type === undefined) {
    for (const key of ["tool", "action", "name"]) {
      if (typeof out[key] === "string") { out.type = out[key]; delete out[key]; break; }
    }
  }
  for (const wrapper of ["parameters", "params", "args", "arguments"]) {
    const nested = out[wrapper];
    if (typeof nested !== "object" || nested === null || Array.isArray(nested)) continue;
    delete out[wrapper];
    for (const [name, arg] of Object.entries(nested as Record<string, unknown>)) if (out[name] === undefined) out[name] = arg;
  }
  return out;
}

const SPECTATOR_KEYS = ["spectator", "spectatorLine", "spectator_line"] as const;

/** Move any spelling of the spectator line from `from` to `to.spectator`; the first one found wins. */
function liftSpectator(from: Record<string, unknown>, to: Record<string, unknown>): void {
  for (const name of SPECTATOR_KEYS) {
    if (!(name in from)) continue;
    const value = from[name];
    delete from[name];
    if (to.spectator === undefined && value !== undefined) to.spectator = value;
  }
}

export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{"); const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) throw new Error("no JSON object found in model output");
  return JSON.parse(candidate.slice(start, end + 1));
}

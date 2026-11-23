import type { CoreScenario } from "./spec.js";

/**
 * The one seam between the generic runner and a world. A domain parses its
 * part of a scenario, opens a suite session (a server, a sandbox, ...) and
 * runs single attempts against it. Minecraft is the only implementation
 * (eval/minecraft/domain.ts); this interface stays this small on purpose.
 */

export interface PredicateResult {
  /** Short label, e.g. `player_within(0,0,-30 r2)`. */
  name: string;
  ok: boolean;
  /** What was observed, for the report. */
  observed?: string;
}

export type AttemptOutcome = "pass" | "fail" | "budget_exhausted" | "error";

export interface AttemptResult {
  outcome: AttemptOutcome;
  durationMs: number;
  deaths: number;
  success: PredicateResult[];
  invariants: PredicateResult[];
  /** Reason codes seen in the attempt's trace, most frequent first (top 5). */
  reasons: Array<{ code: string; count: number }>;
  /** The goal task's final reason code and status as the agent recorded them (secondary, never decides pass/fail). */
  finalReason: string | null;
  agentStatus: string | null;
  agentMessage: string | null;
  /** Which budget ran out, if one did. */
  budget?: "wall" | "deaths";
  /** Model use during the attempt, from the agent's own trace (absent when unreadable). */
  llm?: LlmUsage;
  error?: string;
  /** Where the attempt's own files (agent log, DB) were kept. */
  artifacts?: string;
}

/**
 * What one attempt asked of its model. Domain-neutral: any agent that
 * traces its decisions the P1 way (`llm` spans named `decide:<type>`) can
 * fill it in.
 */
export interface LlmUsage {
  /** Decision calls (plan, recovery, owner, director, goal). */
  decisions: number;
  /** Decisions whose first answer was invalid but a repair retry fixed. */
  repaired: number;
  /** Decisions still invalid after every repair retry. */
  invalid: number;
  /** Decisions that failed for any other reason (unreachable model, timeout). */
  failed: number;
  /** Wall time of each settled decision, in milliseconds. */
  latenciesMs: number[];
  promptTokens: number;
  completionTokens: number;
  /** Plan outcomes (`completed`, `fallback`, ...) and model-chosen recoveries, planner mode only. */
  plans: Record<string, number>;
  recoveries: number;
}

export interface SuiteSession {
  runAttempt(scenario: CoreScenario, attempt: number): Promise<AttemptResult>;
  close(): Promise<void>;
}

export interface Domain {
  readonly name: string;
  /** Throws with a readable message when the domain part of a scenario is invalid. */
  validate(scenario: CoreScenario): void;
  openSuite(options: { suiteId: string; keepArtifacts: boolean; log: (line: string) => void }): Promise<SuiteSession>;
}

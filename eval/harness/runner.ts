import type { AttemptResult, Domain } from "./domain.js";
import { HARNESS_VERSION, summarizeScenario, type ScenarioReport, type SuiteReport } from "./report.js";
import { isSelfCheck, type CoreScenario } from "./spec.js";

/**
 * Generic suite runner: self-checks first, then every scenario `repeat`
 * times, against one domain session. A self-check that misbehaves marks
 * the whole suite invalid (the remaining numbers are still recorded, but
 * the diff refuses to compare them).
 */

export interface RunOptions {
  domain: Domain;
  scenarios: CoreScenario[];
  /** Overrides every scenario's own `repeat`. */
  repeat?: number;
  suiteId: string;
  keepArtifacts: boolean;
  git: { sha: string; dirty: boolean };
  /** The harness's own sha, when the agent under test is another checkout. */
  harnessGitSha?: string;
  llm: string;
  log: (line: string) => void;
  now?: () => number;
}

export async function runSuite(options: RunOptions): Promise<SuiteReport> {
  const now = options.now ?? Date.now;
  const started = now();
  for (const scenario of options.scenarios) options.domain.validate(scenario);
  const session = await options.domain.openSuite({ suiteId: options.suiteId, keepArtifacts: options.keepArtifacts, log: options.log });
  const reports: ScenarioReport[] = [];
  const invalidReasons: string[] = [];
  try {
    for (const scenario of options.scenarios) {
      const repeat = options.repeat ?? scenario.repeat;
      const attempts: AttemptResult[] = [];
      for (let attempt = 1; attempt <= repeat; attempt++) {
        options.log(`[${scenario.id}] attempt ${attempt}/${repeat}`);
        let result: AttemptResult;
        try {
          result = await session.runAttempt(scenario, attempt);
        } catch (error) {
          result = { outcome: "error", durationMs: 0, deaths: 0, success: [], invariants: [], reasons: [], finalReason: null, agentStatus: null, agentMessage: null, error: String(error) };
        }
        attempts.push(result);
        options.log(`[${scenario.id}] attempt ${attempt}: ${result.outcome} in ${(result.durationMs / 1000).toFixed(1)}s${result.finalReason === null ? "" : ` (${result.finalReason})`}${result.error === undefined ? "" : ` error: ${result.error}`}`);
      }
      const report = summarizeScenario(scenario, isSelfCheck(scenario), attempts);
      reports.push(report);
      const problem = selfCheckProblem(scenario, attempts);
      if (problem !== null) {
        invalidReasons.push(problem);
        options.log(`SELF-CHECK FAILED: ${problem}`);
      }
    }
  } finally {
    await session.close();
  }
  const finished = now();
  return {
    harnessVersion: HARNESS_VERSION,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    wallSeconds: Math.round((finished - started) / 1000),
    gitSha: options.git.sha,
    gitDirty: options.git.dirty,
    ...(options.harnessGitSha === undefined ? {} : { harnessGitSha: options.harnessGitSha }),
    llm: options.llm,
    valid: invalidReasons.length === 0,
    invalidReasons,
    scenarios: reports,
  };
}

/** Why a self-check did not behave as declared, or null when it did (or is not one). */
export function selfCheckProblem(scenario: CoreScenario, attempts: readonly AttemptResult[]): string | null {
  if (scenario.expect === undefined) return null;
  if (attempts.length === 0) return `${scenario.id}: never ran`;
  if (scenario.expect === "pass") {
    const bad = attempts.filter((attempt) => attempt.outcome !== "pass");
    return bad.length === 0 ? null : `${scenario.id}: expected every attempt to pass, ${bad.length} did not (${bad.map((attempt) => attempt.error ?? attempt.outcome).join(", ")})`;
  }
  for (const attempt of attempts) {
    if (attempt.outcome !== "fail") return `${scenario.id}: expected a clean failure, got ${attempt.outcome}${attempt.error === undefined ? "" : ` (${attempt.error})`}`;
    const prefix = scenario.expect_reason;
    if (prefix !== undefined && !(attempt.finalReason ?? "").startsWith(prefix)) return `${scenario.id}: expected a ${prefix}* reason, got ${attempt.finalReason ?? "none"}`;
  }
  return null;
}

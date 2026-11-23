import type { SuiteReport } from "./report.js";
import { mergeLlmUsage, percentile } from "./llm-usage.js";

/**
 * Model matrix (research sandbox P6): one suite report per configuration —
 * a model in a mode, or a reference (no model, scripted oracle) — reduced
 * to one row each so models can be compared on the same scenarios.
 * Domain-neutral; eval/matrix.ts owns model servers and the domain.
 */

export interface MatrixConfig {
  /** Row label, e.g. `Qwen3.5-9B · planner` or `oracle · planner`. */
  label: string;
  /** `model` rows used a real model; `reference` rows bound the scale. */
  kind: "model" | "reference";
  model: string | null;
  mode: "rails" | "planner";
}

export interface MatrixRow {
  config: MatrixConfig;
  scenarios: Array<{ id: string; passes: number; attempts: number }>;
  passes: number;
  attempts: number;
  decisions: number;
  /** Share of decisions still invalid after repairs. */
  invalidRate: number | null;
  /** Share of decisions whose first answer needed a repair. */
  repairedRate: number | null;
  failedRate: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  promptTokensPerAttempt: number | null;
  completionTokensPerAttempt: number | null;
  plans: Record<string, number>;
  recoveries: number;
  wallSeconds: number;
  suiteValid: boolean;
}

export interface MatrixReport {
  startedAt: string;
  finishedAt: string;
  gitSha: string;
  gitDirty: boolean;
  repeat: number | null;
  rows: MatrixRow[];
}

export function matrixRow(config: MatrixConfig, report: SuiteReport): MatrixRow {
  const scenarios = report.scenarios.filter((scenario) => !scenario.selfCheck);
  const attempts = scenarios.flatMap((scenario) => scenario.attemptsDetail);
  const usage = mergeLlmUsage(attempts.map((attempt) => attempt.llm));
  const rate = (n: number): number | null => (usage.decisions === 0 ? null : n / usage.decisions);
  const perAttempt = (n: number): number | null => (config.kind === "model" && attempts.length > 0 ? Math.round(n / attempts.length) : null);
  return {
    config,
    scenarios: scenarios.map((scenario) => ({ id: scenario.id, passes: scenario.passes, attempts: scenario.attempts })),
    passes: scenarios.reduce((sum, scenario) => sum + scenario.passes, 0),
    attempts: scenarios.reduce((sum, scenario) => sum + scenario.attempts, 0),
    decisions: usage.decisions,
    invalidRate: rate(usage.invalid),
    repairedRate: rate(usage.repaired),
    failedRate: rate(usage.failed),
    p50Ms: percentile(usage.latenciesMs, 50),
    p90Ms: percentile(usage.latenciesMs, 90),
    promptTokensPerAttempt: perAttempt(usage.promptTokens),
    completionTokensPerAttempt: perAttempt(usage.completionTokens),
    plans: usage.plans,
    recoveries: usage.recoveries,
    wallSeconds: report.wallSeconds,
    suiteValid: report.valid,
  };
}

/** Markdown: one row per configuration, one pass column per scenario, then the model columns. */
export function formatMatrix(report: MatrixReport): string {
  const ids = [...new Set(report.rows.flatMap((row) => row.scenarios.map((scenario) => scenario.id)))];
  const header = ["configuration", ...ids, "total", "decisions", "invalid", "repaired", "p50 s", "p90 s", "tokens/attempt (in+out)", "recoveries"];
  const lines = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
  for (const row of report.rows) {
    const cells = ids.map((id) => {
      const scenario = row.scenarios.find((entry) => entry.id === id);
      return scenario === undefined ? "–" : `${scenario.passes}/${scenario.attempts}`;
    });
    const tokens = row.promptTokensPerAttempt === null ? "–" : `${row.promptTokensPerAttempt}+${row.completionTokensPerAttempt ?? 0}`;
    lines.push(`| ${[
      row.config.label,
      ...cells,
      `**${row.passes}/${row.attempts}**`,
      String(row.decisions),
      pct(row.invalidRate),
      pct(row.repairedRate),
      seconds(row.p50Ms),
      seconds(row.p90Ms),
      tokens,
      String(row.recoveries),
    ].join(" | ")} |`);
  }
  return lines.join("\n");
}

/**
 * The research sandbox claim rule: "model-independent" may be written only
 * when the harness and agent ran unchanged across at least three real
 * models (beyond the references), every suite was valid, and nothing was
 * left uncounted.
 */
export function claimRuleMet(report: MatrixReport): { met: boolean; why: string } {
  const models = new Set(report.rows.filter((row) => row.config.kind === "model" && row.attempts > 0).map((row) => row.config.model));
  if (models.size < 3) return { met: false, why: `${models.size} real model(s) ran; the rule needs at least 3` };
  const invalid = report.rows.filter((row) => !row.suiteValid).map((row) => row.config.label);
  if (invalid.length > 0) return { met: false, why: `invalid suite(s): ${invalid.join(", ")}` };
  if (report.gitDirty) return { met: false, why: "the checkout was dirty: the agent did not run from one committed version" };
  return { met: true, why: `${models.size} models ran the same committed agent and harness (${report.gitSha.slice(0, 8)})` };
}

const pct = (value: number | null): string => (value === null ? "–" : `${Math.round(value * 100)}%`);
const seconds = (ms: number | null): string => (ms === null ? "–" : (ms / 1000).toFixed(1));

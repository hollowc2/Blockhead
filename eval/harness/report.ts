import type { AttemptResult } from "./domain.js";

/** The JSON written to eval/reports/ and committed as eval/baselines/main.json. */
export interface SuiteReport {
  harnessVersion: number;
  startedAt: string;
  finishedAt: string;
  wallSeconds: number;
  /** The code under test (the agent checkout). */
  gitSha: string;
  gitDirty: boolean;
  /** Set when the agent ran from another checkout than the harness (a backfill run). */
  harnessGitSha?: string;
  llm: string;
  /** False when a self-check misbehaved: the numbers below then mean nothing. */
  valid: boolean;
  invalidReasons: string[];
  scenarios: ScenarioReport[];
}

export interface ScenarioReport {
  id: string;
  origin: string;
  tags: string[];
  selfCheck: boolean;
  attempts: number;
  passes: number;
  passRate: number;
  medianSeconds: number | null;
  deaths: number;
  /** Most frequent final reason codes across attempts (bot-reported, secondary). */
  finalReasons: Array<{ code: string; count: number }>;
  /** Most frequent trace reason codes across attempts. */
  traceReasons: Array<{ code: string; count: number }>;
  outcomes: Record<string, number>;
  attemptsDetail: AttemptResult[];
}

export const HARNESS_VERSION = 1;

export function summarizeScenario(spec: { id: string; origin: string; tags: string[] }, selfCheck: boolean, attempts: AttemptResult[]): ScenarioReport {
  const passes = attempts.filter((attempt) => attempt.outcome === "pass").length;
  const durations = attempts.map((attempt) => attempt.durationMs / 1000).sort((a, b) => a - b);
  const outcomes: Record<string, number> = {};
  for (const attempt of attempts) outcomes[attempt.outcome] = (outcomes[attempt.outcome] ?? 0) + 1;
  return {
    id: spec.id,
    origin: spec.origin,
    tags: spec.tags,
    selfCheck,
    attempts: attempts.length,
    passes,
    passRate: attempts.length === 0 ? 0 : passes / attempts.length,
    medianSeconds: durations.length === 0 ? null : round(durations[Math.floor((durations.length - 1) / 2)]!),
    deaths: attempts.reduce((sum, attempt) => sum + attempt.deaths, 0),
    finalReasons: topCounts(attempts.map((attempt) => attempt.finalReason ?? (attempt.outcome === "pass" ? "-" : "none"))),
    traceReasons: mergeCounts(attempts.flatMap((attempt) => attempt.reasons)).slice(0, 5),
    outcomes,
    attemptsDetail: attempts,
  };
}

function topCounts(values: string[]): Array<{ code: string; count: number }> {
  return mergeCounts(values.map((code) => ({ code, count: 1 })));
}

function mergeCounts(entries: Array<{ code: string; count: number }>): Array<{ code: string; count: number }> {
  const counts = new Map<string, number>();
  for (const { code, count } of entries) counts.set(code, (counts.get(code) ?? 0) + count);
  return [...counts.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** One line per scenario, for the terminal and for docs. */
export function formatTable(report: SuiteReport): string {
  const rows = report.scenarios.map((scenario) => {
    const reason = scenario.finalReasons.find((entry) => entry.code !== "-")?.code ?? "-";
    return `${scenario.id.padEnd(28)} ${`${scenario.passes}/${scenario.attempts}`.padStart(5)}  ${String(scenario.medianSeconds ?? "-").padStart(6)}s  ${reason}`;
  });
  const header = `${"scenario".padEnd(28)} ${"pass".padStart(5)}  ${"median".padStart(7)}  top final reason`;
  const footer = report.valid ? "" : `\nSUITE INVALID: ${report.invalidReasons.join("; ")}`;
  return [header, ...rows].join("\n") + footer;
}

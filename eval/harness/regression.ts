import type { SuiteReport } from "./report.js";

/**
 * The regression rule (eval/README.md), kept in this one function so the
 * gate, the diff and the docs cannot drift apart.
 *
 * Pathfinding and server timing make single attempts noisy, so a scenario's
 * pass rate is compared, not its last result. With the default 5 repeats:
 *  - any drop from a perfect record (5/5 -> 4/5) is a regression: a scenario
 *    that always passed is a promise;
 *  - otherwise a drop of at least 2 of 5 (40 points) is a regression;
 *  - the mirror image (a rise of 40 points, or reaching a perfect record from
 *    below) is an improvement;
 *  - anything smaller is noise.
 * Rates are used, not counts, so a baseline and candidate with different
 * repeat counts still compare.
 */
export type Verdict = "regression" | "improvement" | "unchanged";

const SIGNIFICANT_DROP = 0.4;
const EPSILON = 1e-9;

export function classifyChange(baselineRate: number, candidateRate: number): Verdict {
  if (baselineRate >= 1 - EPSILON && candidateRate < 1 - EPSILON) return "regression";
  if (baselineRate - candidateRate >= SIGNIFICANT_DROP - EPSILON) return "regression";
  if (candidateRate >= 1 - EPSILON && baselineRate < 1 - EPSILON) return "improvement";
  if (candidateRate - baselineRate >= SIGNIFICANT_DROP - EPSILON) return "improvement";
  return "unchanged";
}

export interface ScenarioDiff {
  id: string;
  baseline: string | null;
  candidate: string | null;
  verdict: Verdict | "new" | "removed";
}

export interface SuiteDiff {
  regressions: ScenarioDiff[];
  improvements: ScenarioDiff[];
  unchanged: ScenarioDiff[];
  added: ScenarioDiff[];
  removed: ScenarioDiff[];
  /** A diff against or from an invalid suite proves nothing. */
  comparable: boolean;
  notes: string[];
}

export function diffReports(baseline: SuiteReport, candidate: SuiteReport): SuiteDiff {
  const diff: SuiteDiff = { regressions: [], improvements: [], unchanged: [], added: [], removed: [], comparable: baseline.valid && candidate.valid, notes: [] };
  if (!baseline.valid) diff.notes.push(`baseline suite invalid: ${baseline.invalidReasons.join("; ")}`);
  if (!candidate.valid) diff.notes.push(`candidate suite invalid: ${candidate.invalidReasons.join("; ")}`);
  const before = new Map(baseline.scenarios.filter((s) => !s.selfCheck).map((s) => [s.id, s]));
  const after = new Map(candidate.scenarios.filter((s) => !s.selfCheck).map((s) => [s.id, s]));
  const fmt = (s: { passes: number; attempts: number }): string => `${s.passes}/${s.attempts}`;
  for (const [id, now] of after) {
    const was = before.get(id);
    if (was === undefined) { diff.added.push({ id, baseline: null, candidate: fmt(now), verdict: "new" }); continue; }
    const verdict = classifyChange(was.passRate, now.passRate);
    const entry = { id, baseline: fmt(was), candidate: fmt(now), verdict };
    if (verdict === "regression") diff.regressions.push(entry);
    else if (verdict === "improvement") diff.improvements.push(entry);
    else diff.unchanged.push(entry);
  }
  for (const [id, was] of before) if (!after.has(id)) diff.removed.push({ id, baseline: fmt(was), candidate: null, verdict: "removed" });
  return diff;
}

/** True when the diff should fail a gate: any regression, or nothing comparable. */
export function diffFails(diff: SuiteDiff): boolean {
  return !diff.comparable || diff.regressions.length > 0;
}

export function formatDiff(diff: SuiteDiff): string {
  const lines: string[] = [...diff.notes];
  const section = (title: string, entries: ScenarioDiff[]): void => {
    if (entries.length === 0) return;
    lines.push(`${title}:`);
    for (const entry of entries) lines.push(`  ${entry.id}: ${entry.baseline ?? "-"} -> ${entry.candidate ?? "-"}`);
  };
  section("REGRESSIONS", diff.regressions);
  section("improvements", diff.improvements);
  section("new scenarios", diff.added);
  section("removed scenarios", diff.removed);
  lines.push(`unchanged: ${diff.unchanged.length}`);
  return lines.join("\n");
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { llmUsageFrom, mergeLlmUsage, percentile, type SpanRow } from "./llm-usage.js";
import { claimRuleMet, formatMatrix, matrixRow, type MatrixReport } from "./matrix.js";
import { summarizeScenario, type SuiteReport } from "./report.js";
import type { AttemptResult, LlmUsage } from "./domain.js";

const t0 = "2026-11-23T10:00:00.000Z";
const at = (ms: number): string => new Date(Date.parse(t0) + ms).toISOString();
const span = (row: Partial<SpanRow> & Pick<SpanRow, "kind" | "name">): SpanRow => ({ status: "ok", reasonCode: null, startedAt: t0, endedAt: at(1000), attrs: null, ...row });

test("decisions, repairs, invalid answers, tokens and plan outcomes are read from P1 spans", () => {
  const usage = llmUsageFrom([
    span({ kind: "llm", name: "decide:plan", endedAt: at(2000), attrs: JSON.stringify({ invalidAttempts: 1 }) }),
    span({ kind: "llm", name: "decide:recovery", endedAt: at(500) }),
    span({ kind: "llm", name: "decide:plan", status: "failed", reasonCode: "llm.invalid_decision", endedAt: at(4000) }),
    span({ kind: "llm", name: "decide:owner_instruction", status: "failed", reasonCode: "llm.unavailable", endedAt: at(10) }),
    span({ kind: "llm", name: "decide:background_director", endedAt: at(9000) }),
    span({ kind: "llm", name: "complete", attrs: JSON.stringify({ promptTokens: 900, completionTokens: 40 }) }),
    span({ kind: "llm", name: "complete", attrs: JSON.stringify({ promptTokens: 800 }) }),
    span({ kind: "step", name: "plan:started" }),
    span({ kind: "step", name: "plan:completed", attrs: JSON.stringify({ recoveries: 1 }) }),
    span({ kind: "step", name: "plan:fallback", attrs: "not json" }),
    span({ kind: "step", name: "bootstrap:home" }),
  ]);
  assert.deepEqual({ ...usage, latenciesMs: [...usage.latenciesMs].sort((a, b) => a - b) }, {
    decisions: 4, repaired: 1, invalid: 1, failed: 1, latenciesMs: [10, 500, 2000, 4000],
    promptTokens: 900 + 800, completionTokens: 40, plans: { started: 1, completed: 1, fallback: 1 }, recoveries: 1,
  });
});

test("usage merges across attempts and percentiles use nearest rank", () => {
  const one: LlmUsage = { decisions: 2, repaired: 1, invalid: 0, failed: 0, latenciesMs: [100, 300], promptTokens: 10, completionTokens: 2, plans: { completed: 1 }, recoveries: 1 };
  const merged = mergeLlmUsage([one, undefined, one]);
  assert.equal(merged.decisions, 4);
  assert.deepEqual(merged.plans, { completed: 2 });
  assert.equal(percentile([100, 300, 100, 300], 50), 100);
  assert.equal(percentile([100, 300, 100, 300], 90), 300);
  assert.equal(percentile([], 50), null);
});

function attempt(outcome: AttemptResult["outcome"], llm?: LlmUsage): AttemptResult {
  return { outcome, durationMs: 1000, deaths: 0, success: [], invariants: [], reasons: [], finalReason: null, agentStatus: null, agentMessage: null, ...(llm === undefined ? {} : { llm }) };
}

function suite(attempts: Record<string, AttemptResult[]>, valid = true): SuiteReport {
  return {
    harnessVersion: 1, startedAt: t0, finishedAt: t0, wallSeconds: 60, gitSha: "abcdef0123", gitDirty: false, llm: "live", valid, invalidReasons: [],
    scenarios: Object.entries(attempts).map(([id, list]) => summarizeScenario({ id, origin: "benchmark", tags: ["planner"] }, id.startsWith("_"), list)),
  };
}

test("a matrix row totals passes and model use, and ignores self-checks", () => {
  const usage: LlmUsage = { decisions: 2, repaired: 1, invalid: 0, failed: 0, latenciesMs: [1000, 3000], promptTokens: 2000, completionTokens: 100, plans: { completed: 1 }, recoveries: 0 };
  const row = matrixRow({ label: "m · planner", kind: "model", model: "m", mode: "planner" }, suite({
    "plan-a": [attempt("pass", usage), attempt("fail", usage)],
    _sanity: [attempt("pass")],
  }));
  assert.deepEqual({ passes: row.passes, attempts: row.attempts, decisions: row.decisions, repaired: row.repairedRate, p90: row.p90Ms, tokens: row.promptTokensPerAttempt }, { passes: 1, attempts: 2, decisions: 4, repaired: 0.5, p90: 3000, tokens: 2000 });
  const reference = matrixRow({ label: "no model · planner", kind: "reference", model: null, mode: "planner" }, suite({ "plan-a": [attempt("fail")] }));
  assert.equal(reference.invalidRate, null, "no decisions: no rate");
  assert.equal(reference.promptTokensPerAttempt, null);
  const table = formatMatrix({ startedAt: t0, finishedAt: t0, gitSha: "abc", gitDirty: false, repeat: 2, rows: [row, reference] });
  assert.match(table, /\| m · planner \| 1\/2 \| \*\*1\/2\*\* \| 4 \| 0% \| 50% \| 1\.0 \| 3\.0 \| 2000\+100 \| 0 \|/);
});

test("model independence is claimed only with three real models on one valid, committed run", () => {
  const row = (model: string | null, valid = true) => matrixRow({ label: model ?? "ref", kind: model === null ? "reference" : "model", model, mode: "planner" }, suite({ "plan-a": [attempt("pass")] }, valid));
  const report = (rows: ReturnType<typeof row>[], dirty = false): MatrixReport => ({ startedAt: t0, finishedAt: t0, gitSha: "abcdef0123", gitDirty: dirty, repeat: 1, rows });
  assert.equal(claimRuleMet(report([row("a"), row("b"), row(null)])).met, false, "references do not count");
  assert.equal(claimRuleMet(report([row("a"), row("b"), row("c")])).met, true);
  assert.equal(claimRuleMet(report([row("a"), row("b"), row("c", false)])).met, false, "an invalid suite voids it");
  assert.equal(claimRuleMet(report([row("a"), row("b"), row("c")], true)).met, false, "a dirty checkout voids it");
});

import { classifyChange, diffFails, diffReports, type SuiteDiff } from "./regression.js";
import type { ScenarioReport, SuiteReport } from "./report.js";

/**
 * The gate's decisions (P5c, docs/implementation-prompts/10-agent-research-sandbox.md),
 * kept free of git and processes so they can be unit-tested; scripts/gate.ts
 * gathers the inputs and prints the summary built here.
 *
 * A candidate branch passes only when every step holds:
 *  1. guardrails: it may ADD scenarios, but not edit what decides the score
 *     (existing scenarios and fixtures, the harness, predicates, budgets,
 *     the regression rule, the baselines, the gate, the check scripts);
 *  2. `npm run check` is green;
 *  3. red on base: each added scenario fails on the branch point (at most
 *     RED_MAX_RATE), so it reproduces the bug instead of describing a
 *     passing world;
 *  4. the full suite is valid (self-checks behaved) and shows no regression
 *     against the committed baseline, by `classifyChange`;
 *  5. each added scenario passes at least NEW_MIN_RATE on the branch and is
 *     an improvement over its base rate, by the same rule.
 * Passing the gate never deploys anything: the owner approves.
 */

/** An added scenario must pass at least this often on the candidate (4 of 5). */
export const NEW_MIN_RATE = 0.8;
/** An added scenario may pass at most this often on the branch point (2 of 5). */
export const RED_MAX_RATE = 0.4;
/** package.json scripts a candidate may not change: they define "green". */
export const PROTECTED_SCRIPTS = ["typecheck", "test", "check", "eval", "gate"] as const;

export interface ChangedFile {
  /** git's one-letter status: A added, M modified, D deleted, T type change. */
  status: string;
  path: string;
}

/**
 * `git diff --name-status --no-renames` output. A rename that slips through
 * (`R100\told\tnew`) counts as delete + add, so moving a protected file is
 * still touching it.
 */
export function parseNameStatus(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const [status = "", ...paths] = line.split("\t");
    const letter = status.charAt(0);
    if ((letter === "R" || letter === "C") && paths.length === 2) {
      if (letter === "R") files.push({ status: "D", path: paths[0]! });
      files.push({ status: "A", path: paths[1]! });
    } else if (paths.length >= 1) {
      files.push({ status: letter, path: paths[paths.length - 1]! });
    }
  }
  return files;
}

type Allowance = "add" | "any" | "none" | "no-delete";

interface Rule {
  matches: (path: string) => boolean;
  allow: Allowance;
  why: string;
}

/** First match wins; a path no rule names is the candidate's to change. */
const RULES: readonly Rule[] = [
  { matches: (p) => /^eval\/scenarios\/_[^/]*$/.test(p), allow: "none", why: "self-checks validate the harness itself" },
  { matches: (p) => /^eval\/scenarios\/[^/]+\.ya?ml$/.test(p), allow: "add", why: "existing scenarios are fixed; a fix may only add scenarios" },
  { matches: (p) => p.startsWith("eval/fixtures/"), allow: "add", why: "existing fixtures feed existing scenarios" },
  { matches: (p) => p.startsWith("eval/proposals/"), allow: "any", why: "" },
  { matches: (p) => p === "eval/README.md", allow: "any", why: "" },
  { matches: (p) => p.startsWith("eval/baselines/"), allow: "none", why: "the baseline moves only when the owner merges" },
  { matches: (p) => p.startsWith("eval/"), allow: "none", why: "the harness, predicates, budgets and regression rule decide the score" },
  { matches: (p) => p === "scripts/gate.ts", allow: "none", why: "the gate itself" },
  { matches: (p) => /\.test\.(ts|mts|mjs|js)$/.test(p), allow: "no-delete", why: "deleting a test hides a failure" },
];

export interface GuardrailViolation {
  path: string;
  status: string;
  why: string;
  /** True when the owner allowed it with `--allow <prefix>`. */
  overridden: boolean;
}

export interface GuardrailResult {
  files: ChangedFile[];
  violations: GuardrailViolation[];
  /** Ids of the scenarios the candidate adds (from `eval/scenarios/<id>.yaml`). */
  addedScenarios: string[];
  /** Existing tests the candidate edits: allowed, but listed for the reviewer. */
  editedTests: string[];
}

function permitted(allow: Allowance, status: string): boolean {
  switch (allow) {
    case "any": return true;
    case "none": return false;
    case "add": return status === "A";
    case "no-delete": return status !== "D";
  }
}

/**
 * Judge the candidate's changed files. `scriptChanges` are the protected
 * package.json scripts it changed (see `protectedScriptChanges`); `allow`
 * holds owner override prefixes, which turn a matching violation into an
 * overridden one (still printed, no longer failing).
 */
export function checkGuardrails(files: readonly ChangedFile[], options: { scriptChanges?: readonly string[]; allow?: readonly string[] } = {}): GuardrailResult {
  const allow = options.allow ?? [];
  const overridden = (path: string): boolean => allow.some((prefix) => prefix !== "" && path.startsWith(prefix));
  const violations: GuardrailViolation[] = [];
  const addedScenarios: string[] = [];
  const editedTests: string[] = [];
  for (const file of files) {
    const rule = RULES.find((candidate) => candidate.matches(file.path));
    if (rule !== undefined && !permitted(rule.allow, file.status)) {
      violations.push({ path: file.path, status: file.status, why: rule.why, overridden: overridden(file.path) });
      continue;
    }
    const scenario = /^eval\/scenarios\/([^/]+)\.ya?ml$/.exec(file.path);
    if (scenario !== null && file.status === "A") addedScenarios.push(scenario[1]!);
    if (/\.test\.(ts|mts|mjs|js)$/.test(file.path) && file.status === "M") editedTests.push(file.path);
  }
  for (const script of options.scriptChanges ?? []) {
    const path = `package.json#scripts.${script}`;
    violations.push({ path, status: "M", why: "the check scripts define what green means", overridden: overridden(path) || overridden("package.json") });
  }
  return { files: [...files], violations, addedScenarios: addedScenarios.sort(), editedTests };
}

export function guardrailsFail(result: GuardrailResult): boolean {
  return result.violations.some((violation) => !violation.overridden);
}

/** Protected scripts whose command differs (or vanished) between two package.json texts. */
export function protectedScriptChanges(baseText: string, candidateText: string): string[] {
  const scripts = (text: string): Record<string, unknown> => {
    try { return ((JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts) ?? {}; } catch { return {}; }
  };
  const before = scripts(baseText);
  const after = scripts(candidateText);
  return PROTECTED_SCRIPTS.filter((key) => before[key] !== undefined && before[key] !== after[key]);
}

// ---------------------------------------------------------------------------
// Steps and the summary

export type StepStatus = "pass" | "fail" | "skip";

export interface GateStep {
  name: string;
  status: StepStatus;
  detail: string;
}

export interface CheckOutcome {
  ok: boolean;
  tests: number | null;
  passed: number | null;
  failed: number | null;
  seconds: number;
  /** The tail of the output when it failed. */
  tail?: string;
}

/** Test counts from node's test runner summary (`ℹ tests 1383`, `ℹ pass`, `ℹ fail`). */
export function parseTestCounts(output: string): { tests: number | null; passed: number | null; failed: number | null } {
  const count = (label: string): number | null => {
    const match = new RegExp(`^ℹ ${label} (\\d+)`, "m").exec(output);
    return match === null ? null : Number(match[1]);
  };
  return { tests: count("tests"), passed: count("pass"), failed: count("fail") };
}

export function checkStep(outcome: CheckOutcome): GateStep {
  const counts = outcome.tests === null ? "no test summary" : `${outcome.passed ?? "?"}/${outcome.tests} tests`;
  return { name: "check", status: outcome.ok ? "pass" : "fail", detail: `${counts} (${outcome.seconds}s)${outcome.ok || outcome.tail === undefined ? "" : `: ${firstFailure(outcome.tail)}`}` };
}

/**
 * What to show for a red check: the first failing test (node's runner lists
 * them after `✖ failing tests:`) with its assertion message, else the first
 * TypeScript error, else the last line of output.
 */
export function firstFailure(output: string): string {
  const lines = output.split("\n").map((line) => line.replace(/^\[[a-z ]+\] /, ""));
  const listed = lines.findIndex((line) => /^✖ failing tests:/.test(line));
  const from = listed >= 0 ? listed + 1 : 0;
  const index = lines.findIndex((line, i) => i >= from && /^✖ /.test(line) && !/^✖ failing tests:/.test(line));
  if (index >= 0) {
    const name = lines[index]!.replace(/^✖ /, "").replace(/ \([\d.]+m?s\)$/, "");
    const message = lines.slice(index + 1, index + 4).map((line) => line.trim()).find((line) => /Error|assert/i.test(line));
    return `${name}${message === undefined ? "" : ` — ${message}`}`.slice(0, 200);
  }
  const tsError = lines.find((line) => /error TS\d+/.test(line));
  return (tsError ?? lastLine(output)).trim().slice(0, 200);
}

function rate(scenario: Pick<ScenarioReport, "passes" | "attempts">): string {
  return `${scenario.passes}/${scenario.attempts}`;
}

/** Red on base: every added scenario must fail on the branch point. */
export function redStep(added: readonly string[], base: SuiteReport | null): GateStep {
  if (added.length === 0) return { name: "red on base", status: "skip", detail: "no added scenario" };
  if (base === null) return { name: "red on base", status: "fail", detail: "the base run produced no report" };
  const parts: string[] = [];
  let ok = true;
  for (const id of added) {
    const scenario = base.scenarios.find((entry) => entry.id === id);
    if (scenario === undefined) { ok = false; parts.push(`${id}: not run`); continue; }
    const red = scenario.passRate <= RED_MAX_RATE + 1e-9;
    if (!red) ok = false;
    parts.push(`${id}: ${rate(scenario)}${red ? "" : " (already passes: reproduces nothing)"}`);
  }
  return { name: "red on base", status: ok ? "pass" : "fail", detail: `${parts.join(", ")} on ${base.gitSha.slice(0, 7)}` };
}

/** The candidate suite against the committed baseline. */
export function suiteStep(baseline: SuiteReport, candidate: SuiteReport): { step: GateStep; diff: SuiteDiff } {
  const diff = diffReports(baseline, candidate);
  const counts = `regressions ${diff.regressions.length}, improvements ${diff.improvements.length}, unchanged ${diff.unchanged.length}, new ${diff.added.length}, removed ${diff.removed.length}`;
  const regressions = diff.regressions.map((entry) => `${entry.id} ${entry.baseline}->${entry.candidate}`);
  const detail = [candidate.valid ? "valid" : `INVALID (${candidate.invalidReasons.join("; ")})`, counts, ...(regressions.length > 0 ? [`REGRESSED: ${regressions.join(", ")}`] : []), `${candidate.wallSeconds}s`].join("; ");
  return { step: { name: "suite", status: diffFails(diff) ? "fail" : "pass", detail }, diff };
}

/** The self-checks, spelled out (validity itself is part of the suite step). */
export function sanityStep(candidate: SuiteReport): GateStep {
  const checks = candidate.scenarios.filter((scenario) => scenario.selfCheck);
  if (checks.length === 0) return { name: "sanity", status: "fail", detail: "no self-check ran" };
  const parts = checks.map((scenario) => {
    const reason = scenario.finalReasons.find((entry) => entry.code !== "-")?.code;
    return `${scenario.id} ${rate(scenario)}${reason === undefined || scenario.passes > 0 ? "" : ` (${reason})`}`;
  });
  const problems = candidate.invalidReasons.filter((reason) => checks.some((scenario) => reason.startsWith(`${scenario.id}:`)));
  return { name: "sanity", status: problems.length === 0 ? "pass" : "fail", detail: parts.join(", ") };
}

/** Each added scenario must pass on the candidate, and be an improvement over its base rate. */
export function newScenarioStep(added: readonly string[], candidate: SuiteReport, base: SuiteReport | null, options: { allowNoScenario?: boolean } = {}): GateStep {
  if (added.length === 0) {
    return options.allowNoScenario === true
      ? { name: "new scenario", status: "skip", detail: "none added (--allow-no-scenario)" }
      : { name: "new scenario", status: "fail", detail: "a fix must add a scenario that reproduces it" };
  }
  const parts: string[] = [];
  let ok = true;
  for (const id of added) {
    const now = candidate.scenarios.find((entry) => entry.id === id);
    if (now === undefined) { ok = false; parts.push(`${id}: not run`); continue; }
    const was = base?.scenarios.find((entry) => entry.id === id);
    const passing = now.passRate >= NEW_MIN_RATE - 1e-9;
    const verdict = was === undefined ? null : classifyChange(was.passRate, now.passRate);
    const improved = verdict === null || verdict === "improvement";
    if (!passing || !improved) ok = false;
    parts.push(`${id}: ${rate(now)}${was === undefined ? "" : ` (base ${rate(was)}: ${verdict})`}${passing ? "" : ` below ${Math.round(NEW_MIN_RATE * 100)}%`}`);
  }
  return { name: "new scenario", status: ok ? "pass" : "fail", detail: parts.join(", ") };
}

export function guardrailStep(result: GuardrailResult): GateStep {
  const failing = result.violations.filter((violation) => !violation.overridden);
  if (failing.length > 0) {
    const listed = failing.slice(0, 4).map((violation) => `${violation.status} ${violation.path} (${violation.why})`);
    return { name: "guardrails", status: "fail", detail: `${listed.join("; ")}${failing.length > 4 ? `; +${failing.length - 4} more` : ""}` };
  }
  const adds = result.addedScenarios.length === 0 ? "no scenario added" : `adds ${result.addedScenarios.join(", ")}`;
  return { name: "guardrails", status: "pass", detail: `${result.files.length} file(s) changed; ${adds}` };
}

export function skipped(name: string, why: string): GateStep {
  return { name, status: "skip", detail: why };
}

export interface GateSummaryInput {
  branch: string;
  branchSha: string;
  base: string;
  baseSha: string;
  steps: GateStep[];
  warnings: string[];
  wallSeconds: number;
}

/** The gate passes only when no step failed and nothing that must run was skipped. */
export function gatePasses(steps: readonly GateStep[]): boolean {
  return steps.length > 0 && steps.every((step) => step.status !== "fail") && steps.some((step) => step.name === "suite" && step.status === "pass");
}

/** One screen: a verdict line, one line per step, then warnings. */
export function formatGateSummary(input: GateSummaryInput): string {
  const verdict = gatePasses(input.steps) ? "PASS" : "FAIL";
  const lines = [`GATE ${verdict}  ${input.branch} @ ${input.branchSha.slice(0, 7)}  vs ${input.base} @ ${input.baseSha.slice(0, 7)}  (${input.wallSeconds}s)`];
  for (const step of input.steps) lines.push(`  ${step.name.padEnd(13)} ${step.status.toUpperCase().padEnd(4)}  ${step.detail}`);
  if (input.warnings.length > 0) {
    lines.push("warnings:");
    for (const warning of input.warnings) lines.push(`  - ${warning}`);
  }
  lines.push(verdict === "PASS" ? "Passing the gate does not deploy: the owner reviews and approves." : "Not eligible to merge.");
  return lines.join("\n");
}

/** Reviewer warnings that do not fail the gate. */
export function gateWarnings(result: GuardrailResult, context: { commitMessages: readonly string[]; branch: string }): string[] {
  const warnings: string[] = [];
  for (const violation of result.violations.filter((entry) => entry.overridden)) warnings.push(`OVERRIDDEN by --allow: ${violation.status} ${violation.path} (${violation.why})`);
  if (result.editedTests.length > 0) warnings.push(`edits existing tests: ${result.editedTests.join(", ")}`);
  const trailers = context.commitMessages.flatMap((message) => [...message.matchAll(/^Scenario:\s*eval\/scenarios\/([^\s/]+)\.ya?ml\s*$/gm)].map((match) => match[1]!));
  const missing = result.addedScenarios.filter((id) => !id.startsWith("_") && !trailers.includes(id));
  if (missing.length > 0) warnings.push(`no \`Scenario:\` trailer for ${missing.join(", ")}`);
  const proposal = `eval/proposals/${context.branch.replace(/\//g, "-")}.md`;
  if (!result.files.some((file) => file.path === proposal && file.status !== "D")) warnings.push(`no proposal at ${proposal}`);
  return warnings;
}

function lastLine(text: string): string {
  const lines = text.trim().split("\n").filter((line) => line.trim() !== "");
  return (lines.at(-1) ?? "").slice(0, 160);
}

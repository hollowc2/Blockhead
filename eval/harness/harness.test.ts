import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyChange, diffFails, diffReports } from "./regression.js";
import { isSelfCheck, loadScenarios, parseScenario } from "./spec.js";
import { runSuite, selfCheckProblem } from "./runner.js";
import { summarizeScenario, type SuiteReport } from "./report.js";
import type { AttemptResult, Domain } from "./domain.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const minimal = `
id: demo
origin: test
budgets: { wall_seconds: 60 }
goal: { task: { type: go_home } }
success: [{ player_within: { x: 0, y: 0, z: 0, radius: 2 } }]
`;

test("a minimal scenario parses with defaults", () => {
  const spec = parseScenario(minimal);
  assert.equal(spec.repeat, 5);
  assert.equal(spec.llm, "off");
  assert.equal(spec.domain, "minecraft");
  assert.equal(spec.budgets.deaths, 0);
  assert.deepEqual(spec.invariants, []);
  assert.equal(isSelfCheck(spec), false);
});

test("scenario spec errors name the field", () => {
  assert.throws(() => parseScenario(minimal.replace("wall_seconds: 60", "wall_seconds: -1")), /budgets\.wall_seconds/);
  assert.throws(() => parseScenario(minimal.replace("id: demo", "id: Demo Scenario")), /id/);
  assert.throws(() => parseScenario(minimal.replace("success: [{ player_within: { x: 0, y: 0, z: 0, radius: 2 } }]", "success: []")), /success/);
  assert.throws(() => parseScenario(`${minimal}llm: gpt\n`), /llm/);
  assert.throws(() => parseScenario(`${minimal}expect_reason: "path."\n`), /expect_reason requires expect: fail/);
  assert.throws(() => parseScenario("id: [unclosed"), /invalid YAML/);
});

test("the file name must match the scenario id", () => {
  assert.throws(() => parseScenario(minimal, "/x/other-name.yaml"), /must match the file name/);
});

test("every committed scenario parses, and self-checks load first", () => {
  const specs = loadScenarios(join(ROOT, "eval", "scenarios"));
  assert.ok(specs.length >= 10);
  const firstOrdinary = specs.findIndex((spec) => !isSelfCheck(spec));
  assert.ok(specs.slice(firstOrdinary).every((spec) => !isSelfCheck(spec)), "self-checks first");
  assert.deepEqual(specs.filter(isSelfCheck).map((spec) => spec.id).sort(), ["_sanity-fail", "_sanity-pass"]);
  // A failure-derived scenario names its production cluster, regression or
  // fix; a capability benchmark (P6 planner scenarios) says it is one.
  for (const spec of specs.filter((s) => !isSelfCheck(s))) assert.match(spec.origin, /production|regression|fix|benchmark/, `${spec.id} names where it came from`);
});

test("regression rule: any drop from a perfect record, or a drop of 2 in 5", () => {
  assert.equal(classifyChange(1, 0.8), "regression", "5/5 -> 4/5");
  assert.equal(classifyChange(0.8, 0.4), "regression", "4/5 -> 2/5");
  assert.equal(classifyChange(0.6, 0.2), "regression", "3/5 -> 1/5");
  assert.equal(classifyChange(0.8, 0.6), "unchanged", "4/5 -> 3/5 is noise");
  assert.equal(classifyChange(0.4, 0.2), "unchanged");
  assert.equal(classifyChange(0, 0), "unchanged");
  assert.equal(classifyChange(0.8, 1), "improvement", "reaching a perfect record");
  assert.equal(classifyChange(0, 0.4), "improvement", "0/5 -> 2/5");
  assert.equal(classifyChange(0.2, 0.4), "unchanged");
  assert.equal(classifyChange(1, 1), "unchanged");
  assert.equal(classifyChange(2 / 3, 1 / 3), "unchanged", "rates, so 3-repeat runs compare too: 33 points is below 40");
});

const attempt = (outcome: AttemptResult["outcome"], extra: Partial<AttemptResult> = {}): AttemptResult => ({ outcome, durationMs: 1000, deaths: 0, success: [], invariants: [], reasons: [], finalReason: null, agentStatus: null, agentMessage: null, ...extra });

function report(rates: Record<string, [number, number]>, valid = true): SuiteReport {
  return {
    harnessVersion: 1, startedAt: "", finishedAt: "", wallSeconds: 0, gitSha: "x", gitDirty: false, llm: "off", valid, invalidReasons: valid ? [] : ["bad"],
    scenarios: Object.entries(rates).map(([id, [passes, attempts]]) => summarizeScenario({ id, origin: "t", tags: [] }, id.startsWith("_"), [
      ...Array.from({ length: passes }, () => attempt("pass")), ...Array.from({ length: attempts - passes }, () => attempt("fail")),
    ])),
  };
}

test("diffs list regressions, improvements, new and removed scenarios, ignoring self-checks", () => {
  const diff = diffReports(report({ a: [5, 5], b: [1, 5], c: [3, 5], gone: [2, 5], _sanity: [5, 5] }), report({ a: [4, 5], b: [5, 5], c: [2, 5], fresh: [0, 5], _sanity: [0, 5] }));
  assert.deepEqual(diff.regressions.map((d) => d.id), ["a"]);
  assert.deepEqual(diff.improvements.map((d) => d.id), ["b"]);
  assert.deepEqual(diff.unchanged.map((d) => d.id), ["c"]);
  assert.deepEqual(diff.added.map((d) => d.id), ["fresh"]);
  assert.deepEqual(diff.removed.map((d) => d.id), ["gone"]);
  assert.equal(diffFails(diff), true);
  assert.equal(diffFails(diffReports(report({ a: [5, 5] }), report({ a: [5, 5] }))), false);
});

test("an invalid suite on either side is not comparable and fails the gate", () => {
  const diff = diffReports(report({ a: [5, 5] }), report({ a: [5, 5] }, false));
  assert.equal(diff.comparable, false);
  assert.equal(diffFails(diff), true);
});

test("self-checks: pass must pass every attempt; fail must fail cleanly with the expected reason", () => {
  const pass = parseScenario(`${minimal.replace("id: demo", "id: _p")}expect: pass\n`);
  const fail = parseScenario(`${minimal.replace("id: demo", "id: _f")}expect: fail\nexpect_reason: "path."\n`);
  assert.equal(selfCheckProblem(pass, [attempt("pass"), attempt("pass")]), null);
  assert.match(selfCheckProblem(pass, [attempt("pass"), attempt("fail")]) ?? "", /1 did not/);
  assert.equal(selfCheckProblem(fail, [attempt("fail", { finalReason: "path.no_route" })]), null);
  assert.match(selfCheckProblem(fail, [attempt("fail", { finalReason: "target.not_found" })]) ?? "", /path\.\* reason/);
  assert.match(selfCheckProblem(fail, [attempt("budget_exhausted", { finalReason: "path.no_route" })]) ?? "", /clean failure/, "a timeout is not a clean failure");
  assert.match(selfCheckProblem(fail, [attempt("pass")]) ?? "", /clean failure/);
  assert.equal(selfCheckProblem(parseScenario(minimal), [attempt("fail")]), null, "ordinary scenarios are not self-checks");
});

test("the runner repeats, records attempt errors, and marks a suite invalid when a self-check misbehaves", async () => {
  const pass = parseScenario(`${minimal.replace("id: demo", "id: _p")}expect: pass\nrepeat: 2\n`);
  const ordinary = parseScenario(`${minimal}repeat: 3\n`);
  let calls = 0;
  const domain: Domain = {
    name: "fake",
    validate: () => undefined,
    openSuite: async () => ({
      runAttempt: async (scenario) => {
        calls++;
        if (scenario.id === "demo" && calls === 4) throw new Error("boom");
        return attempt(scenario.id === "_p" && calls === 2 ? "fail" : "pass");
      },
      close: async () => undefined,
    }),
  };
  const result = await runSuite({ domain, scenarios: [pass, ordinary], suiteId: "t", keepArtifacts: false, git: { sha: "abc", dirty: false }, llm: "off", log: () => undefined });
  assert.equal(calls, 5);
  assert.equal(result.valid, false);
  assert.match(result.invalidReasons[0]!, /_p/);
  const demo = result.scenarios.find((s) => s.id === "demo")!;
  assert.equal(demo.attempts, 3);
  assert.equal(demo.passes, 2);
  assert.equal(demo.outcomes.error, 1);
  assert.match(demo.attemptsDetail[1]!.error!, /boom/);
});

test("the generic harness core never imports a domain", () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(source, /from "(mineflayer|\.\.\/minecraft\/|\.\.\/\.\.\/src\/)/, `${file} must stay domain-neutral`);
  }
});

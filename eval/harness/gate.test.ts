import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkGuardrails, checkStep, formatGateSummary, gatePasses, gateWarnings, guardrailStep, guardrailsFail, newScenarioStep,
  firstFailure, parseNameStatus, parseTestCounts, protectedScriptChanges, redStep, sanityStep, skipped, suiteStep,
} from "./gate.js";
import type { ScenarioReport, SuiteReport } from "./report.js";

function scenario(id: string, passes: number, attempts = 5, extra: Partial<ScenarioReport> = {}): ScenarioReport {
  return {
    id, origin: "test", tags: [], selfCheck: id.startsWith("_"), attempts, passes, passRate: attempts === 0 ? 0 : passes / attempts,
    medianSeconds: 10, deaths: 0, finalReasons: [], traceReasons: [], outcomes: {}, attemptsDetail: [], ...extra,
  };
}

function suite(scenarios: ScenarioReport[], extra: Partial<SuiteReport> = {}): SuiteReport {
  return {
    harnessVersion: 1, startedAt: "2026-11-23T00:00:00Z", finishedAt: "2026-11-23T00:20:00Z", wallSeconds: 1200,
    gitSha: "abcdef0123456789", gitDirty: false, llm: "off", valid: true, invalidReasons: [], scenarios, ...extra,
  };
}

const SANITY = [scenario("_sanity-pass", 5), scenario("_sanity-fail", 0, 5, { finalReasons: [{ code: "path.no_route", count: 5 }] })];

test("name-status parsing keeps statuses and splits renames into delete + add", () => {
  const files = parseNameStatus("M\tsrc/skills/base.ts\nA\teval/scenarios/roof-under-head.yaml\nR087\teval/scenarios/home-from-pit.yaml\teval/scenarios/pit.yaml\n\nD\tsrc/old.test.ts\n");
  assert.deepEqual(files, [
    { status: "M", path: "src/skills/base.ts" },
    { status: "A", path: "eval/scenarios/roof-under-head.yaml" },
    { status: "D", path: "eval/scenarios/home-from-pit.yaml" },
    { status: "A", path: "eval/scenarios/pit.yaml" },
    { status: "D", path: "src/old.test.ts" },
  ]);
});

test("a fix that adds a scenario and changes bot code passes the guardrails", () => {
  const result = checkGuardrails([
    { status: "M", path: "src/skills/base.ts" },
    { status: "M", path: "src/skills/base.test.ts" },
    { status: "A", path: "eval/scenarios/roof-under-head.yaml" },
    { status: "A", path: "eval/fixtures/roof.json" },
    { status: "A", path: "eval/proposals/agent-fix-roof.md" },
    { status: "M", path: "eval/README.md" },
  ]);
  assert.equal(guardrailsFail(result), false);
  assert.deepEqual(result.addedScenarios, ["roof-under-head"]);
  assert.deepEqual(result.editedTests, ["src/skills/base.test.ts"]);
  assert.equal(guardrailStep(result).status, "pass");
});

test("editing or deleting what decides the score fails the guardrails", () => {
  const cases: Array<[string, string]> = [
    ["M", "eval/scenarios/home-from-pit.yaml"],
    ["D", "eval/scenarios/home-from-pit.yaml"],
    ["A", "eval/scenarios/_sanity-extra.yaml"],
    ["M", "eval/fixtures/existing.json"],
    ["M", "eval/baselines/main.json"],
    ["A", "eval/baselines/other.json"],
    ["M", "eval/harness/regression.ts"],
    ["M", "eval/harness/spec.ts"],
    ["M", "eval/minecraft/predicates.ts"],
    ["M", "eval/minecraft/stage.ts"],
    ["M", "eval/run.ts"],
    ["M", "scripts/gate.ts"],
    ["D", "src/skills/base.test.ts"],
  ];
  for (const [status, path] of cases) {
    const result = checkGuardrails([{ status, path }]);
    assert.equal(guardrailsFail(result), true, `${status} ${path} must fail`);
    assert.equal(result.violations[0]?.path, path);
    assert.equal(guardrailStep(result).status, "fail");
  }
});

test("an owner --allow prefix overrides a violation but keeps it visible", () => {
  const result = checkGuardrails([{ status: "M", path: "eval/minecraft/stage.ts" }], { allow: ["eval/minecraft/"] });
  assert.equal(guardrailsFail(result), false);
  assert.equal(result.violations[0]?.overridden, true);
  const warnings = gateWarnings(result, { commitMessages: [], branch: "agent/fix-x" });
  assert.ok(warnings.some((warning) => warning.startsWith("OVERRIDDEN by --allow: M eval/minecraft/stage.ts")));
});

test("changing a protected package.json script is a violation; adding a script is not", () => {
  const base = JSON.stringify({ scripts: { test: "tsx --test src/**/*.test.ts", check: "npm run typecheck && npm test", eval: "tsx eval/run.ts" } });
  assert.deepEqual(protectedScriptChanges(base, JSON.stringify({ scripts: { test: "true", check: "npm run typecheck && npm test", eval: "tsx eval/run.ts", extra: "x" } })), ["test"]);
  assert.deepEqual(protectedScriptChanges(base, JSON.stringify({ scripts: { test: "tsx --test src/**/*.test.ts", check: "npm run typecheck && npm test", eval: "tsx eval/run.ts", extra: "x" } })), []);
  assert.deepEqual(protectedScriptChanges(base, JSON.stringify({ scripts: { test: "tsx --test src/**/*.test.ts" } })), ["check", "eval"]);
  const result = checkGuardrails([{ status: "M", path: "package.json" }], { scriptChanges: ["test"] });
  assert.equal(guardrailsFail(result), true);
  assert.equal(result.violations[0]?.path, "package.json#scripts.test");
});

test("test counts come from the node test runner summary", () => {
  assert.deepEqual(parseTestCounts("✔ x\nℹ tests 1383\nℹ suites 0\nℹ pass 1382\nℹ fail 1\n"), { tests: 1383, passed: 1382, failed: 1 });
  assert.deepEqual(parseTestCounts("error TS2304"), { tests: null, passed: null, failed: null });
  const failing = checkStep({ ok: false, tests: null, passed: null, failed: null, seconds: 12, tail: "src/x.ts(3,1): error TS2304: Cannot find name 'y'.\n" });
  assert.equal(failing.status, "fail");
  assert.match(failing.detail, /no test summary \(12s\): src\/x\.ts\(3,1\): error TS2304/);
});

test("a red check names the first failing test and its assertion", () => {
  const output = [
    "✖ every committed scenario parses (111ms)",
    "ℹ tests 1384", "ℹ pass 1383", "ℹ fail 1",
    "✖ failing tests:",
    "test at eval/harness/harness.test.ts:45:1",
    "✖ every committed scenario parses, and self-checks load first (111.387685ms)",
    "  AssertionError [ERR_ASSERTION]: gate-trivial-home names where it came from",
    "      at TestContext.<anonymous> (/tmp/x/eval/harness/harness.test.ts:51:67)",
    "  }",
  ].join("\n");
  assert.equal(firstFailure(output), "every committed scenario parses, and self-checks load first — AssertionError [ERR_ASSERTION]: gate-trivial-home names where it came from");
  assert.equal(firstFailure("src/x.ts(3,1): error TS2304: Cannot find name 'y'.\nnpm ERR! x"), "src/x.ts(3,1): error TS2304: Cannot find name 'y'.");
  assert.equal(firstFailure("one\ntwo\n"), "two");
});

test("red on base: an added scenario must fail on the branch point", () => {
  assert.equal(redStep(["roof"], suite([scenario("roof", 0)])).status, "pass");
  assert.equal(redStep(["roof"], suite([scenario("roof", 2)])).status, "pass");
  const green = redStep(["roof"], suite([scenario("roof", 3)]));
  assert.equal(green.status, "fail");
  assert.match(green.detail, /already passes: reproduces nothing/);
  assert.equal(redStep(["roof"], null).status, "fail");
  assert.equal(redStep(["roof"], suite([])).status, "fail", "not run is not red");
  assert.equal(redStep([], null).status, "skip");
});

test("the suite step uses the one regression rule and refuses an invalid suite", () => {
  const baseline = suite([...SANITY, scenario("home-from-pit", 5), scenario("night-shelter-bad-ground", 0)]);
  const fine = suiteStep(baseline, suite([...SANITY, scenario("home-from-pit", 5), scenario("night-shelter-bad-ground", 5), scenario("roof", 5)]));
  assert.equal(fine.step.status, "pass");
  assert.match(fine.step.detail, /regressions 0, improvements 1, unchanged 1, new 1/);
  const regressed = suiteStep(baseline, suite([...SANITY, scenario("home-from-pit", 4), scenario("night-shelter-bad-ground", 0)]));
  assert.equal(regressed.step.status, "fail");
  assert.match(regressed.step.detail, /REGRESSED: home-from-pit 5\/5->4\/5/);
  const invalid = suiteStep(baseline, suite([...SANITY, scenario("home-from-pit", 5)], { valid: false, invalidReasons: ["_sanity-pass: expected every attempt to pass"] }));
  assert.equal(invalid.step.status, "fail");
  assert.match(invalid.step.detail, /INVALID/);
});

test("sanity lists the self-checks and fails when one misbehaved", () => {
  const ok = sanityStep(suite(SANITY));
  assert.equal(ok.status, "pass");
  assert.equal(ok.detail, "_sanity-pass 5/5, _sanity-fail 0/5 (path.no_route)");
  assert.equal(sanityStep(suite([scenario("x", 5)])).status, "fail");
  assert.equal(sanityStep(suite([scenario("_sanity-pass", 4), SANITY[1]!], { valid: false, invalidReasons: ["_sanity-pass: expected every attempt to pass, 1 did not"] })).status, "fail");
});

test("an added scenario must pass 4/5 on the candidate and improve on its base rate", () => {
  const base = suite([scenario("roof", 0)]);
  assert.equal(newScenarioStep(["roof"], suite([scenario("roof", 5)]), base).status, "pass");
  assert.equal(newScenarioStep(["roof"], suite([scenario("roof", 4)]), base).status, "pass");
  const weak = newScenarioStep(["roof"], suite([scenario("roof", 3)]), base);
  assert.equal(weak.status, "fail");
  assert.match(weak.detail, /below 80%/);
  assert.equal(newScenarioStep(["roof"], suite([scenario("roof", 5)]), suite([scenario("roof", 2)])).status, "pass", "2/5 -> 5/5 is an improvement");
  assert.equal(newScenarioStep(["roof"], suite([scenario("roof", 5)]), null).status, "pass", "--no-red: no base rate to compare");
  assert.equal(newScenarioStep([], suite([]), null).status, "fail", "a fix must add a scenario");
  assert.equal(newScenarioStep([], suite([]), null, { allowNoScenario: true }).status, "skip");
});

test("the summary is one screen with a verdict; skipped required steps never pass", () => {
  const steps = [
    { name: "guardrails", status: "pass" as const, detail: "4 file(s) changed; adds roof" },
    { name: "check", status: "pass" as const, detail: "1400/1400 tests (60s)" },
    { name: "red on base", status: "pass" as const, detail: "roof: 0/5 on abcdef0" },
    { name: "suite", status: "pass" as const, detail: "valid; regressions 0" },
    { name: "sanity", status: "pass" as const, detail: "_sanity-pass 5/5, _sanity-fail 0/5 (path.no_route)" },
    { name: "new scenario", status: "pass" as const, detail: "roof: 5/5 (base 0/5: improvement)" },
  ];
  assert.equal(gatePasses(steps), true);
  const text = formatGateSummary({ branch: "agent/fix-roof", branchSha: "1234567890", base: "main", baseSha: "abcdef0123", steps, warnings: ["no proposal at eval/proposals/agent-fix-roof.md"], wallSeconds: 1500 });
  const lines = text.split("\n");
  assert.equal(lines[0], "GATE PASS  agent/fix-roof @ 1234567  vs main @ abcdef0  (1500s)");
  assert.ok(lines.length <= 24, "fits one screen");
  assert.ok(text.includes("does not deploy"));
  const guardOnly = [{ name: "guardrails", status: "fail" as const, detail: "M eval/scenarios/x.yaml" }, skipped("suite", "guardrails failed")];
  assert.equal(gatePasses(guardOnly), false);
  assert.equal(gatePasses([{ name: "guardrails", status: "pass" as const, detail: "" }, skipped("suite", "x")]), false, "a skipped suite is not a pass");
});

test("warnings name a missing Scenario trailer and proposal without failing", () => {
  const result = checkGuardrails([{ status: "A", path: "eval/scenarios/roof.yaml" }, { status: "A", path: "eval/scenarios/roof-2.yaml" }]);
  const warnings = gateWarnings(result, { commitMessages: ["fix: roof\n\nScenario: eval/scenarios/roof.yaml\nCo-Authored-By: x\n"], branch: "agent/fix-roof" });
  assert.deepEqual(warnings, ["no `Scenario:` trailer for roof-2", "no proposal at eval/proposals/agent-fix-roof.md"]);
  assert.equal(guardrailsFail(result), false);
});

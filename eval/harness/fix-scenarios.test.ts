import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain ESM script without type declarations
import { checkCommit } from "../../scripts/check-fix-scenarios.mjs";

type Commit = { sha: string; subject: string; body: string; files: string[] };
const check = checkCommit as (commit: Commit, exists: (path: string) => boolean) => string[];
const commit = (subject: string, body: string, files: string[]): Commit => ({ sha: "abcdef0123", subject, body, files });
const exists = (path: string): boolean => path === "eval/scenarios/home-from-pit.yaml";

test("a behavior fix needs a Scenario or Eval-Exempt trailer", () => {
  const problems = check(commit("fix: climb out of the pit", "Body.\n", ["src/minecraft/movement.ts"]), exists);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /neither a 'Scenario/);
});

test("a named scenario that exists, or an exemption, passes", () => {
  assert.deepEqual(check(commit("fix(movement): climb out", "x\n\nScenario: eval/scenarios/home-from-pit.yaml\n", ["src/minecraft/movement.ts"]), exists), []);
  assert.deepEqual(check(commit("fix: tidy a log line", "Eval-Exempt: log wording only\n", ["src/agent/scheduler.ts"]), exists), []);
});

test("a Scenario trailer naming a missing or foreign file is a problem", () => {
  assert.equal(check(commit("fix: x", "Scenario: eval/scenarios/nope.yaml\n", ["src/skills/base.ts"]), exists).length, 1);
  assert.equal(check(commit("fix: x", "Scenario: docs/readme.md\n", ["src/skills/base.ts"]), exists).length, 1);
});

test("only behavior fixes are checked", () => {
  assert.deepEqual(check(commit("feat: new skill", "", ["src/skills/new.ts"]), exists), [], "not a fix");
  assert.deepEqual(check(commit("fix: viewer layout", "", ["src/dashboard/server.ts"]), exists), [], "not a behavior path");
  assert.deepEqual(check(commit("fix: tests only", "", ["src/minecraft/movement.test.ts"]), exists), [], "tests alone change no behavior");
});

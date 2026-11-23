import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isReasonCode } from "../trace/reasons.js";
import { travelReason } from "../minecraft/movement.js";
import { classifyFailureText, EXTRA_ERROR_REASONS, reasonForErrorCode, reasonForResult, SKILL_ERROR_REASONS, withTravel } from "./reasons.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".fixture.ts") ? [path] : [];
  });
}

test("every SkillErrorCode maps to a catalogued reason", () => {
  const library = readFileSync(join(SRC, "skills/skill-library.ts"), "utf8");
  const union = library.slice(library.indexOf("export type SkillErrorCode"), library.indexOf(";", library.indexOf("export type SkillErrorCode")));
  const members = [...union.matchAll(/\|\s*"([A-Z_]+)"/g)].map((m) => m[1]!);
  assert.ok(members.length >= 25, "parsed the SkillErrorCode union");
  assert.deepEqual(Object.keys(SKILL_ERROR_REASONS).sort(), [...members].sort());
  for (const code of [...Object.values(SKILL_ERROR_REASONS), ...Object.values(EXTRA_ERROR_REASONS)]) assert.ok(isReasonCode(code), code);
});

test("every errorCode literal in the codebase has a reason", () => {
  const unmapped = new Set<string>();
  for (const file of sourceFiles(SRC)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/errorCode: "([A-Z_]+)"|this\.fail\([^,]+, "([A-Z_]+)"/g)) {
      const code = match[1] ?? match[2]!;
      if (reasonForErrorCode(code) === null) unmapped.add(`${relative(SRC, file)}: ${code}`);
    }
  }
  assert.deepEqual([...unmapped], []);
});

/**
 * Failure literals that settle a task without any errorCode or reason. The
 * scanner finds the object literal around each `status: "failed"|"blocked"`
 * and requires one of the two. This is a ratchet: the allowance per file may
 * only go down. (All sites were classified when the trace layer landed.)
 */
const UNCLASSIFIED_ALLOWANCE: Record<string, number> = {};

function enclosingObject(text: string, index: number): string {
  let depth = 0, start = index;
  for (; start >= 0; start--) {
    const c = text[start];
    if (c === "}") depth++;
    else if (c === "{") { if (depth === 0) break; depth--; }
  }
  depth = 0;
  let end = index;
  for (; end < text.length; end++) {
    const c = text[end];
    if (c === "{") depth++;
    else if (c === "}") { if (depth === 0) break; depth--; }
  }
  return text.slice(start, end + 1);
}

test("every failed or blocked skill result carries an errorCode or reason", () => {
  const files = [
    ...readdirSync(join(SRC, "skills")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => join(SRC, "skills", f)),
    join(SRC, "agent/task-dispatcher.ts"),
  ];
  const offenders: Record<string, number[]> = {};
  let sites = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/status: "(failed|blocked)"(?!;)/g)) {
      sites++;
      if (/errorCode|\breason\s*[:,}]/.test(enclosingObject(text, match.index!))) continue;
      (offenders[relative(SRC, file)] ??= []).push(text.slice(0, match.index).split("\n").length);
    }
  }
  assert.ok(sites > 100, `scanned ${sites} sites`);
  for (const [file, lines] of Object.entries(offenders)) {
    assert.ok(lines.length <= (UNCLASSIFIED_ALLOWANCE[file] ?? 0), `${file} has unclassified failure results at lines ${lines.join(", ")}`);
  }
});

test("every failed trip built in movement.ts names its reason", () => {
  const text = readFileSync(join(SRC, "minecraft/movement.ts"), "utf8");
  const missing: number[] = [];
  let sites = 0;
  for (const match of text.matchAll(/status: "failed"(?: as const)?,/g)) {
    sites++;
    if (!/reason:/.test(enclosingObject(text, match.index!))) missing.push(text.slice(0, match.index).split("\n").length);
  }
  // Rejected pathfinder gotos go through pathfinderFailure, which classifies.
  assert.doesNotMatch(text, /\(err: unknown\) => \(\{ status: "failed"/);
  assert.ok(sites >= 9, `scanned ${sites} sites`);
  assert.deepEqual(missing, []);
});

test("a failed trip carries its movement cause through to the skill result", () => {
  const base = { ok: false, status: "failed" as const, errorCode: "PATH_UNREACHABLE", message: "could not return home: failed", retryable: true };
  const result = withTravel(base, { status: "failed", error: "Error: NoPath: No path to the goal!", reason: "path.no_route" });
  assert.equal(result.message, "could not return home: failed", "the human message is unchanged");
  assert.deepEqual(reasonForResult(result), {
    code: "path.no_route",
    detail: { travelStatus: "failed", error: "Error: NoPath: No path to the goal!", errorCode: "PATH_UNREACHABLE" },
  });
  // Without a recorded reason, the error text is classified.
  assert.equal(travelReason({ status: "failed", error: "pathfinder stalled without progress" })!.code, "path.stalled");
  assert.equal(travelReason({ status: "failed", error: "no supported route into home; entrance needs repair" })!.code, "path.entrance_blocked");
  assert.equal(travelReason({ status: "timed_out" })!.code, "path.timeout");
  assert.equal(travelReason({ status: "arrived" }), null);
  assert.equal(withTravel(base, { status: "arrived" }), base);
});

test("results map to reasons by explicit reason, then errorCode, then unclassified", () => {
  assert.equal(reasonForResult({ ok: true, status: "completed" }), null);
  assert.deepEqual(reasonForResult({ ok: false, status: "blocked", errorCode: "LAVA_HAZARD" }), { code: "hazard.lava", detail: { errorCode: "LAVA_HAZARD" } });
  assert.deepEqual(reasonForResult({ ok: false, status: "failed", errorCode: "NOT_READY", reason: "interrupt.abandoned" }), { code: "interrupt.abandoned", detail: { errorCode: "NOT_READY" } });
  assert.deepEqual(reasonForResult({ ok: false, status: "failed", message: "?" }), { code: "unclassified" });
  assert.equal(reasonForResult({ ok: false, status: "failed", errorCode: "SOMETHING_NEW" })!.code, "unclassified");
});

test("bootstrap prose is classified coarsely", () => {
  assert.equal(classifyFailureText("Need 1 stone pickaxe; missing 1 oak log (only 0/1 oak logs found nearby)"), "resource.insufficient");
  assert.equal(classifyFailureText("could not reach home: failed"), "path.unreachable");
  assert.equal(classifyFailureText("no sheep found nearby"), "target.not_found");
  assert.equal(classifyFailureText("stage timed out after 600000ms"), "task.timeout");
  assert.equal(classifyFailureText("the moon is wrong"), "unclassified");
});

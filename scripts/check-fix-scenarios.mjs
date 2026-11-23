#!/usr/bin/env node
/**
 * Every bug fix to the bot's behavior names the scenario that proves it.
 *
 * A `fix:` / `fix(...)` commit that touches `src/skills/`, `src/minecraft/` or
 * `src/agent/` must carry one of these trailers (see CONTRIBUTING.md):
 *
 *   Scenario: eval/scenarios/<id>.yaml
 *   Eval-Exempt: <one-line reason>
 *
 *   node scripts/check-fix-scenarios.mjs [<range>] [--strict]
 *
 * The default range is `origin/main..HEAD`, or the last commit when there is
 * no `origin/main`. Without `--strict` problems are printed as warnings and
 * the exit code is 0 (how `npm run check` runs it until the owner makes it
 * fatal); with `--strict` any problem exits 1.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Paths whose fixes change what the bot does in the world. */
export const BEHAVIOR_PATHS = ["src/skills/", "src/minecraft/", "src/agent/"];

const FIX_SUBJECT = /^fix(\([^)]*\))?!?:/;
const SCENARIO_TRAILER = /^Scenario:\s*(\S+)\s*$/im;
const EXEMPT_TRAILER = /^Eval-Exempt:\s*(\S.*)$/im;

/**
 * Problems with one commit, or [] when it is fine.
 * @param {{ sha: string, subject: string, body: string, files: string[] }} commit
 * @param {(path: string) => boolean} scenarioExists whether a scenario file exists (at the commit or now)
 * @returns {string[]}
 */
export function checkCommit(commit, scenarioExists) {
  if (!FIX_SUBJECT.test(commit.subject)) return [];
  const behavioral = commit.files.filter((file) => !/\.test\.[cm]?[jt]s$/.test(file) && BEHAVIOR_PATHS.some((prefix) => file.startsWith(prefix)));
  if (behavioral.length === 0) return [];
  const short = `${commit.sha.slice(0, 7)} ${commit.subject}`;
  const scenarios = [...commit.body.matchAll(new RegExp(SCENARIO_TRAILER.source, "gim"))].map((match) => match[1]);
  if (scenarios.length > 0) {
    return scenarios
      .filter((path) => !/^eval\/scenarios\/[^/]+\.ya?ml$/.test(path) || !scenarioExists(path))
      .map((path) => `${short}: Scenario trailer names '${path}', which is not a file in eval/scenarios/`);
  }
  if (EXEMPT_TRAILER.test(commit.body)) return [];
  return [`${short}: a behavior fix with neither a 'Scenario: eval/scenarios/<id>.yaml' nor an 'Eval-Exempt: <reason>' trailer`];
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function defaultRange() {
  try {
    git(["rev-parse", "--verify", "--quiet", "origin/main"]);
    return "origin/main..HEAD";
  } catch {
    return "HEAD~1..HEAD";
  }
}

function commitsIn(range) {
  const shas = git(["rev-list", "--no-merges", range]).split("\n").filter(Boolean);
  return shas.map((sha) => ({
    sha,
    subject: git(["show", "-s", "--format=%s", sha]).trim(),
    body: git(["show", "-s", "--format=%b", sha]),
    files: git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]).split("\n").filter(Boolean),
  }));
}

function existsAt(sha, path) {
  try {
    git(["cat-file", "-e", `${sha}:${path}`]);
    return true;
  } catch {
    try {
      git(["cat-file", "-e", `HEAD:${path}`]);
      return true;
    } catch {
      return false;
    }
  }
}

function main(argv) {
  const strict = argv.includes("--strict");
  const range = argv.find((arg) => !arg.startsWith("--")) ?? defaultRange();
  let commits;
  try {
    commits = commitsIn(range);
  } catch {
    console.warn(`check-fix-scenarios: cannot read range '${range}'; skipped`);
    return strict ? 1 : 0;
  }
  const problems = commits.flatMap((commit) => checkCommit(commit, (path) => existsAt(commit.sha, path)));
  for (const problem of problems) console.warn(`check-fix-scenarios: ${strict ? "error" : "warning"}: ${problem}`);
  if (problems.length === 0) console.log(`check-fix-scenarios: ${commits.length} commit(s) in ${range} ok`);
  return strict && problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main(process.argv.slice(2));

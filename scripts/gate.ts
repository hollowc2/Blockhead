import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import type { SuiteReport } from "../eval/harness/report.js";
import {
  checkGuardrails, checkStep, formatGateSummary, gatePasses, gateWarnings, guardrailStep, guardrailsFail,
  newScenarioStep, parseNameStatus, parseTestCounts, protectedScriptChanges, redStep, sanityStep, skipped, suiteStep,
  type GateStep,
} from "../eval/harness/gate.js";

/**
 * `npm run gate -- <branch> [options]`: decide whether a candidate fix
 * branch is eligible to merge (P5c; the rules live in eval/harness/gate.ts).
 *
 *   --base <ref>          what the branch is judged against (default main)
 *   --port <n>            EVAL_PORT for the suite runs (default $EVAL_PORT or 25599)
 *   --repeat <n>          override every scenario's repeat (default: the scenarios' own)
 *   --allow <prefix>      owner override: a guardrail violation under this path
 *                         prefix is reported but no longer fails (repeatable)
 *   --allow-no-scenario   do not require an added scenario
 *   --no-red              skip running the added scenarios on the base
 *   --keep-going          run every step even after one fails
 *   --keep-worktrees      leave the temporary worktrees for inspection
 *
 * Steps, failing fast: guardrails (no worktree, no suite) -> `npm run check`
 * -> added scenarios on the base (must fail) -> full suite vs the committed
 * baseline -> added scenarios pass on the candidate. The branch is checked
 * out in a temporary worktree; the source checkout is never modified.
 * Exit codes: 0 pass, 1 fail, 3 gate error. Passing never deploys.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Worktree { dir: string; sha: string }

const worktrees: Worktree[] = [];
let keepWorktrees = false;

function git(args: string[], cwd = ROOT): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** A detached worktree of `sha` with the source checkout's node_modules and server jar linked in. */
function addWorktree(sha: string, label: string): Worktree {
  const parent = join(tmpdir(), "blockhead-gate");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, `${label}-`));
  rmSync(dir, { recursive: true });
  git(["worktree", "add", "--detach", dir, sha]);
  const worktree = { dir, sha };
  worktrees.push(worktree);
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  const jar = join(ROOT, "eval", ".cache", "server-1.21.4.jar");
  if (existsSync(jar)) {
    mkdirSync(join(dir, "eval", ".cache"), { recursive: true });
    symlinkSync(jar, join(dir, "eval", ".cache", "server-1.21.4.jar"));
  }
  return worktree;
}

function removeWorktrees(): void {
  for (const worktree of worktrees.splice(0)) {
    if (keepWorktrees) { console.error(`gate: kept worktree ${worktree.dir}`); continue; }
    try { git(["worktree", "remove", "--force", worktree.dir]); } catch { rmSync(worktree.dir, { recursive: true, force: true }); }
  }
  if (!keepWorktrees) { try { git(["worktree", "prune"]); } catch { /* best effort */ } }
}

/** Run a command, streaming its output with a prefix, and return all of it. */
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, prefix: string): Promise<{ code: number; output: string; seconds: number }> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString();
      output += text;
      for (const line of text.split("\n")) if (line.trim() !== "") process.stderr.write(`${prefix} ${line}\n`);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output, seconds: Math.round((Date.now() - started) / 1000) }));
    child.on("error", (error) => resolvePromise({ code: 1, output: `${output}\n${String(error)}`, seconds: Math.round((Date.now() - started) / 1000) }));
  });
}

/** The report a suite run wrote (`report: <path> (<n>s)` on stdout), or null. */
function readReport(output: string): SuiteReport | null {
  const match = /^report: (\S+) \(\d+s\)$/m.exec(output);
  if (match === null) return null;
  try { return JSON.parse(readFileSync(match[1]!, "utf8")) as SuiteReport; } catch { return null; }
}

function evalArgs(extra: string[], repeat: string | undefined): string[] {
  return ["tsx", "eval/run.ts", ...extra, ...(repeat === undefined ? [] : ["--repeat", repeat])];
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", default: "main" },
      port: { type: "string" },
      repeat: { type: "string" },
      allow: { type: "string", multiple: true },
      "allow-no-scenario": { type: "boolean", default: false },
      "no-red": { type: "boolean", default: false },
      "keep-going": { type: "boolean", default: false },
      "keep-worktrees": { type: "boolean", default: false },
    },
  });
  const branch = positionals[0];
  if (branch === undefined || positionals.length !== 1) throw new Error("usage: npm run gate -- <branch> [--base main] [--port n] [--repeat n] [--allow prefix] [--allow-no-scenario] [--no-red] [--keep-going] [--keep-worktrees]");
  keepWorktrees = values["keep-worktrees"]!;
  const started = Date.now();
  const branchSha = git(["rev-parse", "--verify", `${branch}^{commit}`]);
  const baseRef = values.base!;
  const baseSha = git(["merge-base", branchSha, git(["rev-parse", "--verify", `${baseRef}^{commit}`])]);
  const env: NodeJS.ProcessEnv = { ...process.env, EVAL_PORT: values.port ?? process.env.EVAL_PORT ?? "25599" };
  const keepGoing = values["keep-going"]!;
  const steps: GateStep[] = [];
  const failed = (): boolean => !keepGoing && steps.some((step) => step.status === "fail");

  // 1. Guardrails, straight from git: nothing is checked out or run first.
  const files = parseNameStatus(git(["diff", "--name-status", "--no-renames", `${baseSha}..${branchSha}`]));
  const scriptChanges = files.some((file) => file.path === "package.json")
    ? protectedScriptChanges(git(["show", `${baseSha}:package.json`]), git(["show", `${branchSha}:package.json`]))
    : [];
  const guardrails = checkGuardrails(files, { scriptChanges, allow: values.allow ?? [] });
  steps.push(guardrailStep(guardrails));
  const commitMessages = git(["log", "--format=%B%x00", `${baseSha}..${branchSha}`]).split("\0");
  const warnings = gateWarnings(guardrails, { commitMessages, branch });
  if (guardrailsFail(guardrails) && !keepGoing) {
    for (const name of ["check", "red on base", "suite", "sanity", "new scenario"]) steps.push(skipped(name, "guardrails failed"));
    return finish(branch, branchSha, baseRef, baseSha, steps, warnings, started);
  }

  const candidate = addWorktree(branchSha, "candidate");

  // 2. npm run check in the candidate.
  if (failed()) steps.push(skipped("check", "an earlier step failed"));
  else {
    const check = await run("npm", ["run", "check"], candidate.dir, env, "[check]");
    steps.push(checkStep({ ok: check.code === 0, ...parseTestCounts(check.output), seconds: check.seconds, tail: check.output.slice(-8000) }));
  }

  // 3. The added scenarios on the branch point must fail.
  const added = guardrails.addedScenarios;
  let baseReport: SuiteReport | null = null;
  if (values["no-red"]) steps.push(skipped("red on base", "--no-red"));
  else if (added.length === 0) steps.push(redStep(added, null));
  else if (failed()) steps.push(skipped("red on base", "an earlier step failed"));
  else {
    const base = addWorktree(baseSha, "base");
    // The base has never seen the new scenarios (or their fixtures): copy
    // them in from the candidate and run only them.
    const scenarioDir = join(base.dir, "eval", "gate-scenarios");
    mkdirSync(scenarioDir, { recursive: true });
    for (const id of added) cpSync(join(candidate.dir, "eval", "scenarios", `${id}.yaml`), join(scenarioDir, `${id}.yaml`));
    for (const file of guardrails.files.filter((entry) => entry.status === "A" && entry.path.startsWith("eval/fixtures/"))) {
      mkdirSync(dirname(join(base.dir, file.path)), { recursive: true });
      cpSync(join(candidate.dir, file.path), join(base.dir, file.path));
    }
    const red = await run("npx", evalArgs(["--dir", scenarioDir], values.repeat), base.dir, env, "[base]");
    baseReport = readReport(red.output);
    steps.push(redStep(added, baseReport));
  }

  // 4./5. The full suite in the candidate, against the baseline it carries
  // (the guardrails guarantee it is the base's).
  if (failed()) {
    for (const name of ["suite", "sanity", "new scenario"]) steps.push(skipped(name, "an earlier step failed"));
  } else {
    const suite = await run("npx", evalArgs([], values.repeat), candidate.dir, env, "[suite]");
    const report = readReport(suite.output);
    if (report !== null) {
      // The candidate worktree is removed afterwards; keep its suite report,
      // which is the new baseline if the owner merges the branch.
      const kept = join(ROOT, "eval", "reports", `suite-${branch.replace(/[^A-Za-z0-9._-]/g, "-")}-${branchSha.slice(0, 8)}.json`);
      mkdirSync(dirname(kept), { recursive: true });
      writeFileSync(kept, `${JSON.stringify(report, null, 2)}\n`);
      console.log(`gate: candidate suite report kept at ${kept}`);
    }
    const baselinePath = join(candidate.dir, "eval", "baselines", "main.json");
    if (report === null || !existsSync(baselinePath)) {
      steps.push({ name: "suite", status: "fail", detail: report === null ? `no report (exit ${suite.code}): ${suite.output.trim().split("\n").at(-1) ?? ""}` : "no committed baseline" });
      steps.push(skipped("sanity", "no suite report"), skipped("new scenario", "no suite report"));
    } else {
      const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as SuiteReport;
      steps.push(suiteStep(baseline, report).step, sanityStep(report), newScenarioStep(added, report, baseReport, { allowNoScenario: values["allow-no-scenario"]! }));
    }
  }
  return finish(branch, branchSha, baseRef, baseSha, steps, warnings, started);
}

function finish(branch: string, branchSha: string, base: string, baseSha: string, steps: GateStep[], warnings: string[], started: number): number {
  const summary = formatGateSummary({ branch, branchSha, base, baseSha, steps, warnings, wallSeconds: Math.round((Date.now() - started) / 1000) });
  const dir = join(ROOT, "eval", "reports");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  const out = join(dir, `gate-${branch.replace(/[^A-Za-z0-9._-]/g, "-")}-${stamp}`);
  writeFileSync(`${out}.txt`, `${summary}\n`);
  writeFileSync(`${out}.json`, `${JSON.stringify({ branch, branchSha, base, baseSha, pass: gatePasses(steps), steps, warnings }, null, 2)}\n`);
  console.log(`\n${summary}\n\nsummary: ${out}.txt`);
  return gatePasses(steps) ? 0 : 1;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { removeWorktrees(); process.exit(130); });

main().then((code) => { removeWorktrees(); process.exitCode = code; }, (error: unknown) => {
  removeWorktrees();
  console.error(`gate: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 3;
});

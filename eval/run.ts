import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { loadScenarios } from "./harness/spec.js";
import { runSuite } from "./harness/runner.js";
import { formatTable, type SuiteReport } from "./harness/report.js";
import { diffFails, diffReports, formatDiff } from "./harness/regression.js";
import type { Domain } from "./harness/domain.js";

/**
 * `npm run eval [-- options]`: run the scenario suite and write a report.
 *
 *   --scenario <id>      only these scenarios (repeatable, or comma-separated)
 *   --tag <tag>          only scenarios with this tag (repeatable)
 *   --repeat <n>         override every scenario's repeat count
 *   --baseline <file>    diff against a baseline; exit 1 on regression
 *   --write-baseline     also write the report to eval/baselines/main.json
 *   --keep-artifacts     keep each attempt's agent log and DB
 *
 * Exit codes: 0 ok, 1 regression against the baseline, 2 suite invalid
 * (a self-check misbehaved), 3 harness error.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string", multiple: true },
      tag: { type: "string", multiple: true },
      repeat: { type: "string" },
      baseline: { type: "string" },
      "write-baseline": { type: "boolean", default: false },
      "keep-artifacts": { type: "boolean", default: false },
      dir: { type: "string", default: join(ROOT, "eval", "scenarios") },
    },
  });
  const wanted = new Set((values.scenario ?? []).flatMap((value) => value.split(",")).filter(Boolean));
  const tags = new Set(values.tag ?? []);
  let scenarios = loadScenarios(values.dir!);
  if (wanted.size > 0) {
    const unknown = [...wanted].filter((id) => !scenarios.some((spec) => spec.id === id));
    if (unknown.length > 0) throw new Error(`unknown scenario(s): ${unknown.join(", ")}`);
    scenarios = scenarios.filter((spec) => wanted.has(spec.id));
  }
  if (tags.size > 0) scenarios = scenarios.filter((spec) => spec.tags.some((tag) => tags.has(tag)) || spec.id.startsWith("_"));
  if (scenarios.length === 0) throw new Error("no scenarios selected");
  const repeat = values.repeat === undefined ? undefined : Number(values.repeat);
  if (repeat !== undefined && (!Number.isInteger(repeat) || repeat < 1)) throw new Error("--repeat must be a positive integer");

  const domains = new Set(scenarios.map((spec) => spec.domain));
  if (domains.size !== 1 || !domains.has("minecraft")) throw new Error(`unsupported domain(s): ${[...domains].join(", ")}`);
  const { minecraftDomain } = await import("./minecraft/domain.js");
  const domain: Domain = minecraftDomain({ root: ROOT });

  const git = gitState();
  const suiteId = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  const llmModes = [...new Set(scenarios.map((spec) => spec.llm))].join(",");
  const report = await runSuite({ domain, scenarios, repeat, suiteId, keepArtifacts: values["keep-artifacts"]!, git, llm: llmModes, log: (line) => console.log(line) });

  const reportsDir = join(ROOT, "eval", "reports");
  mkdirSync(reportsDir, { recursive: true });
  const out = join(reportsDir, `${suiteId}-${git.sha.slice(0, 8)}${git.dirty ? "-dirty" : ""}.json`);
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${formatTable(report)}\n\nreport: ${out} (${report.wallSeconds}s)`);
  if (values["write-baseline"]) {
    const baselinePath = join(ROOT, "eval", "baselines", "main.json");
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`baseline written: ${baselinePath}`);
  }

  if (!report.valid) return 2;
  if (values.baseline !== undefined) {
    const baseline = JSON.parse(readFileSync(values.baseline, "utf8")) as SuiteReport;
    const diff = diffReports(baseline, report);
    console.log(`\n${formatDiff(diff)}`);
    if (diffFails(diff)) return 1;
  }
  return 0;
}

function gitState(): { sha: string; dirty: boolean } {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: ROOT, encoding: "utf8" }).trim();
    return { sha, dirty: status !== "" };
  } catch {
    return { sha: "unknown", dirty: false };
  }
}

main().then((code) => { process.exitCode = code; }, (error: unknown) => {
  console.error(`eval: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 3;
});

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { loadScenarios, type CoreScenario } from "./harness/spec.js";
import { runSuite } from "./harness/runner.js";
import { claimRuleMet, formatMatrix, matrixRow, type MatrixConfig, type MatrixReport, type MatrixRow } from "./harness/matrix.js";
import type { Domain } from "./harness/domain.js";

/**
 * `npx tsx eval/matrix.ts --models <a.gguf,b.gguf,...> [options]`
 * (research sandbox P6): run the same scenarios once per model, plus the
 * references, and write one comparison.
 *
 *   --models <list>       GGUF paths; `path@ngl` sets GPU layers for that model
 *   --modes <list>        modes each model runs in (default: planner)
 *   --rails-models <list> models also run in rails mode (default: the first model)
 *   --tag <tag>           scenarios with this tag (default: planner)
 *   --scenario <id>       only these scenarios (repeatable)
 *   --repeat <n>          attempts per scenario (default: each scenario's own)
 *   --references <list>   off,oracle (default both): no model at all, and
 *                         each scenario's own scripted fixture as an oracle
 *   --llama-bin <path>    llama-server binary (default: the Vulkan build)
 *   --llm-port <n>        port for the model server (default 8090)
 *   --ctx <n>             context size (default 8192)
 *
 * One model server at a time, stopped after its runs. Game server ports
 * follow EVAL_PORT as for eval/run.ts.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_LLAMA = "/mnt/Models/llama.cpp/build-vulkan/bin/llama-server";

interface ModelSpec { path: string; ngl: number; name: string }

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      models: { type: "string", default: "" },
      modes: { type: "string", default: "planner" },
      "rails-models": { type: "string" },
      tag: { type: "string", default: "planner" },
      scenario: { type: "string", multiple: true },
      repeat: { type: "string" },
      references: { type: "string", default: "off,oracle" },
      "llama-bin": { type: "string", default: DEFAULT_LLAMA },
      "llm-port": { type: "string", default: "8090" },
      ctx: { type: "string", default: "8192" },
    },
  });
  const models: ModelSpec[] = values.models!.split(",").filter(Boolean).map(parseModel);
  const modes = values.modes!.split(",").filter(Boolean) as Array<"rails" | "planner">;
  for (const mode of modes) if (mode !== "rails" && mode !== "planner") throw new Error(`unknown mode ${mode}`);
  const railsModels = new Set((values["rails-models"] ?? models[0]?.path ?? "").split(",").filter(Boolean).map((entry) => parseModel(entry).path));
  const references = values.references!.split(",").filter(Boolean);
  const repeat = values.repeat === undefined ? undefined : Number(values.repeat);
  const llmPort = Number(values["llm-port"]);

  const wanted = new Set((values.scenario ?? []).flatMap((value) => value.split(",")).filter(Boolean));
  let scenarios = loadScenarios(join(ROOT, "eval", "scenarios")).filter((spec) => !spec.id.startsWith("_"));
  scenarios = wanted.size > 0 ? scenarios.filter((spec) => wanted.has(spec.id)) : scenarios.filter((spec) => spec.tags.includes(values.tag!));
  if (scenarios.length === 0) throw new Error("no scenarios selected");
  console.log(`matrix: ${scenarios.map((spec) => spec.id).join(", ")}`);

  const { minecraftDomain } = await import("./minecraft/domain.js");
  const domain: Domain = minecraftDomain({ root: ROOT });
  const git = gitState();
  const started = new Date();
  const stamp = started.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  const reportsDir = join(ROOT, "eval", "reports");
  mkdirSync(reportsDir, { recursive: true });
  const rows: MatrixRow[] = [];

  const run = async (config: MatrixConfig, selected: CoreScenario[]): Promise<void> => {
    if (selected.length === 0) { console.log(`skip ${config.label}: no scenarios apply`); return; }
    console.log(`\n=== ${config.label} ===`);
    const report = await runSuite({ domain, scenarios: selected, repeat, suiteId: `${stamp}-${rows.length}`, keepArtifacts: false, git, llm: config.label, log: (line) => console.log(line) });
    writeFileSync(join(reportsDir, `matrix-${stamp}-${slug(config.label)}.json`), `${JSON.stringify(report, null, 2)}\n`);
    rows.push(matrixRow(config, report));
    writeOut();
  };
  const writeOut = (): void => {
    const matrix: MatrixReport = { startedAt: started.toISOString(), finishedAt: new Date().toISOString(), gitSha: git.sha, gitDirty: git.dirty, repeat: repeat ?? null, rows };
    writeFileSync(join(reportsDir, `matrix-${stamp}.json`), `${JSON.stringify(matrix, null, 2)}\n`);
    const claim = claimRuleMet(matrix);
    writeFileSync(join(reportsDir, `matrix-${stamp}.md`), `${formatMatrix(matrix)}\n\nClaim rule: ${claim.met ? "met" : "not met"} (${claim.why}).\n`);
  };

  for (const reference of references) {
    for (const mode of modes) {
      if (reference === "off") await run({ label: `no model · ${mode}`, kind: "reference", model: null, mode }, scenarios.map((spec) => ({ ...spec, llm: "off", llm_mode: mode })));
      else if (reference === "oracle") await run({ label: `scripted oracle · ${mode}`, kind: "reference", model: null, mode }, scenarios.filter((spec) => spec.llm.startsWith("scripted:")).map((spec) => ({ ...spec, llm_mode: mode })));
      else throw new Error(`unknown reference ${reference}`);
    }
  }

  for (const model of models) {
    const server = await startModelServer(values["llama-bin"]!, model, llmPort, Number(values.ctx), reportsDir, stamp);
    process.env.EVAL_LLM_URL = `http://127.0.0.1:${llmPort}`;
    try {
      const modelModes = [...modes, ...(railsModels.has(model.path) && !modes.includes("rails") ? ["rails" as const] : [])];
      for (const mode of modelModes) await run({ label: `${model.name} · ${mode}`, kind: "model", model: model.name, mode }, scenarios.map((spec) => ({ ...spec, llm: "live", llm_mode: mode })));
    } finally {
      await stopModelServer(server);
    }
  }

  writeOut();
  const matrix: MatrixReport = { startedAt: started.toISOString(), finishedAt: new Date().toISOString(), gitSha: git.sha, gitDirty: git.dirty, repeat: repeat ?? null, rows };
  console.log(`\n${formatMatrix(matrix)}\n\nClaim rule: ${claimRuleMet(matrix).met ? "met" : "not met"} (${claimRuleMet(matrix).why}).\nreport: ${join(reportsDir, `matrix-${stamp}.json`)}`);
  return 0;
}

function parseModel(entry: string): ModelSpec {
  const at = entry.lastIndexOf("@");
  const path = at > 0 ? entry.slice(0, at) : entry;
  const ngl = at > 0 ? Number(entry.slice(at + 1)) : 99;
  if (!Number.isInteger(ngl) || ngl < 0) throw new Error(`bad GPU layer count in ${entry}`);
  return { path, ngl, name: basename(path).replace(/\.gguf$/, "") };
}

const children = new Set<ChildProcess>();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => { for (const child of children) child.kill("SIGKILL"); process.exit(130); });
}
process.on("exit", () => { for (const child of children) child.kill("SIGKILL"); });

async function startModelServer(bin: string, model: ModelSpec, port: number, ctx: number, logDir: string, stamp: string): Promise<ChildProcess> {
  if (await portOpen(port)) throw new Error(`port ${port} is already in use; stop whatever serves it first`);
  const log = createWriteStream(join(logDir, `matrix-${stamp}-llama-${slug(model.name)}.log`));
  // A local llama.cpp build keeps its shared libraries beside the binary
  // without an RPATH; look there first.
  const libraryPath = [dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const child = spawn(bin, ["-m", model.path, "--host", "127.0.0.1", "--port", String(port), "-c", String(ctx), "-ngl", String(model.ngl), "--jinja"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LD_LIBRARY_PATH: libraryPath } });
  children.add(child);
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const deadline = Date.now() + 300_000;
  console.log(`starting ${model.name} (ngl ${model.ngl}) on :${port}`);
  for (;;) {
    if (child.exitCode !== null) throw new Error(`llama-server exited with ${child.exitCode} loading ${model.name}; see its log`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) break;
    } catch { /* still loading */ }
    if (Date.now() > deadline) { child.kill("SIGKILL"); throw new Error(`${model.name} did not become healthy within 300s`); }
    await new Promise((done) => setTimeout(done, 2000));
  }
  console.log(`${model.name} ready`);
  return child;
}

async function stopModelServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) { children.delete(child); return; }
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await exited;
  clearTimeout(timer);
  children.delete(child);
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("error", () => done(false));
  });
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "");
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
  console.error(`matrix: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 3;
});

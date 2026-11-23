import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunMetadata } from "./store.js";

/**
 * Run identity: one row per process start, so every span, task outcome and
 * later eval report can say which code, config and model produced it.
 */

/** Keys whose values never enter the config hash input verbatim. */
const SECRET_KEY = /token|secret|password|passwd|api[_-]?key|credential/i;

/**
 * The commit the running code came from. On Maia the code runs from the
 * runtime copy (its own .git, reset to the deployed commit) while the working
 * directory is the NFS checkout, so resolve from this file, not the cwd.
 */
export function codeGitSha(codeDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..")): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: codeDir, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

/** Stable sha256 of a config object with keys sorted and secret-like values removed. */
export function configHash(config: unknown): string {
  return createHash("sha256").update(stableJson(config)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${SECRET_KEY.test(k) ? "\"[redacted]\"" : stableJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function newRunMetadata(options: {
  config: unknown;
  worldKey: string | null;
  model: string | null;
  mode?: RunMetadata["mode"];
  now?: () => number;
  gitSha?: string;
}): RunMetadata {
  return {
    runId: randomUUID(),
    startedAt: new Date((options.now ?? Date.now)()).toISOString(),
    gitSha: options.gitSha ?? codeGitSha(),
    configHash: configHash(options.config),
    model: options.model,
    worldKey: options.worldKey,
    host: hostname(),
    mode: options.mode ?? "live",
  };
}

let modelListener: ((model: string) => void) | null = null;
let lastModel: string | null = null;

/** Where the served model id goes once known (index.ts updates the runs row). */
export function onRunModel(listener: ((model: string) => void) | null): void {
  modelListener = listener;
  lastModel = null;
}

/** Report the model id an LLM client observed; repeated ids are ignored. */
export function noteRunModel(model: string): void {
  if (model === lastModel) return;
  lastModel = model;
  try { modelListener?.(model); } catch { /* observation only */ }
}

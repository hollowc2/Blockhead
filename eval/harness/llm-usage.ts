import type { LlmUsage } from "./domain.js";

/**
 * Model use from an agent's trace (research sandbox P6), domain-neutral: it
 * reads the P1 span conventions only.
 *  - `llm` spans named `decide:<type>` are decisions (the background
 *    director's excepted); `attrs.invalidAttempts`
 *    counts answers a repair retry had to fix, and a failed decision carries
 *    `llm.invalid_decision` (still invalid after repairs) or another `llm.*`.
 *  - `llm` spans named `complete` carry server token counts when reported.
 *  - `step` spans named `plan:<outcome>` are finished plans (`attrs.recoveries`).
 */

export interface SpanRow {
  kind: string;
  name: string;
  status: string | null;
  reasonCode: string | null;
  startedAt: string | null;
  endedAt: string | null;
  attrs: string | null;
}

export function llmUsageFrom(rows: readonly SpanRow[]): LlmUsage {
  const usage: LlmUsage = { decisions: 0, repaired: 0, invalid: 0, failed: 0, latenciesMs: [], promptTokens: 0, completionTokens: 0, plans: {}, recoveries: 0 };
  for (const row of rows) {
    const attrs = parseAttrs(row.attrs);
    // The background director runs beside the work under test and competes
    // for the same model; its calls are not decisions about the scenario's
    // instruction, so they are left out.
    if (row.kind === "llm" && row.name === "decide:background_director") continue;
    if (row.kind === "llm" && row.name.startsWith("decide:")) {
      usage.decisions += 1;
      if (row.status === "ok") {
        if (Number(attrs.invalidAttempts ?? 0) > 0) usage.repaired += 1;
      } else if (row.reasonCode === "llm.invalid_decision") {
        usage.invalid += 1;
      } else {
        usage.failed += 1;
      }
      const ms = Date.parse(row.endedAt ?? "") - Date.parse(row.startedAt ?? "");
      if (Number.isFinite(ms) && ms >= 0) usage.latenciesMs.push(ms);
    } else if (row.kind === "llm" && row.name === "complete") {
      usage.promptTokens += numberOr0(attrs.promptTokens);
      usage.completionTokens += numberOr0(attrs.completionTokens);
    } else if (row.kind === "step" && row.name.startsWith("plan:")) {
      const outcome = row.name.slice("plan:".length);
      usage.plans[outcome] = (usage.plans[outcome] ?? 0) + 1;
      usage.recoveries += numberOr0(attrs.recoveries);
    }
  }
  return usage;
}

/** Sum several attempts' usage (latencies concatenated). */
export function mergeLlmUsage(all: ReadonlyArray<LlmUsage | undefined>): LlmUsage {
  const out: LlmUsage = { decisions: 0, repaired: 0, invalid: 0, failed: 0, latenciesMs: [], promptTokens: 0, completionTokens: 0, plans: {}, recoveries: 0 };
  for (const usage of all) {
    if (usage === undefined) continue;
    out.decisions += usage.decisions;
    out.repaired += usage.repaired;
    out.invalid += usage.invalid;
    out.failed += usage.failed;
    out.latenciesMs.push(...usage.latenciesMs);
    out.promptTokens += usage.promptTokens;
    out.completionTokens += usage.completionTokens;
    out.recoveries += usage.recoveries;
    for (const [outcome, count] of Object.entries(usage.plans)) out.plans[outcome] = (out.plans[outcome] ?? 0) + count;
  }
  return out;
}

/** Nearest-rank percentile (p in 0..100); null for no samples. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1]!;
}

function parseAttrs(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function numberOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

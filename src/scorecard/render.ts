import type { Scorecard } from "./core.js";

/** Short human summary of a scorecard; the JSON beside it is the record. */

const pct = (value: number | null): string => (value === null ? "–" : `${(value * 100).toFixed(1)}%`);
const secs = (msValue: number | null): string => (msValue === null ? "–" : msValue < 10_000 ? `${(msValue / 1000).toFixed(1)}s` : `${Math.round(msValue / 1000)}s`);
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}

/** `summary` adds domain bullet lines (e.g. Minecraft deaths) to the headline list. */
export function renderScorecard(card: Scorecard, options: { typeRows?: number; summary?: readonly string[] } = {}): string {
  const out: string[] = [];
  const { totals, idle, attempts, llm, trace } = card;
  out.push(`# Scorecard ${card.window.since.slice(0, 10)}${card.window.until.slice(0, 10) === nextDay(card.window.since) ? "" : ` → ${card.window.until.slice(0, 10)}`}`);
  out.push("");
  out.push(`Window \`${card.window.since}\` – \`${card.window.until}\`. Schema: ${card.schema.traceTables ? "trace tables present" : "no trace tables (pre-v21)"}, ${card.schema.reasonColumn ? "reason codes" : "legacy last_error clusters"}.`);
  out.push("");
  out.push(`- **Settled tasks:** ${totals.settled} (completed ${totals.completed}, failed ${totals.failed}, blocked ${totals.blocked}, cancelled ${totals.cancelled}); success ${pct(totals.successRate)}`);
  out.push(`- **Idle:** ${pct(idle.idleFraction)} of ${idle.observedHours.toFixed(1)} observed hours (busy ${idle.busyHours.toFixed(1)} h; method ${idle.method}${idle.longestGapMinutes === null ? "" : `; longest activity gap ${Math.round(idle.longestGapMinutes)} min`})`);
  out.push(`- **Attempts to success:** ${attempts.keysSucceeded}/${attempts.keys} work keys succeeded; per success median ${attempts.attemptsPerSuccess.median ?? "–"}, p90 ${attempts.attemptsPerSuccess.p90 ?? "–"}, max ${attempts.attemptsPerSuccess.max ?? "–"}`);
  out.push(`- **Model-originated tasks:** ${pct(llm.modelOriginatedShare)} (${Object.entries(llm.tasksBySource).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(", ")})`);
  for (const line of options.summary ?? []) out.push(`- ${line}`);
  out.push("");
  out.push("## Success by type × source");
  out.push("");
  out.push(table(["type", "source", "attempts", "done", "failed", "blocked", "success", "median", "p90"],
    card.byTypeSource.slice(0, options.typeRows ?? 15).map((r) => [r.type, r.source, String(r.attempts), String(r.completed), String(r.failed), String(r.blocked), pct(r.successRate), secs(r.medianMs), secs(r.p90Ms)])));
  out.push("");
  out.push("## Top failure clusters by time lost");
  out.push("");
  out.push(table(["cluster", "count", "time lost", "task types"],
    card.failures.byTimeLost.slice(0, 10).map((c) => [c.key, String(c.count), secs(c.timeLostMs), c.types.map((t) => `${t.type} ${t.count}`).join(", ")])));
  out.push("");
  out.push("## Top failure clusters by count");
  out.push("");
  out.push(table(["cluster", "count", "time lost"], card.failures.byCount.slice(0, 10).map((c) => [c.key, String(c.count), secs(c.timeLostMs)])));
  out.push("");
  if (attempts.worstKeys.length > 0) {
    out.push("## Work that keeps failing");
    out.push("");
    out.push(table(["work key", "attempts", "successes", "failures", "fails before 1st success", "longest fail streak"],
      attempts.worstKeys.map((k) => [k.key.slice(0, 80), String(k.attempts), String(k.successes), String(k.failures), k.failuresBeforeFirstSuccess === null ? "never" : String(k.failuresBeforeFirstSuccess), String(k.maxFailureStreak)])));
    out.push("");
  }
  if (llm.decisions !== null && llm.decisions.length > 0) {
    out.push("## Model decisions");
    out.push("");
    out.push(table(["call type", "calls", "failed", "reasons", "p50", "p90"],
      llm.decisions.map((d) => [d.callType, String(d.calls), String(d.failed), Object.entries(d.reasons).map(([c, n]) => `${c} ${n}`).join(", ") || "–", secs(d.p50Ms), secs(d.p90Ms)])));
    out.push("");
  }
  out.push("## Trace health");
  out.push("");
  out.push(trace.spans === null
    ? "No trace tables in this database."
    : `Spans: ${Object.entries(trace.spans).map(([k, n]) => `${k} ${n}`).join(", ") || "none"}; no-op completions ${trace.noops ?? 0}; failed/blocked tasks with a reason code ${trace.tasksWithReason ?? 0} (unclassified ${pct(trace.unclassifiedShare)}). Drops: ${trace.dropsNote}.`);
  out.push("");
  return out.join("\n");
}

function nextDay(iso: string): string {
  return new Date(Date.parse(iso) + 86_400_000).toISOString().slice(0, 10);
}

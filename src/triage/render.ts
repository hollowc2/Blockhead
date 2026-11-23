import type { TriageGroup, TriageReport } from "./core.js";
import type { ScenarioMatch } from "./evidence.js";

/** Evidence the CLI gathered for a group (span trees, log lines, scenarios). */
export interface GroupEvidence {
  traces: Array<{ id: string; lines: string[] | null }>;
  logs: Array<{ id: string; lines: string[] }>;
  scenarios: ScenarioMatch;
}

const dur = (msValue: number): string => {
  if (msValue < 60_000) return `${Math.round(msValue / 1000)}s`;
  if (msValue < 3_600_000) return `${Math.round(msValue / 60_000)} min`;
  return `${(msValue / 3_600_000).toFixed(1)} h`;
};
const times = (n: number): string => (n === 1 ? "once" : `${n} times`);
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
const clock = (iso: string | null): string => (iso === null ? "–" : `${iso.slice(5, 10)} ${iso.slice(11, 16)}`);

function trend(group: TriageGroup): string {
  const t = group.trend;
  if (t.status === "no_history") return "no history";
  const base = `median ${t.priorMedian} over ${t.priorDays}d`;
  return t.status === "steady" ? `steady (${base})` : `**${t.status}** (${base})`;
}

function scenarioCell(match: ScenarioMatch | undefined): string {
  if (match === undefined) return "–";
  if (match.covers.length > 0) return match.covers.map((s) => s.id).join(", ");
  return match.related.length > 0 ? `gap (related: ${match.related.map((s) => s.id).join(", ")})` : "**gap**";
}

export function renderTriage(report: TriageReport, evidence: ReadonlyMap<string, GroupEvidence>, options: { top?: number; scenariosLoaded?: boolean } = {}): string {
  const top = report.groups.slice(0, options.top ?? 8);
  const out: string[] = [];
  out.push(`# Triage ${report.window.since.slice(0, 10)}`);
  out.push("");
  out.push(`Window \`${report.window.since}\` – \`${report.window.until}\`: ${report.settled} settled tasks, ${report.failures} failed or blocked, ${report.groups.length} groups${report.schema.traceTables ? "" : " (no trace tables: decision checks skipped)"}.`);
  out.push("");
  out.push("Ranked by impact = stuck span (longest stretch of a group's failures with no success of the task type in between) + time lost (summed duration of the failed attempts). Trend compares the count with the median of the prior days that have data.");
  if (options.scenariosLoaded === false) out.push("No eval scenarios found; every group is listed as a scenario gap.");
  out.push("");
  const flagged = report.groups.filter((g) => g.trend.status === "new" || g.trend.status === "rising");
  if (flagged.length > 0) {
    out.push(`**New or rising:** ${flagged.map((g) => `\`${g.id}\` (${g.trend.status}, ${g.count})`).join(", ")}`);
    out.push("");
  }
  out.push("| # | group | count | time lost | stuck span | trend | scenario |");
  out.push("| --- | --- | --- | --- | --- | --- | --- |");
  top.forEach((g, i) => {
    const span = g.stuckSpanMs === 0 ? "–" : `${dur(g.stuckSpanMs)} (${clock(g.stuckFrom)}–${clock(g.stuckTo)})`;
    out.push(`| ${i + 1} | ${cell(`\`${g.id}\``)} | ${g.count}${g.decisions === undefined ? "" : ` of ${g.decisions.total}`} | ${dur(g.timeLostMs)} | ${span} | ${cell(trend(g))} | ${cell(scenarioCell(evidence.get(g.id)?.scenarios))} |`);
  });
  for (const [i, g] of top.entries()) {
    out.push("");
    out.push(`## ${i + 1}. \`${g.id}\``);
    out.push("");
    if (g.kind === "decision_no_task") {
      const calls = Object.entries(g.decisions?.callTypes ?? {}).map(([c, n]) => `${c} ${n}`).join(", ");
      out.push(`The model chose \`${g.type}\` ${times(g.decisions?.total ?? g.count)} (${calls}); ${g.count} of those produced no \`${g.type}\` task. That cost ${dur(g.timeLostMs)} of model time.`);
    } else {
      out.push(`\`${g.type}\` failed or was blocked ${times(g.count)}${g.description === null ? "" : ` — ${g.description}`}.`);
    }
    if (g.example !== null) out.push(`Example: ${g.example}`);
    out.push(`First ${g.firstAt}, last ${g.lastAt}. Time lost ${dur(g.timeLostMs)}; stuck span ${dur(g.stuckSpanMs)}. Trend: ${trend(g)}.`);
    const ev = evidence.get(g.id);
    if (ev === undefined) continue;
    const traces = ev.traces.filter((t) => t.lines !== null);
    if (traces.length > 0) {
      out.push("");
      out.push("Example traces:");
      for (const t of traces) {
        out.push("");
        out.push("```");
        out.push(`# ${t.id}`);
        out.push(...t.lines!);
        out.push("```");
      }
    } else if (ev.traces.length > 0) {
      out.push("");
      out.push("No spans recorded for the examples (settled before tracing, or pruned).");
    }
    if (ev.logs.length > 0) {
      out.push("");
      out.push("Log context:");
      for (const l of ev.logs) {
        out.push("");
        out.push("```");
        out.push(`# task ${l.id}`);
        out.push(...l.lines);
        out.push("```");
      }
    }
    out.push("");
    const { covers, related } = ev.scenarios;
    if (covers.length > 0) out.push(`Scenarios: ${covers.map((s) => `\`${s.id}\``).join(", ")}.`);
    else out.push(`**Scenario gap**: no eval scenario names \`${g.key}\`${related.length > 0 ? ` (related by task type: ${related.map((s) => `\`${s.id}\``).join(", ")})` : ""}.`);
  }
  out.push("");
  return out.join("\n");
}

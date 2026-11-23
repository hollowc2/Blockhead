/**
 * Daily failure triage CLI (research sandbox P5a).
 *
 *   npm run triage -- --db data/blockhead.db --out data/triage \
 *     [--since <iso> --until <iso>] [--snapshot-dir /tmp | --no-snapshot] \
 *     [--logs logs] [--scenarios eval/scenarios] [--top 8]
 *
 * Read-only: a live WAL database is copied with the SQLite online backup API
 * first (as for the scorecard) and the copy is deleted afterwards. The
 * default window is the previous UTC day. Writes `triage-<date>.md` and
 * `.json` into `--out`.
 *
 * `--issues` would file the top groups as GitHub issues. Filing is
 * outward-facing, so this phase only refuses it: it exits non-zero unless
 * `--confirm-issues` is also given, and even then files nothing yet.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { previousUtcDay, type ScoreWindow } from "../src/scorecard/core.js";
import { snapshotDatabase } from "../src/scorecard/snapshot.js";
import { computeTriage } from "../src/triage/core.js";
import { loadScenarios, logContext, matchScenarios, spanTree, taskSpanTree } from "../src/triage/evidence.js";
import { MINECRAFT_NON_TASK_TOOLS } from "../src/triage/minecraft.js";
import { renderTriage, type GroupEvidence } from "../src/triage/render.js";

const { values } = parseArgs({
  options: {
    db: { type: "string", default: "data/blockhead.db" },
    out: { type: "string", default: "data/triage" },
    since: { type: "string" },
    until: { type: "string" },
    "snapshot-dir": { type: "string" },
    "no-snapshot": { type: "boolean", default: false },
    logs: { type: "string", default: "logs" },
    scenarios: { type: "string", default: "eval/scenarios" },
    top: { type: "string", default: "8" },
    issues: { type: "boolean", default: false },
    "confirm-issues": { type: "boolean", default: false },
  },
});

if (values.issues) {
  if (!values["confirm-issues"]) {
    console.error("triage: --issues files GitHub issues, which is outward-facing; pass --confirm-issues once the owner has agreed. Nothing was filed.");
    process.exit(2);
  }
  console.error("triage: issue filing is not implemented yet (P5a writes local markdown only). Nothing was filed.");
  process.exit(2);
}

function windowFromArgs(): ScoreWindow {
  if (values.since === undefined && values.until === undefined) return previousUtcDay(Date.now());
  if (values.since === undefined || values.until === undefined) throw new Error("--since and --until go together");
  const since = new Date(values.since), until = new Date(values.until);
  if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || until <= since) throw new Error("--since/--until must be ISO instants with since < until");
  return { since: since.toISOString(), until: until.toISOString() };
}

const window = windowFromArgs();
const top = Math.max(1, Number.parseInt(values.top, 10) || 8);
const snapshot = values["no-snapshot"] ? null : await snapshotDatabase(resolve(values.db), values["snapshot-dir"] ?? tmpdir());
try {
  const sql = new Database(snapshot?.path ?? resolve(values.db), { readonly: true, fileMustExist: true });
  try {
    const report = computeTriage(sql, { window, nonTaskTools: MINECRAFT_NON_TASK_TOOLS });
    const scenarios = loadScenarios(resolve(values.scenarios));
    const shown = report.groups.slice(0, top);
    const failureIds = shown.filter((g) => g.kind === "failure").flatMap((g) => g.exampleIds);
    const logs = logContext(resolve(values.logs), failureIds, { modifiedSince: Date.parse(window.since) - 86_400_000 });
    const evidence = new Map<string, GroupEvidence>();
    for (const g of shown) {
      const traces = report.schema.traceTables
        ? g.exampleIds.map((id) => ({ id, lines: g.kind === "failure" ? taskSpanTree(sql, id) : spanTree(sql, id) }))
        : [];
      const logLines = g.kind === "failure" ? g.exampleIds.flatMap((id) => { const l = logs.get(id); return l === undefined ? [] : [{ id, lines: l }]; }) : [];
      evidence.set(g.id, { traces, logs: logLines, scenarios: matchScenarios(scenarios, g) });
    }
    mkdirSync(values.out, { recursive: true });
    const base = join(values.out, `triage-${window.since.slice(0, 10)}`);
    writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(`${base}.md`, renderTriage(report, evidence, { top, scenariosLoaded: scenarios.length > 0 }));
    const flagged = report.groups.filter((g) => g.trend.status === "new" || g.trend.status === "rising").length;
    console.log(`triage ${window.since} – ${window.until}: ${report.groups.length} groups (${flagged} new/rising), top ${shown[0]?.id ?? "none"} → ${base}.{json,md}`);
  } finally {
    sql.close();
  }
} finally {
  snapshot?.remove();
}

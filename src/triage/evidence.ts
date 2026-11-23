import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type Database from "better-sqlite3";
import { parse } from "yaml";

/**
 * Evidence attached to triage groups: example span trees from
 * `trace_spans`, the agent's own log lines around an example task, and the
 * eval scenarios that already cover a group. Domain-free: log lines and
 * scenario files are matched as text.
 */

interface SpanRow {
  span_id: string;
  parent_span_id: string | null;
  kind: string;
  name: string;
  status: string;
  reason_code: string | null;
  reason_detail_json: string | null;
  attrs_json: string | null;
  started_at: string;
  ended_at: string;
}

const MAX_TREE_LINES = 25;
const DETAIL_CHARS = 140;

function duration(row: SpanRow): string {
  const d = Date.parse(row.ended_at) - Date.parse(row.started_at);
  if (!Number.isFinite(d) || d < 0) return "";
  return d < 10_000 ? ` ${(d / 1000).toFixed(1)}s` : ` ${Math.round(d / 1000)}s`;
}

function detail(row: SpanRow): string {
  if (row.reason_detail_json === null) return "";
  const text = row.reason_detail_json.length <= DETAIL_CHARS ? row.reason_detail_json : `${row.reason_detail_json.slice(0, DETAIL_CHARS - 1)}…`;
  return ` ${text}`;
}

/** The chosen tool of a model decision span, which is what triage asks about. */
function tool(row: SpanRow): string {
  if (row.kind !== "llm" || row.attrs_json === null) return "";
  try {
    const attrs = JSON.parse(row.attrs_json) as { tool?: unknown };
    return typeof attrs.tool === "string" ? `  tool=${attrs.tool}` : "";
  } catch { return ""; }
}

function line(row: SpanRow, depth: number): string {
  return `${"  ".repeat(depth)}${row.kind}:${row.name}  ${row.status}${row.reason_code === null ? "" : `  ${row.reason_code}`}${tool(row)}${duration(row)}${detail(row)}`;
}

/** The span tree recorded for one task, indented, or null when it has none. */
export function taskSpanTree(sql: Database.Database, taskId: string): string[] | null {
  const rows = sql.prepare(`SELECT span_id, parent_span_id, kind, name, status, reason_code, reason_detail_json, attrs_json, started_at, ended_at
    FROM trace_spans WHERE task_id = ? ORDER BY started_at, span_id`).all(taskId) as SpanRow[];
  if (rows.length === 0) return null;
  return renderTree(rows);
}

/** A single span with its descendants (e.g. a model decision), or null. */
export function spanTree(sql: Database.Database, spanId: string): string[] | null {
  const rows = sql.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT span_id FROM trace_spans WHERE span_id = ?
      UNION ALL SELECT s.span_id FROM trace_spans s JOIN tree ON s.parent_span_id = tree.id)
    SELECT span_id, parent_span_id, kind, name, status, reason_code, reason_detail_json, attrs_json, started_at, ended_at
    FROM trace_spans WHERE span_id IN (SELECT id FROM tree) ORDER BY started_at, span_id`).all(spanId) as SpanRow[];
  return rows.length === 0 ? null : renderTree(rows);
}

export function renderTree(rows: readonly SpanRow[]): string[] {
  const ids = new Set(rows.map((r) => r.span_id));
  const children = new Map<string | null, SpanRow[]>();
  for (const row of rows) {
    const parent = row.parent_span_id !== null && ids.has(row.parent_span_id) ? row.parent_span_id : null;
    let list = children.get(parent);
    if (list === undefined) { list = []; children.set(parent, list); }
    list.push(row);
  }
  const out: string[] = [];
  const walk = (parent: string | null, depth: number): void => {
    for (const row of children.get(parent) ?? []) {
      if (out.length >= MAX_TREE_LINES) return;
      out.push(line(row, depth));
      walk(row.span_id, depth + 1);
    }
  };
  walk(null, 0);
  if (out.length >= MAX_TREE_LINES && rows.length > MAX_TREE_LINES) out.push(`… ${rows.length - MAX_TREE_LINES} more spans`);
  return out;
}

// --- log context ----------------------------------------------------------

export interface LogContextOptions {
  /** Log file names start with this (rotated copies add a suffix, optionally `.gz`). */
  prefix?: string;
  /** Only files modified at or after this instant are read. */
  modifiedSince?: number;
  /** Lines kept per task id. */
  maxLines?: number;
  /** Lines matching this are dropped as noise. */
  noise?: RegExp;
}

const IMPORTANT = /\b(WARN|ERROR|FATAL)\b/;

/**
 * Log lines for each task id: everything from the first to the last line
 * that names the id, so lines the task's code logged without the id (route
 * legs, fallbacks) are included. Long stretches keep the first and last two
 * lines and every warning or error in between, up to `maxLines`.
 */
export function logContext(dir: string, taskIds: readonly string[], options: LogContextOptions = {}): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (taskIds.length === 0) return out;
  const prefix = options.prefix ?? "blockhead.log";
  const maxLines = options.maxLines ?? 12;
  const noise = options.noise ?? /heartbeat/;
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.startsWith(prefix)); } catch { return out; }
  const files = names
    .map((name) => ({ name, path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .filter((f) => options.modifiedSince === undefined || f.mtime >= options.modifiedSince)
    .sort((a, b) => b.mtime - a.mtime);
  const wanted = new Set(taskIds);
  for (const file of files) {
    if (wanted.size === 0) break;
    let text: string;
    try {
      const raw = readFileSync(file.path);
      text = (file.name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
    } catch { continue; }
    const lines = text.split("\n");
    const bounds = new Map<string, [number, number]>();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (!l.includes("taskId=")) continue;
      for (const id of wanted) {
        if (!l.includes(id)) continue;
        const b = bounds.get(id);
        if (b === undefined) bounds.set(id, [i, i]); else b[1] = i;
      }
    }
    for (const [id, [first, last]] of bounds) {
      const slice = lines.slice(first, last + 1).filter((l) => l.trim() !== "" && !noise.test(l));
      out.set(id, [`(${file.name})`, ...condense(slice, maxLines)]);
      wanted.delete(id);
    }
  }
  return out;
}

export function condense(lines: readonly string[], max: number): string[] {
  const clip = (l: string): string => (l.length <= 240 ? l : `${l.slice(0, 239)}…`);
  if (lines.length <= max) return lines.map(clip);
  const head = lines.slice(0, 2), tail = lines.slice(-2);
  const middle = lines.slice(2, -2).filter((l) => IMPORTANT.test(l)).slice(0, Math.max(0, max - 4));
  const skipped = lines.length - head.length - tail.length - middle.length;
  return [...head, ...middle, ...(skipped > 0 ? [`… ${skipped} more lines`] : []), ...tail].map(clip);
}

// --- scenarios ------------------------------------------------------------

export interface ScenarioRef { id: string; file: string; origin: string; tags: string[] }

/** Scenario specs in `dir` (`*.yaml`/`*.yml`); an absent or unreadable directory gives none. */
export function loadScenarios(dir: string): ScenarioRef[] {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort(); } catch { return []; }
  const out: ScenarioRef[] = [];
  for (const name of names) {
    try {
      const spec = parse(readFileSync(join(dir, name), "utf8")) as { id?: unknown; origin?: unknown; tags?: unknown } | null;
      if (spec === null || typeof spec !== "object") continue;
      out.push({
        id: typeof spec.id === "string" ? spec.id : name.replace(/\.ya?ml$/, ""),
        file: join(dir, name),
        origin: typeof spec.origin === "string" ? spec.origin : "",
        tags: Array.isArray(spec.tags) ? spec.tags.filter((t): t is string => typeof t === "string") : [],
      });
    } catch { /* a malformed spec is the eval harness's problem, not triage's */ }
  }
  return out;
}

export interface ScenarioMatch { covers: ScenarioRef[]; related: ScenarioRef[] }

/**
 * Scenarios that name a group's failure key (or legacy message) in their
 * `origin` or tags "cover" it; ones that only tag its task type are related.
 */
export function matchScenarios(scenarios: readonly ScenarioRef[], group: { type: string; key: string }): ScenarioMatch {
  const key = group.key.toLowerCase();
  const bare = key.startsWith("legacy:") ? key.slice("legacy:".length) : key;
  const covers: ScenarioRef[] = [], related: ScenarioRef[] = [];
  for (const s of scenarios) {
    const text = `${s.origin} ${s.tags.join(" ")}`.toLowerCase();
    if (text.includes(key) || (bare.length >= 8 && text.includes(bare))) covers.push(s);
    else if (s.tags.includes(group.type)) related.push(s);
  }
  return { covers, related };
}

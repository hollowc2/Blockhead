import type Database from "better-sqlite3";
import { failureKey, hasTable, type ScoreWindow } from "../scorecard/core.js";
import { isReasonCode, REASON_CODES } from "../trace/reasons.js";

/**
 * Daily failure triage (research sandbox P5a): which failures cost the most
 * yesterday, whether they are new or rising, and what one looks like.
 *
 * Generic core: reads only `tasks` and (when present) `trace_spans`, and
 * knows nothing about the domain. Two kinds of group:
 *
 *  - **failure**: settled failed/blocked tasks grouped by
 *    `(task type, failure key)`. The key is the closed-list reason code, or
 *    for rows from before reason codes the normalized `last_error`
 *    (`failureKey`, shared with the scorecard so both name the same cluster).
 *  - **decision_no_task**: model decisions (`llm` spans named `decide:*`)
 *    whose chosen tool never became a task of that type. A director that
 *    keeps choosing work something else silently drops burns model time and
 *    leaves no failed task behind, so it would be invisible otherwise.
 *
 * Ranking. "Time lost" (summed duration of failed attempts) badly
 * undercounts a stuck agent: 1,740 quick homing failures cost 44 minutes of
 * task time while the bot achieved nothing for eight days. Each group also
 * gets a **stuck span**: the longest wall-clock stretch from a first to a
 * last failure of the group with no success of the same task type in
 * between. Groups are ranked by impact = stuck span + time lost, so a group
 * that pins a task type for hours outranks one that merely fails slowly.
 */

export interface TriageOptions {
  window: ScoreWindow;
  /** Tools that are not expected to produce a task (answers, waits, goal bookkeeping). */
  nonTaskTools?: ReadonlySet<string>;
  /** How long after a decision its task may appear and still count as adopted. Default 60 s. */
  decisionGraceMs?: number;
  /** Prior days compared for new/rising flags. Default 7. */
  historyDays?: number;
  /** Example task ids (or decision spans) kept per group. Default 3. */
  examplesPerGroup?: number;
}

export type TrendStatus = "new" | "rising" | "steady" | "falling" | "no_history";

export interface Trend {
  status: TrendStatus;
  /** Median daily count over the prior days that had data; null without history. */
  priorMedian: number | null;
  /** Prior days that had any data of this group's kind (≤ historyDays). */
  priorDays: number;
}

export interface TriageGroup {
  id: string;
  kind: "failure" | "decision_no_task";
  /** Task type (for decisions: the task type the chosen tool should have produced). */
  type: string;
  /** Failure key (reason code or `legacy:…`), or `decision.no_task`. */
  key: string;
  /** One line from the closed reason list, when the key is a reason code. */
  description: string | null;
  count: number;
  timeLostMs: number;
  stuckSpanMs: number;
  stuckFrom: string | null;
  stuckTo: string | null;
  impactMs: number;
  firstAt: string;
  lastAt: string;
  /** A representative `last_error` (failures) or the last outcome of the type before the latest decision. */
  example: string | null;
  trend: Trend;
  /** Most recent examples: task ids for failures, llm span ids for decisions. */
  exampleIds: string[];
  /** Decisions only: the model call types involved and how many decisions there were in all. */
  decisions?: { callTypes: Record<string, number>; total: number; adopted: number };
}

export interface TriageReport {
  version: 1;
  window: ScoreWindow;
  generatedAt: string;
  schema: { traceTables: boolean };
  settled: number;
  failures: number;
  groups: TriageGroup[];
}

interface SettledRow {
  id: string;
  type: string;
  status: string;
  last_error: string | null;
  reason_code: string | null;
  started_at: string | null;
  at: string;
}

const DAY_MS = 86_400_000;
const NEW_MIN_COUNT = 3;
const DEFAULT_NON_TASK = new Set(["respond", "complete_goal", "abandon_goal"]);

const ms = (iso: string | null): number | null => {
  if (iso === null) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

function columnExists(sql: Database.Database, table: string, column: string): boolean {
  return (sql.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** New: absent on every prior day with data. Rising: at least twice the prior median. Both need a few occurrences. */
export function classifyTrend(count: number, prior: readonly number[]): Trend {
  if (prior.length === 0) return { status: "no_history", priorMedian: null, priorDays: 0 };
  const m = median(prior)!;
  const status: TrendStatus = prior.every((n) => n === 0)
    ? (count >= NEW_MIN_COUNT ? "new" : "steady")
    : count >= Math.max(2 * m, NEW_MIN_COUNT) && count > m ? "rising"
      : count <= m / 2 ? "falling"
        : "steady";
  return { status, priorMedian: m, priorDays: prior.length };
}

function settledTasks(sql: Database.Database, window: ScoreWindow): SettledRow[] {
  const reason = columnExists(sql, "tasks", "reason_code") ? "reason_code" : "NULL AS reason_code";
  return sql.prepare(`SELECT id, type, status, last_error, ${reason}, started_at,
      COALESCE(completed_at, created_at) AS at
    FROM tasks
    WHERE status IN ('completed', 'failed', 'blocked')
      AND COALESCE(completed_at, created_at) >= ? AND COALESCE(completed_at, created_at) < ?
    ORDER BY COALESCE(completed_at, created_at), created_at`).all(window.since, window.until) as SettledRow[];
}

interface Accumulator {
  type: string;
  key: string;
  count: number;
  timeLostMs: number;
  first: number;
  last: number;
  example: string | null;
  recent: string[];
  stuck: { best: number; from: number | null; to: number | null; open: number | null; openLast: number | null };
}

function newAccumulator(type: string, key: string, at: number): Accumulator {
  return { type, key, count: 0, timeLostMs: 0, first: at, last: at, example: null, recent: [], stuck: { best: 0, from: null, to: null, open: null, openLast: null } };
}

/** Close an open run of consecutive failures (no success of the type in between). */
function closeRun(acc: Accumulator): void {
  const s = acc.stuck;
  if (s.open !== null && s.openLast !== null && s.openLast - s.open >= s.best) {
    s.best = s.openLast - s.open; s.from = s.open; s.to = s.openLast;
  }
  s.open = null; s.openLast = null;
}

function pushRecent(list: string[], id: string, keep: number): void {
  list.push(id);
  if (list.length > keep) list.shift();
}

/** Failure groups for one window, keyed `type\u0000key`. */
function failureGroups(rows: readonly SettledRow[], keep: number): Map<string, Accumulator> {
  const groups = new Map<string, Accumulator>();
  const openByType = new Map<string, Set<Accumulator>>();
  for (const row of rows) {
    const at = ms(row.at);
    if (at === null) continue;
    if (row.status === "completed") {
      // A success of the type ends every stuck run of that type.
      for (const acc of openByType.get(row.type) ?? []) closeRun(acc);
      openByType.delete(row.type);
      continue;
    }
    const key = failureKey(row);
    const id = `${row.type}\u0000${key}`;
    let acc = groups.get(id);
    if (acc === undefined) { acc = newAccumulator(row.type, key, at); groups.set(id, acc); }
    acc.count++;
    acc.last = at;
    acc.example = row.last_error ?? acc.example;
    const start = ms(row.started_at);
    if (start !== null && at >= start) acc.timeLostMs += at - start;
    pushRecent(acc.recent, row.id, keep);
    if (acc.stuck.open === null) acc.stuck.open = at;
    acc.stuck.openLast = at;
    let open = openByType.get(row.type);
    if (open === undefined) { open = new Set(); openByType.set(row.type, open); }
    open.add(acc);
  }
  for (const acc of groups.values()) closeRun(acc);
  return groups;
}

interface DecisionRow { span_id: string; name: string; started_at: string; ended_at: string; latency: number | null; tool: string | null }

function decisionRows(sql: Database.Database, window: ScoreWindow): DecisionRow[] {
  return sql.prepare(`SELECT span_id, name, started_at, ended_at,
      json_extract(attrs_json, '$.latencyMs') AS latency, json_extract(attrs_json, '$.tool') AS tool
    FROM trace_spans
    WHERE kind = 'llm' AND name LIKE 'decide:%' AND status = 'ok'
      AND started_at >= ? AND started_at < ?
    ORDER BY started_at`).all(window.since, window.until) as DecisionRow[];
}

/** Sorted creation times of tasks per type, covering the window plus the grace period. */
function taskCreations(sql: Database.Database, window: ScoreWindow, graceMs: number, types: ReadonlySet<string>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (types.size === 0) return out;
  const until = new Date(Date.parse(window.until) + graceMs).toISOString();
  const rows = sql.prepare(`SELECT type, created_at FROM tasks WHERE created_at >= ? AND created_at < ?`).all(window.since, until) as Array<{ type: string; created_at: string }>;
  for (const row of rows) {
    if (!types.has(row.type)) continue;
    const t = ms(row.created_at);
    if (t === null) continue;
    let list = out.get(row.type);
    if (list === undefined) { list = []; out.set(row.type, list); }
    list.push(t);
  }
  for (const list of out.values()) list.sort((a, b) => a - b);
  return out;
}

/**
 * Which decisions were adopted: each task of the chosen type is credited to
 * the latest decision of that tool that started at or before the task was
 * created and ended no more than `graceMs` before it. One task adopts one
 * decision, so a director re-choosing the same work every few seconds is
 * not excused by the one task that finally ran.
 */
function adoptedDecisions(rows: readonly DecisionRow[], created: ReadonlyMap<string, number[]>, graceMs: number): Set<string> {
  const byTool = new Map<string, Array<{ id: string; start: number; end: number }>>();
  for (const row of rows) {
    const start = ms(row.started_at), end = ms(row.ended_at) ?? start;
    if (start === null || end === null) continue;
    let list = byTool.get(row.tool!);
    if (list === undefined) { list = []; byTool.set(row.tool!, list); }
    list.push({ id: row.span_id, start, end });
  }
  const adopted = new Set<string>();
  for (const [tool, decisions] of byTool) {
    decisions.sort((a, b) => a.start - b.start);
    for (const c of created.get(tool) ?? []) {
      let lo = 0, hi = decisions.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (decisions[mid]!.start <= c) lo = mid + 1; else hi = mid; }
      const latest = decisions[lo - 1];
      if (latest !== undefined && c <= latest.end + graceMs) adopted.add(latest.id);
    }
  }
  return adopted;
}

interface DecisionAccumulator extends Accumulator { callTypes: Record<string, number>; total: number; adopted: number }

function decisionGroups(sql: Database.Database, window: ScoreWindow, nonTask: ReadonlySet<string>, graceMs: number, keep: number): Map<string, DecisionAccumulator> {
  const rows = decisionRows(sql, window).filter((r) => typeof r.tool === "string" && r.tool !== "" && !nonTask.has(r.tool));
  const created = taskCreations(sql, window, graceMs, new Set(rows.map((r) => r.tool!)));
  const adopted = adoptedDecisions(rows, created, graceMs);
  const groups = new Map<string, DecisionAccumulator>();
  for (const row of rows) {
    const tool = row.tool!;
    const start = ms(row.started_at), end = ms(row.ended_at) ?? start;
    if (start === null || end === null) continue;
    let acc = groups.get(tool);
    if (acc === undefined) {
      acc = { ...newAccumulator(tool, "decision.no_task", start), callTypes: {}, total: 0, adopted: 0 };
      groups.set(tool, acc);
    }
    acc.total++;
    if (adopted.has(row.span_id)) {
      // An adopted decision is this kind's "success": it ends a stuck run.
      acc.adopted++;
      closeRun(acc);
      continue;
    }
    const callType = row.name.slice("decide:".length);
    acc.callTypes[callType] = (acc.callTypes[callType] ?? 0) + 1;
    if (acc.count === 0) acc.first = start;
    acc.count++;
    acc.last = start;
    acc.timeLostMs += typeof row.latency === "number" ? row.latency : end - start;
    pushRecent(acc.recent, row.span_id, keep);
    if (acc.stuck.open === null) acc.stuck.open = start;
    acc.stuck.openLast = start;
  }
  for (const acc of groups.values()) closeRun(acc);
  for (const [tool, acc] of groups) if (acc.count === 0) groups.delete(tool);
  return groups;
}

/** The last settled task of `type` before `beforeIso`, as a one-line outcome. */
function lastOutcome(sql: Database.Database, type: string, beforeIso: string): string | null {
  const row = sql.prepare(`SELECT status, last_error, COALESCE(completed_at, created_at) AS at FROM tasks
    WHERE type = ? AND status IN ('completed', 'failed', 'blocked') AND COALESCE(completed_at, created_at) < ?
    ORDER BY COALESCE(completed_at, created_at) DESC LIMIT 1`).get(type, beforeIso) as { status: string; last_error: string | null; at: string } | undefined;
  return row === undefined ? null : `last ${type} before it: ${row.status} at ${row.at}${row.last_error === null ? "" : ` (${row.last_error.slice(0, 200)})`}`;
}

function iso(t: number | null): string | null { return t === null ? null : new Date(t).toISOString(); }

function describe(key: string): string | null {
  return isReasonCode(key) ? REASON_CODES[key].description : null;
}

/**
 * Per-day counts for the `days` days before `window`, by group id, for
 * failure groups and decision groups separately. A day counts as observed
 * when it has any settled task (failures) or any decision span (decisions),
 * so a database younger than a week compares against what it has.
 */
function history(sql: Database.Database, window: ScoreWindow, days: number, traceTables: boolean, nonTask: ReadonlySet<string>, graceMs: number): { failures: Array<Map<string, number>>; decisions: Array<Map<string, number>> } {
  const failures: Array<Map<string, number>> = [], decisions: Array<Map<string, number>> = [];
  const since = Date.parse(window.since);
  for (let d = 1; d <= days; d++) {
    const day = { since: new Date(since - d * DAY_MS).toISOString(), until: new Date(since - (d - 1) * DAY_MS).toISOString() };
    const rows = settledTasks(sql, day);
    if (rows.length > 0) {
      const counts = new Map<string, number>();
      for (const [id, acc] of failureGroups(rows, 0)) counts.set(id, acc.count);
      failures.push(counts);
    }
    if (traceTables) {
      const any = sql.prepare(`SELECT 1 FROM trace_spans WHERE kind = 'llm' AND name LIKE 'decide:%' AND started_at >= ? AND started_at < ? LIMIT 1`).get(day.since, day.until);
      if (any !== undefined) {
        const counts = new Map<string, number>();
        for (const [tool, acc] of decisionGroups(sql, day, nonTask, graceMs, 0)) counts.set(tool, acc.count);
        decisions.push(counts);
      }
    }
  }
  return { failures, decisions };
}

export function computeTriage(sql: Database.Database, options: TriageOptions, now: () => number = Date.now): TriageReport {
  const { window } = options;
  const keep = options.examplesPerGroup ?? 3;
  const graceMs = options.decisionGraceMs ?? 60_000;
  const nonTask = options.nonTaskTools ?? DEFAULT_NON_TASK;
  const traceTables = hasTable(sql, "trace_spans");
  const rows = settledTasks(sql, window);
  const prior = history(sql, window, options.historyDays ?? 7, traceTables, nonTask, graceMs);
  const groups: TriageGroup[] = [];

  for (const [id, acc] of failureGroups(rows, keep)) {
    groups.push({
      id: `${acc.type} · ${acc.key}`,
      kind: "failure",
      type: acc.type,
      key: acc.key,
      description: describe(acc.key),
      count: acc.count,
      timeLostMs: acc.timeLostMs,
      stuckSpanMs: acc.stuck.best,
      stuckFrom: iso(acc.stuck.from),
      stuckTo: iso(acc.stuck.to),
      impactMs: acc.stuck.best + acc.timeLostMs,
      firstAt: iso(acc.first)!,
      lastAt: iso(acc.last)!,
      example: acc.example,
      trend: classifyTrend(acc.count, prior.failures.map((day) => day.get(id) ?? 0)),
      exampleIds: [...acc.recent].reverse(),
    });
  }

  if (traceTables) {
    for (const [tool, acc] of decisionGroups(sql, window, nonTask, graceMs, keep)) {
      groups.push({
        id: `${tool} · decision.no_task`,
        kind: "decision_no_task",
        type: tool,
        key: "decision.no_task",
        description: "the model chose this work but no task of the type followed",
        count: acc.count,
        timeLostMs: acc.timeLostMs,
        stuckSpanMs: acc.stuck.best,
        stuckFrom: iso(acc.stuck.from),
        stuckTo: iso(acc.stuck.to),
        impactMs: acc.stuck.best + acc.timeLostMs,
        firstAt: iso(acc.first)!,
        lastAt: iso(acc.last)!,
        example: lastOutcome(sql, tool, iso(acc.last)!),
        trend: classifyTrend(acc.count, prior.decisions.map((day) => day.get(tool) ?? 0)),
        exampleIds: [...acc.recent].reverse(),
        decisions: { callTypes: acc.callTypes, total: acc.total, adopted: acc.adopted },
      });
    }
  }

  groups.sort((a, b) => b.impactMs - a.impactMs || b.count - a.count || a.id.localeCompare(b.id));
  return {
    version: 1,
    window,
    generatedAt: new Date(now()).toISOString(),
    schema: { traceTables },
    settled: rows.length,
    failures: rows.filter((r) => r.status !== "completed").length,
    groups,
  };
}

import type Database from "better-sqlite3";
import { legacyCluster } from "./legacy.js";

/**
 * Daily scorecard (research sandbox P2): a baseline you can read and diff,
 * computed from what the agent already persists.
 *
 * Generic core: it reads only `tasks`, `runs`, `trace_spans` and
 * `trace_noops`, and knows nothing about the domain (Minecraft sections live
 * in `minecraft.ts`). Every trace table and column is optional: a database
 * from before the trace migration (v21) scores from `tasks` alone, with
 * free-text `last_error` clustered into `legacy:<pattern>` keys.
 *
 * Windows are half-open `[since, until)` ISO instants. A task belongs to the
 * window it settled in (`COALESCE(completed_at, created_at)`, the same
 * expression the recent-settled index uses).
 */

export interface ScoreWindow { since: string; until: string }

export interface TypeSourceRow {
  type: string;
  source: string;
  attempts: number;
  completed: number;
  failed: number;
  blocked: number;
  cancelled: number;
  /** completed / (completed + failed + blocked); cancellations are the scheduler's, not the work's. Null when nothing settled. */
  successRate: number | null;
  medianMs: number | null;
  p90Ms: number | null;
}

export interface ReasonCluster {
  /** A closed-list reason code, or `legacy:<normalized last_error>` for rows written before reason codes. */
  key: string;
  count: number;
  /** Summed duration of the failed attempts (started → settled). */
  timeLostMs: number;
  types: Array<{ type: string; count: number }>;
  example: string | null;
}

export interface AttemptKeyRow {
  key: string;
  type: string;
  attempts: number;
  successes: number;
  failures: number;
  /** Failed attempts before the first success in the window; null when it never succeeded. */
  failuresBeforeFirstSuccess: number | null;
  maxFailureStreak: number;
}

export interface Scorecard {
  version: 1;
  window: ScoreWindow;
  generatedAt: string;
  schema: { traceTables: boolean; reasonColumn: boolean };
  totals: { settled: number; completed: number; failed: number; blocked: number; cancelled: number; successRate: number | null };
  byTypeSource: TypeSourceRow[];
  /** Hourly no-op completion counters (tasks that never touched the world), per task type. Empty before v21. */
  noopsByType: Record<string, number>;
  attempts: {
    /** Work keys (`work_key`, else type + parameters) with at least one non-cancelled attempt. */
    keys: number;
    keysSucceeded: number;
    keysNeverSucceeded: number;
    /** Attempts each success took, counted since the previous success of the same key. */
    attemptsPerSuccess: { median: number | null; p90: number | null; max: number | null };
    worstKeys: AttemptKeyRow[];
  };
  idle: {
    method: "runs" | "task-gaps" | "mixed";
    observedHours: number;
    busyHours: number;
    /** Share of observed time with no active task; null when nothing was observed. */
    idleFraction: number | null;
    longestGapMinutes: number | null;
  };
  failures: { byCount: ReasonCluster[]; byTimeLost: ReasonCluster[] };
  llm: {
    tasksBySource: Record<string, number>;
    /** Tasks the model chose: director proposals and owner instructions (both go through a model decision). */
    modelOriginatedShare: number | null;
    decisions: Array<{ callType: string; calls: number; failed: number; reasons: Record<string, number>; p50Ms: number | null; p90Ms: number | null }> | null;
  };
  trace: {
    spans: Record<string, number> | null;
    noops: number | null;
    /** Failed/blocked tasks that carry a reason code, and the share of those that are `unclassified`. */
    tasksWithReason: number | null;
    unclassifiedShare: number | null;
    /** Span drops are counted in memory and logged ("trace retention pass"), not persisted. */
    dropsNote: string;
  };
  /** Domain sections (e.g. Minecraft deaths) keyed by name. */
  sections: Record<string, unknown>;
}

/** A gap in task activity longer than this is read as the agent being down (pre-run-table estimate). */
export const OFFLINE_GAP_MS = 15 * 60_000;
const TOP_CLUSTERS = 15;
const TOP_KEYS = 10;

interface TaskRow {
  id: string;
  type: string;
  source: string;
  status: string;
  parameters_json: string;
  work_key: string | null;
  last_error: string | null;
  reason_code: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export function hasTable(sql: Database.Database, name: string): boolean {
  return sql.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function hasColumn(sql: Database.Database, table: string, column: string): boolean {
  return (sql.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

const ms = (iso: string | null): number | null => {
  if (iso === null) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index]!;
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);

function durationMs(task: TaskRow): number | null {
  const start = ms(task.started_at), end = ms(task.completed_at);
  return start === null || end === null || end < start ? null : end - start;
}

/** Merge half-open intervals; input need not be sorted. */
export function unionIntervals(intervals: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b > a).map(([a, b]) => [a, b] as [number, number]).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out.at(-1);
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

const total = (intervals: ReadonlyArray<readonly [number, number]>): number => intervals.reduce((sum, [a, b]) => sum + (b - a), 0);

export function intersect(a: ReadonlyArray<readonly [number, number]>, b: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i]![0], b[j]![0]), hi = Math.min(a[i]![1], b[j]![1]);
    if (hi > lo) out.push([lo, hi]);
    if (a[i]![1] < b[j]![1]) i++; else j++;
  }
  return out;
}

/**
 * The identity retries share. Some keys embed a creation timestamp
 * (`home-recovery:1794183677828`), making every retry its own key; epoch-like
 * digit runs are folded so those attempts still count against each other.
 */
function workKey(task: TaskRow): string {
  return (task.work_key ?? `${task.type}:${task.parameters_json}`).replace(/\d{10,}/g, "<t>");
}

export function computeScorecard(sql: Database.Database, window: ScoreWindow, now: () => number = Date.now): Scorecard {
  const traceTables = hasTable(sql, "trace_spans") && hasTable(sql, "trace_noops") && hasTable(sql, "runs");
  const reasonColumn = hasColumn(sql, "tasks", "reason_code");
  const workKeyColumn = hasColumn(sql, "tasks", "work_key");
  const since = Date.parse(window.since), until = Date.parse(window.until);

  const tasks = sql.prepare(`SELECT id, type, source, status, parameters_json,
      ${workKeyColumn ? "work_key" : "NULL AS work_key"}, last_error,
      ${reasonColumn ? "reason_code" : "NULL AS reason_code"},
      created_at, started_at, completed_at
    FROM tasks
    WHERE status IN ('completed', 'failed', 'blocked', 'cancelled')
      AND COALESCE(completed_at, created_at) >= ? AND COALESCE(completed_at, created_at) < ?
    ORDER BY COALESCE(started_at, created_at), created_at`).all(window.since, window.until) as TaskRow[];

  // --- per type × source -------------------------------------------------
  const groups = new Map<string, { row: TypeSourceRow; durations: number[] }>();
  const totals = { settled: tasks.length, completed: 0, failed: 0, blocked: 0, cancelled: 0, successRate: null as number | null };
  for (const task of tasks) {
    const id = `${task.type}\u0000${task.source}`;
    let group = groups.get(id);
    if (group === undefined) {
      group = { row: { type: task.type, source: task.source, attempts: 0, completed: 0, failed: 0, blocked: 0, cancelled: 0, successRate: null, medianMs: null, p90Ms: null }, durations: [] };
      groups.set(id, group);
    }
    group.row.attempts++;
    const status = task.status as "completed" | "failed" | "blocked" | "cancelled";
    group.row[status]++;
    totals[status]++;
    const duration = durationMs(task);
    if (duration !== null) group.durations.push(duration);
  }
  totals.successRate = ratio(totals.completed, totals.completed + totals.failed + totals.blocked);
  const byTypeSource = [...groups.values()].map(({ row, durations }) => {
    durations.sort((a, b) => a - b);
    return { ...row, successRate: ratio(row.completed, row.completed + row.failed + row.blocked), medianMs: quantile(durations, 0.5), p90Ms: quantile(durations, 0.9) };
  }).sort((a, b) => b.attempts - a.attempts || a.type.localeCompare(b.type));

  // --- no-op counters ----------------------------------------------------
  const noopsByType: Record<string, number> = {};
  let noopTotal: number | null = null;
  if (traceTables) {
    noopTotal = 0;
    for (const r of sql.prepare("SELECT task_type, SUM(count) AS n FROM trace_noops WHERE hour >= ? AND hour < ? GROUP BY task_type")
      .all(hourFloor(window.since), window.until) as Array<{ task_type: string; n: number }>) {
      noopsByType[r.task_type] = r.n;
      noopTotal += r.n;
    }
  }

  // --- attempts to success -----------------------------------------------
  const perKey = new Map<string, { row: AttemptKeyRow; streak: number; sinceSuccess: number }>();
  const attemptsPerSuccess: number[] = [];
  for (const task of tasks) {
    if (task.status === "cancelled") continue;
    const key = workKey(task);
    let entry = perKey.get(key);
    if (entry === undefined) {
      entry = { row: { key, type: task.type, attempts: 0, successes: 0, failures: 0, failuresBeforeFirstSuccess: null, maxFailureStreak: 0 }, streak: 0, sinceSuccess: 0 };
      perKey.set(key, entry);
    }
    entry.row.attempts++;
    entry.sinceSuccess++;
    if (task.status === "completed") {
      if (entry.row.successes === 0) entry.row.failuresBeforeFirstSuccess = entry.row.failures;
      entry.row.successes++;
      attemptsPerSuccess.push(entry.sinceSuccess);
      entry.sinceSuccess = 0;
      entry.streak = 0;
    } else {
      entry.row.failures++;
      entry.streak++;
      entry.row.maxFailureStreak = Math.max(entry.row.maxFailureStreak, entry.streak);
    }
  }
  attemptsPerSuccess.sort((a, b) => a - b);
  const keyRows = [...perKey.values()].map((e) => e.row);
  const attempts = {
    keys: keyRows.length,
    keysSucceeded: keyRows.filter((r) => r.successes > 0).length,
    keysNeverSucceeded: keyRows.filter((r) => r.successes === 0).length,
    attemptsPerSuccess: { median: quantile(attemptsPerSuccess, 0.5), p90: quantile(attemptsPerSuccess, 0.9), max: attemptsPerSuccess.at(-1) ?? null },
    worstKeys: keyRows.filter((r) => r.failures > 0).sort((a, b) => b.failures - a.failures || a.key.localeCompare(b.key)).slice(0, TOP_KEYS),
  };

  // --- idle --------------------------------------------------------------
  const clip = ([a, b]: readonly [number, number]): [number, number] => [Math.max(a, since), Math.min(b, until)];
  const busy = unionIntervals(tasks.flatMap((t) => {
    const start = ms(t.started_at), end = ms(t.completed_at);
    return start === null || end === null ? [] : [clip([start, end])];
  }));
  const runIntervals = traceTables ? runCoverage(sql, window, Math.min(until, now())) : [];
  const firstRun = runIntervals[0]?.[0] ?? null;
  // Before the first recorded run (or with no run table) the agent counts as
  // up while task activity never pauses for longer than OFFLINE_GAP_MS.
  const heuristicUntil = firstRun ?? until;
  const heuristic = heuristicUntil > since ? activityCoverage(sql, { since: window.since, until: new Date(heuristicUntil).toISOString() }) : { intervals: [], longestGapMs: null };
  const observed = unionIntervals([...runIntervals, ...heuristic.intervals]);
  const observedMs = total(observed);
  const busyObservedMs = total(intersect(busy, observed));
  const method = runIntervals.length === 0 ? "task-gaps" : heuristic.intervals.length === 0 ? "runs" : "mixed";
  const idle = {
    method: method as Scorecard["idle"]["method"],
    observedHours: observedMs / 3_600_000,
    busyHours: busyObservedMs / 3_600_000,
    idleFraction: ratio(observedMs - busyObservedMs, observedMs),
    longestGapMinutes: heuristic.longestGapMs === null ? null : heuristic.longestGapMs / 60_000,
  };

  // --- failure clusters --------------------------------------------------
  const clusters = new Map<string, { cluster: ReasonCluster; types: Map<string, number> }>();
  for (const task of tasks) {
    if (task.status !== "failed" && task.status !== "blocked") continue;
    const key = failureKey(task);
    let entry = clusters.get(key);
    if (entry === undefined) {
      entry = { cluster: { key, count: 0, timeLostMs: 0, types: [], example: task.last_error }, types: new Map() };
      clusters.set(key, entry);
    }
    entry.cluster.count++;
    entry.cluster.timeLostMs += durationMs(task) ?? 0;
    entry.types.set(task.type, (entry.types.get(task.type) ?? 0) + 1);
  }
  const allClusters = [...clusters.values()].map(({ cluster, types }) => ({
    ...cluster,
    types: [...types.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count).slice(0, 3),
  }));
  const failures = {
    byCount: [...allClusters].sort((a, b) => b.count - a.count || b.timeLostMs - a.timeLostMs).slice(0, TOP_CLUSTERS),
    byTimeLost: [...allClusters].sort((a, b) => b.timeLostMs - a.timeLostMs || b.count - a.count).slice(0, TOP_CLUSTERS),
  };

  // --- LLM ---------------------------------------------------------------
  const tasksBySource: Record<string, number> = {};
  for (const task of tasks) tasksBySource[task.source] = (tasksBySource[task.source] ?? 0) + 1;
  const llm = {
    tasksBySource,
    modelOriginatedShare: ratio((tasksBySource.director ?? 0) + (tasksBySource.user ?? 0), tasks.length),
    decisions: traceTables ? llmDecisions(sql, window) : null,
  };

  // --- trace health ------------------------------------------------------
  let spans: Record<string, number> | null = null;
  if (traceTables) {
    spans = {};
    for (const r of sql.prepare("SELECT kind, COUNT(*) AS n FROM trace_spans WHERE started_at >= ? AND started_at < ? GROUP BY kind")
      .all(window.since, window.until) as Array<{ kind: string; n: number }>) spans[r.kind] = r.n;
  }
  const failedWithReason = reasonColumn ? tasks.filter((t) => (t.status === "failed" || t.status === "blocked") && t.reason_code !== null) : [];
  const trace = {
    spans,
    noops: noopTotal,
    tasksWithReason: reasonColumn ? failedWithReason.length : null,
    unclassifiedShare: reasonColumn ? ratio(failedWithReason.filter((t) => t.reason_code === "unclassified").length, failedWithReason.length) : null,
    dropsNote: "span drops are counted in memory and logged by the agent's hourly 'trace retention pass', not persisted",
  };

  return {
    version: 1,
    window,
    generatedAt: new Date(now()).toISOString(),
    schema: { traceTables, reasonColumn },
    totals,
    byTypeSource,
    noopsByType,
    attempts,
    idle,
    failures,
    llm,
    trace,
    sections: {},
  };
}

function hourFloor(iso: string): string {
  const t = Date.parse(iso);
  return new Date(t - (t % 3_600_000)).toISOString();
}

/** Process lifetimes from `runs`: ended_at, else the next run's start, else `openUntil`. */
function runCoverage(sql: Database.Database, window: ScoreWindow, openUntil: number): Array<[number, number]> {
  const runs = sql.prepare("SELECT started_at, ended_at FROM runs WHERE mode = 'live' ORDER BY started_at").all() as Array<{ started_at: string; ended_at: string | null }>;
  const since = Date.parse(window.since), until = Date.parse(window.until);
  const intervals: Array<[number, number]> = [];
  runs.forEach((run, i) => {
    const start = ms(run.started_at);
    if (start === null) return;
    const next = runs[i + 1] === undefined ? null : ms(runs[i + 1]!.started_at);
    const end = ms(run.ended_at) ?? next ?? openUntil;
    const lo = Math.max(start, since), hi = Math.min(end, until);
    if (hi > lo) intervals.push([lo, hi]);
  });
  return unionIntervals(intervals);
}

/**
 * Pre-run-table uptime estimate: every task timestamp (created, started,
 * settled) is an activity point, and consecutive points closer than
 * OFFLINE_GAP_MS are joined. Tasks still unsettled count by their creation.
 */
function activityCoverage(sql: Database.Database, window: ScoreWindow): { intervals: Array<[number, number]>; longestGapMs: number | null } {
  const rows = sql.prepare(`SELECT created_at, started_at, completed_at FROM tasks
    WHERE (created_at >= ? AND created_at < ?) OR (completed_at >= ? AND completed_at < ?)`)
    .all(window.since, window.until, window.since, window.until) as Array<{ created_at: string; started_at: string | null; completed_at: string | null }>;
  const since = Date.parse(window.since), until = Date.parse(window.until);
  const points = rows.flatMap((r) => [ms(r.created_at), ms(r.started_at), ms(r.completed_at)])
    .filter((t): t is number => t !== null && t >= since && t < until)
    .sort((a, b) => a - b);
  const intervals: Array<[number, number]> = [];
  let longest: number | null = null;
  for (let i = 1; i < points.length; i++) {
    const gap = points[i]! - points[i - 1]!;
    longest = longest === null ? gap : Math.max(longest, gap);
    if (gap <= OFFLINE_GAP_MS) intervals.push([points[i - 1]!, points[i]!]);
  }
  return { intervals: unionIntervals(intervals), longestGapMs: longest };
}

function llmDecisions(sql: Database.Database, window: ScoreWindow): NonNullable<Scorecard["llm"]["decisions"]> {
  const rows = sql.prepare(`SELECT name, status, reason_code, started_at, ended_at, attrs_json FROM trace_spans
    WHERE kind = 'llm' AND name LIKE 'decide:%' AND started_at >= ? AND started_at < ?`).all(window.since, window.until) as Array<{
    name: string; status: string; reason_code: string | null; started_at: string; ended_at: string; attrs_json: string | null;
  }>;
  const byType = new Map<string, { calls: number; failed: number; reasons: Record<string, number>; latencies: number[] }>();
  for (const row of rows) {
    const callType = row.name.slice("decide:".length);
    let entry = byType.get(callType);
    if (entry === undefined) { entry = { calls: 0, failed: 0, reasons: {}, latencies: [] }; byType.set(callType, entry); }
    entry.calls++;
    if (row.status !== "ok") {
      entry.failed++;
      const code = row.reason_code ?? "unclassified";
      entry.reasons[code] = (entry.reasons[code] ?? 0) + 1;
    }
    let latency: number | null = null;
    try {
      const attrs = row.attrs_json === null ? null : JSON.parse(row.attrs_json) as { latencyMs?: unknown };
      if (typeof attrs?.latencyMs === "number") latency = attrs.latencyMs;
    } catch { /* fall back to the span duration */ }
    latency ??= (ms(row.ended_at) ?? 0) - (ms(row.started_at) ?? 0);
    entry.latencies.push(latency);
  }
  return [...byType.entries()].map(([callType, e]) => {
    e.latencies.sort((a, b) => a - b);
    return { callType, calls: e.calls, failed: e.failed, reasons: e.reasons, p50Ms: quantile(e.latencies, 0.5), p90Ms: quantile(e.latencies, 0.9) };
  }).sort((a, b) => b.calls - a.calls);
}

/**
 * The cluster a failed or blocked task belongs to: its closed-list reason
 * code, or for rows written before reason codes its normalized `last_error`.
 * Shared with triage so both reports name the same clusters.
 */
export function failureKey(task: { reason_code: string | null; last_error: string | null }): string {
  return task.reason_code ?? `legacy:${legacyCluster(task.last_error)}`;
}

/** The previous UTC day relative to `at`: the default scorecard window. */
export function previousUtcDay(at: number): ScoreWindow {
  const today = new Date(at);
  const until = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return { since: new Date(until - 86_400_000).toISOString(), until: new Date(until).toISOString() };
}

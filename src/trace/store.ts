import type Database from "better-sqlite3";
import type { NoopRecord, SpanRecord, TraceSink } from "./span.js";

/**
 * SQLite persistence for runs, spans and no-op counters (tables from
 * migration v21). Takes the raw better-sqlite3 handle so the trace layer
 * stays free of the agent's repositories.
 */

export interface RunMetadata {
  runId: string;
  startedAt: string;
  gitSha: string;
  configHash: string;
  model: string | null;
  worldKey: string | null;
  host: string;
  mode: "live" | "eval";
}

/** Rows below this many characters of JSON are stored whole; larger blobs are truncated. */
const MAX_JSON_CHARS = 8_000;

function json(value: Record<string, unknown> | null): string | null {
  if (value === null) return null;
  let text: string;
  try { text = JSON.stringify(value); } catch { return JSON.stringify({ unserializable: true }); }
  return text.length <= MAX_JSON_CHARS ? text : JSON.stringify({ truncated: true, head: text.slice(0, MAX_JSON_CHARS) });
}

export class SqliteTraceStore implements TraceSink {
  private readonly insertSpan: Database.Statement;
  private readonly upsertNoop: Database.Statement;
  private readonly writeAll: (records: readonly SpanRecord[]) => void;
  private readonly addAll: (records: readonly NoopRecord[]) => void;

  constructor(private readonly sql: Database.Database) {
    this.insertSpan = sql.prepare(`INSERT OR IGNORE INTO trace_spans
      (span_id, run_id, parent_span_id, task_id, kind, name, started_at, ended_at,
       status, reason_code, reason_detail_json, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.upsertNoop = sql.prepare(`INSERT INTO trace_noops (run_id, task_type, hour, count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(run_id, task_type, hour) DO UPDATE SET count = count + excluded.count`);
    this.writeAll = sql.transaction((records: readonly SpanRecord[]) => {
      for (const r of records) {
        this.insertSpan.run(
          r.spanId, r.runId, r.parentSpanId, r.taskId, r.kind, r.name,
          new Date(r.startedAt).toISOString(), new Date(r.endedAt).toISOString(),
          r.status, r.reasonCode, json(r.reasonDetail), json(r.attrs),
        );
      }
    });
    this.addAll = sql.transaction((records: readonly NoopRecord[]) => {
      for (const r of records) this.upsertNoop.run(r.runId, r.taskType, r.hour, r.count);
    });
  }

  writeSpans(records: readonly SpanRecord[]): void { this.writeAll(records); }
  addNoops(records: readonly NoopRecord[]): void { this.addAll(records); }

  startRun(run: RunMetadata): void {
    this.sql.prepare(`INSERT INTO runs (run_id, started_at, git_sha, config_hash, model, world_key, host, mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(run.runId, run.startedAt, run.gitSha, run.configHash, run.model, run.worldKey, run.host, run.mode);
  }

  /** Record the served model id once the endpoint reports it (unknown at boot). */
  noteModel(runId: string, model: string): void {
    this.sql.prepare("UPDATE runs SET model = ? WHERE run_id = ? AND (model IS NULL OR model <> ?)").run(model, runId, model);
  }

  endRun(runId: string, endedAt: string): void {
    this.sql.prepare("UPDATE runs SET ended_at = ? WHERE run_id = ?").run(endedAt, runId);
  }

  /** Delete spans and no-op counters older than `cutoff` (ISO). Returns rows removed. */
  prune(cutoff: string): { spans: number; noops: number } {
    const spans = this.sql.prepare("DELETE FROM trace_spans WHERE started_at < ?").run(cutoff).changes;
    const noops = this.sql.prepare("DELETE FROM trace_noops WHERE hour < ?").run(cutoff).changes;
    return { spans, noops };
  }
}

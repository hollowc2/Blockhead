import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Reason } from "./reasons.js";

/**
 * Execution trace spans (research sandbox P1).
 *
 * A run is a tree: task → skill → step → world action / movement → LLM call.
 * The current span lives in an AsyncLocalStorage (the same pattern as the
 * world-action lease), so a child opened anywhere below a `withSpan` nests
 * under it without threading a parameter through every skill.
 *
 * Observation only: nothing here may change what the agent does. Spans are
 * buffered in memory and handed to a sink in batches; a sink error, a full
 * buffer or a missing tracer drops trace data (and counts it) but never
 * throws into the caller.
 *
 * Hot-loop compaction: a `task` span that settles `ok` without any world
 * work below it (no movement, no counted world mutation) is a no-op, such as
 * most `upgrade_equipment` runs. Its subtree is folded into a per-hour
 * counter instead of being stored, so a task polled thousands of times a day
 * costs one row per hour. To make that decision, spans under an open task
 * are held with the task until it settles.
 *
 * Generic by design: no mineflayer, Minecraft or skill imports (trace.test.ts
 * enforces it). Domain specifics go in `attrs`.
 */

export type SpanKind = "task" | "skill" | "step" | "world_action" | "movement" | "llm" | "interrupt";
export type SpanStatus = "ok" | "partial" | "failed" | "blocked" | "interrupted" | "cancelled";

export interface SpanRecord {
  spanId: string;
  runId: string;
  parentSpanId: string | null;
  taskId: string | null;
  kind: SpanKind;
  name: string;
  startedAt: number;
  endedAt: number;
  status: SpanStatus;
  reasonCode: string | null;
  reasonDetail: Record<string, unknown> | null;
  attrs: Record<string, unknown> | null;
}

export interface NoopRecord {
  runId: string;
  taskType: string;
  /** Start of the UTC hour the no-op tasks settled in, ISO-8601. */
  hour: string;
  count: number;
}

/** Where flushed spans go. Implementations may throw; the tracer contains it. */
export interface TraceSink {
  writeSpans(records: readonly SpanRecord[]): void;
  addNoops(records: readonly NoopRecord[]): void;
}

export interface TracerOptions {
  runId: string;
  sink: TraceSink;
  now?: () => number;
  /** Batch flush period. 0 disables the timer (tests flush explicitly). Default 1 s. */
  flushIntervalMs?: number;
  /** Spans held in memory (queued + held under open tasks) before new ones are dropped. Default 5,000. */
  maxBuffered?: number;
  onError?: (error: unknown) => void;
}

export interface TracerStats {
  written: number;
  dropped: number;
  noops: number;
  buffered: number;
}

const DEFAULT_FLUSH_MS = 1_000;
const DEFAULT_MAX_BUFFERED = 5_000;

export class Span {
  readonly id: string;
  readonly parent: Span | null;
  readonly kind: SpanKind;
  readonly name: string;
  readonly taskId: string | null;
  readonly startedAt: number;
  /** The enclosing (or own) task span; its subtree is held until it settles. */
  readonly root: Span | null;
  attrs: Record<string, unknown>;
  /** True once any movement or counted world mutation ran under this span. */
  hasWork = false;
  status: SpanStatus | null = null;
  /** The most recent failed/blocked child's reason (see `Tracer.settle`). */
  childFailure: { reason: Reason; from: string } | null = null;
  private held: SpanRecord[] | null = null;

  constructor(
    private readonly tracer: Tracer | null,
    kind: SpanKind,
    name: string,
    parent: Span | null,
    attrs: Record<string, unknown> | undefined,
    taskId: string | null | undefined,
    startedAt: number,
  ) {
    this.id = tracer === null ? "" : randomUUID();
    this.parent = parent;
    this.kind = kind;
    this.name = name;
    this.taskId = taskId ?? parent?.taskId ?? null;
    this.startedAt = startedAt;
    this.attrs = { ...(attrs ?? {}) };
    this.root = kind === "task" ? this : parent?.root ?? null;
    if (kind === "task") this.held = [];
    if (kind === "movement" || kind === "world_action") this.markWork();
  }

  get ended(): boolean { return this.status !== null; }

  setAttrs(attrs: Record<string, unknown>): void {
    if (this.tracer === null) return;
    Object.assign(this.attrs, attrs);
  }

  /**
   * Count a successful world mutation on this span instead of storing a span
   * per block: a field clear digs hundreds of blocks. Failed mutations get
   * their own span (`recordWorldActionFailure`). `work: false` (an equipment
   * swap) is counted without making a no-op task look busy.
   */
  countWorldAction(action: string, work = true): void {
    if (this.tracer === null) return;
    const counts = (this.attrs.worldActions ??= {}) as Record<string, number>;
    counts[action] = (counts[action] ?? 0) + 1;
    if (work) this.markWork();
  }

  end(status: SpanStatus, reason?: Reason | null): void {
    if (this.status !== null) return;
    this.status = status;
    let settled = reason ?? null;
    // A failure the caller could only describe in prose ("could not travel
    // home: …") takes the code of the child that failed under it, marked as
    // inferred, instead of reading as unclassified.
    if ((status === "failed" || status === "blocked") && (settled === null || settled.code === "unclassified") && this.childFailure !== null) {
      settled = { code: this.childFailure.reason.code, detail: { ...(settled?.detail ?? {}), inferredFrom: this.childFailure.from } };
    }
    if ((status === "failed" || status === "blocked") && settled !== null && this.parent !== null) {
      this.parent.childFailure = { reason: settled, from: `${this.kind}:${this.name}` };
    }
    this.tracer?.settle(this, status, settled);
  }

  /** Records held under this open task span; the tracer drains them on settle. */
  takeHeld(): SpanRecord[] {
    const held = this.held ?? [];
    this.held = this.kind === "task" && this.status === null ? [] : null;
    return held;
  }

  hold(record: SpanRecord): boolean {
    if (this.held === null || this.status !== null) return false;
    this.held.push(record);
    return true;
  }

  private markWork(): void {
    for (let span: Span | null = this; span !== null && !span.hasWork; span = span.parent) span.hasWork = true;
  }
}

export class Tracer {
  readonly runId: string;
  private readonly sink: TraceSink;
  private readonly now: () => number;
  private readonly maxBuffered: number;
  private readonly onError?: (error: unknown) => void;
  private readonly timer: ReturnType<typeof setInterval> | null;
  private queue: SpanRecord[] = [];
  private noopCounts = new Map<string, NoopRecord>();
  private readonly openRoots = new Set<Span>();
  private heldCount = 0;
  private readonly counters = { written: 0, dropped: 0, noops: 0 };

  constructor(options: TracerOptions) {
    this.runId = options.runId;
    this.sink = options.sink;
    this.now = options.now ?? Date.now;
    this.maxBuffered = options.maxBuffered ?? DEFAULT_MAX_BUFFERED;
    this.onError = options.onError;
    const period = options.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.timer = period > 0 ? setInterval(() => this.flush(), period) : null;
    this.timer?.unref?.();
  }

  get stats(): TracerStats {
    return { ...this.counters, buffered: this.queue.length + this.heldCount };
  }

  /**
   * A task span is always a root: settling one task can synchronously start
   * the next inside the old task's async context, and that run must not nest
   * under its predecessor.
   */
  start(kind: SpanKind, name: string, parent: Span | null, attrs?: Record<string, unknown>, taskId?: string | null): Span {
    const span = new Span(this, kind, name, kind === "task" ? null : parent, attrs, taskId, this.now());
    if (kind === "task") this.openRoots.add(span);
    return span;
  }

  /** Called by `Span.end`. Never throws. */
  settle(span: Span, status: SpanStatus, reason: Reason | null): void {
    try {
      const record: SpanRecord = {
        spanId: span.id,
        runId: this.runId,
        parentSpanId: span.parent?.id || null,
        taskId: span.taskId,
        kind: span.kind,
        name: span.name,
        startedAt: span.startedAt,
        endedAt: this.now(),
        status,
        reasonCode: reason?.code ?? null,
        reasonDetail: reason?.detail ?? null,
        attrs: Object.keys(span.attrs).length === 0 ? null : span.attrs,
      };
      if (span.kind === "task") {
        this.openRoots.delete(span);
        const held = span.takeHeld();
        this.heldCount -= held.length;
        if (status === "ok" && !span.hasWork) {
          this.countNoop(span.name, record.endedAt);
          return;
        }
        for (const child of held) this.enqueue(child);
        this.enqueue(record);
        return;
      }
      const root = span.root;
      if (root !== null && !root.ended) {
        if (!this.hasRoom()) { this.counters.dropped += 1; return; }
        if (root.hold(record)) { this.heldCount += 1; return; }
      }
      this.enqueue(record);
    } catch (error) {
      this.counters.dropped += 1;
      this.onError?.(error);
    }
  }

  /** Hand buffered spans and no-op counts to the sink in one batch. Never throws. */
  flush(): void {
    const spans = this.queue;
    const noops = [...this.noopCounts.values()];
    if (spans.length === 0 && noops.length === 0) return;
    this.queue = [];
    this.noopCounts = new Map();
    try {
      if (spans.length > 0) this.sink.writeSpans(spans);
      if (noops.length > 0) this.sink.addNoops(noops);
      this.counters.written += spans.length;
    } catch (error) {
      this.counters.dropped += spans.length;
      this.onError?.(error);
    }
  }

  /**
   * Final flush at shutdown. Spans held under a task that never settled (the
   * process is exiting mid-run) are written too, so the children survive even
   * though their task span does not.
   */
  close(): void {
    if (this.timer !== null) clearInterval(this.timer);
    for (const root of this.openRoots) {
      const held = root.takeHeld();
      this.heldCount -= held.length;
      for (const record of held) this.enqueue(record);
    }
    this.openRoots.clear();
    this.flush();
  }

  private hasRoom(): boolean {
    return this.queue.length + this.heldCount < this.maxBuffered;
  }

  private enqueue(record: SpanRecord): void {
    if (!this.hasRoom()) { this.counters.dropped += 1; return; }
    this.queue.push(record);
  }

  private countNoop(taskType: string, at: number): void {
    const hour = new Date(Math.floor(at / 3_600_000) * 3_600_000).toISOString();
    const key = `${taskType}\u0000${hour}`;
    const entry = this.noopCounts.get(key);
    if (entry === undefined) this.noopCounts.set(key, { runId: this.runId, taskType, hour, count: 1 });
    else entry.count += 1;
    this.counters.noops += 1;
  }
}

// ---------------------------------------------------------------------------
// Process-wide tracer and the ambient current span.

const currentSpanContext = new AsyncLocalStorage<Span>();
let installed: Tracer | null = null;
/** Returned when no tracer is installed (unit tests, scripts): records nothing. */
const DETACHED = new Span(null, "step", "", null, undefined, null, 0);

/** Install (or with null, remove) the process tracer. */
export function installTracer(tracer: Tracer | null): void {
  installed = tracer;
}

export function activeTracer(): Tracer | null {
  return installed;
}

/** The innermost open span in this async context, if tracing is on. */
export function currentSpan(): Span | null {
  if (installed === null) return null;
  const span = currentSpanContext.getStore();
  return span === undefined || span.ended ? nearestOpen(span) : span;
}

function nearestOpen(span: Span | undefined): Span | null {
  for (let candidate = span?.parent ?? null; candidate !== null; candidate = candidate.parent) {
    if (!candidate.ended) return candidate;
  }
  return null;
}

export interface SpanOptions<T> {
  attrs?: Record<string, unknown>;
  taskId?: string | null;
  /**
   * Start a new tree instead of nesting under the current span: for work
   * that merely *started* from another span's context (an event listener
   * fired during task settlement), not on its behalf.
   */
  root?: boolean;
  /** Status for a resolved value (default ok). Ignored if `fn` already ended the span. */
  settle?: (value: T) => { status: SpanStatus; reason?: Reason | null; attrs?: Record<string, unknown> };
  /** Reason for a thrown error that is not an abort (default `internal.exception`). */
  failReason?: (error: unknown) => Reason;
}

/**
 * Open a span, run `fn` with it as the current span, and end it from the
 * outcome: `settle(value)` (default ok) on resolve; on throw, `interrupted`
 * for an abort and `failed` with `internal.exception` otherwise. The error
 * is always rethrown unchanged.
 */
export async function withSpan<T>(kind: SpanKind, name: string, fn: (span: Span) => Promise<T>, options: SpanOptions<T> = {}): Promise<T> {
  const tracer = installed;
  if (tracer === null) return fn(DETACHED);
  let span: Span;
  try { span = tracer.start(kind, name, options.root === true ? null : currentSpan(), options.attrs, options.taskId); }
  catch { return fn(DETACHED); }
  return currentSpanContext.run(span, async () => {
    let value: T;
    try {
      value = await fn(span);
    } catch (error) {
      if (!span.ended) {
        const message = error instanceof Error ? error.message : String(error);
        let reason: Reason = { code: "internal.exception", detail: { error: message.slice(0, 500) } };
        if (!isAbort(error) && options.failReason !== undefined) {
          try { reason = options.failReason(error); } catch { /* keep the default */ }
        }
        span.end(isAbort(error) ? "interrupted" : "failed", reason);
      }
      throw error;
    }
    if (!span.ended) {
      try {
        const verdict = options.settle?.(value) ?? { status: "ok" as const };
        if (verdict.attrs !== undefined) span.setAttrs(verdict.attrs);
        span.end(verdict.status, verdict.reason ?? null);
      } catch { span.end("ok"); }
    }
    return value;
  });
}

/** Count a successful world mutation on the current span (see `Span.countWorldAction`). */
export function countWorldAction(action: string, work = true): void {
  try { currentSpan()?.countWorldAction(action, work); } catch { /* observation only */ }
}

/** Store one failed world mutation as its own, instantaneous span. */
export function recordWorldActionFailure(action: string, error: unknown, reason: Reason, attrs?: Record<string, unknown>): void {
  const tracer = installed;
  if (tracer === null) return;
  try {
    const span = tracer.start("world_action", action, currentSpan(), attrs);
    span.end(isAbort(error) ? "interrupted" : "failed", reason);
  } catch { /* observation only */ }
}

export function isAbort(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

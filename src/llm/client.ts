import { modelQueue, type CompletionOptions } from "./request-queue.js";
import { z } from "zod";
import { ChatCompletionSchema } from "./schemas.js";
import { readBounded } from "./public-firewall.js";
import { withSpan } from "../trace/span.js";
import { noteRunModel } from "../trace/run.js";

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmClientOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Pinned completion model. Skips /v1/models discovery when set (needed by OpenRouter and other hosted proxies). */
  model?: string;
  /** Send llama.cpp's chat_template_kwargs. Off for providers that reject unknown body fields. */
  chatTemplateKwargs?: boolean;
  /** Completion budget. Reasoning models spend part of it before the JSON content. */
  maxTokens?: number;
  /** Provider-specific fields merged first into the request body; core fields cannot be overridden. */
  extraBody?: Record<string, unknown>;
  /** Retries for transient HTTP/network failures. */
  maxRetries: number;
  onFailure?: (failure: { kind: "timeout" | "http_error" | "network_error"; attempt: number; error: string }) => void;
  fetchImpl?: typeof fetch;
  /** Extra request headers (the public client requires Aegis enforcement with one). */
  headers?: Record<string, string>;
  /** Largest response body read; larger replies fail as errors. Unbounded when absent. */
  maxResponseBytes?: number;
  /** Gate for a firewalled client; see PublicFirewall. */
  guard?: CompletionGuard;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/**
 * Hooks for a client whose requests must pass a firewall. *before* runs while
 * holding model ownership, right before any request; *verify* checks each
 * completion reply; *settle* runs, still holding ownership, after a request
 * was abandoned mid-flight, so queued work never overlaps it.
 */
export interface CompletionGuard {
  before(signal: AbortSignal): Promise<void>;
  verify(headers: Headers): void;
  settle(): Promise<boolean>;
}

/** A non-2xx reply. *code* is the reply's error.code when it is a short fixed identifier. */
export class LlmHttpError extends Error {
  constructor(readonly status: number, readonly code: string | null, what = "llama.cpp returned") {
    super(`${what} HTTP ${status}`);
  }
}

const MODEL_ID_PENDING = "local-model";
const ModelsSchema = z.object({ data: z.array(z.object({ id: z.string().min(1) })).min(1) });

/** Token and cost totals exposed on the status endpoint. */
export interface LlmUsageStats {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Null until a provider reports a `usage.cost`; OpenRouter does, llama.cpp does not. */
  costUsd: number | null;
  last: { promptTokens: number; completionTokens: number; totalTokens: number; costUsd: number | null } | null;
}

/** One completion's text plus the server's token counts and cost, when it reports them. */
interface Completion { content: string; usage: { prompt: number; completion: number; cost: number | null } | null }

/** `usage.{prompt,completion}_tokens` and optional `usage.cost` from an OpenAI-compatible body. */
function usageOf(body: unknown): Completion["usage"] {
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown } } | null)?.usage;
  const prompt = usage?.prompt_tokens, completion = usage?.completion_tokens;
  if (typeof prompt !== "number" || typeof completion !== "number") return null;
  return { prompt, completion, cost: typeof usage?.cost === "number" && Number.isFinite(usage.cost) ? usage.cost : null };
}


export class LlamaClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly pinnedModel: string | null;
  private readonly chatTemplateKwargs: boolean;
  private readonly maxTokens: number;
  private readonly extraBody: Record<string, unknown>;
  private readonly maxRetries: number;
  private readonly onFailure?: LlmClientOptions["onFailure"];
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly maxResponseBytes: number | undefined;
  private readonly guard: CompletionGuard | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private modelId: string | null = null;
  private _lastSuccessAt: number | null = null;
  private _consecutiveFailures = 0;
  private _lastFailure: { at: number; kind: "timeout" | "http_error" | "network_error"; error: string } | null = null;
  private _usage: LlmUsageStats = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: null, last: null };

  constructor(options: LlmClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs;
    this.pinnedModel = options.model ?? null;
    this.chatTemplateKwargs = options.chatTemplateKwargs ?? true;
    this.maxTokens = options.maxTokens ?? 512;
    this.extraBody = options.extraBody ?? {};
    this.maxRetries = options.maxRetries;
    this.onFailure = options.onFailure;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.headers = options.headers ?? {};
    this.maxResponseBytes = options.maxResponseBytes;
    this.guard = options.guard;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
  }

  get endpoint(): string { return this.baseUrl; }
  get modelName(): string { return this.pinnedModel ?? this.modelId ?? MODEL_ID_PENDING; }
  get lastSuccessAt(): number | null { return this._lastSuccessAt; }
  get consecutiveFailures(): number { return this._consecutiveFailures; }
  get lastFailure(): typeof this._lastFailure { return this._lastFailure; }
  get usage(): LlmUsageStats { return { ...this._usage, last: this._usage.last === null ? null : { ...this._usage.last } }; }
  get healthState(): "unknown" | "ok" | "failing" {
    if (this._lastSuccessAt === null && this._consecutiveFailures === 0) return "unknown";
    return this._consecutiveFailures === 0 ? "ok" : "failing";
  }

  async probe(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/v1/models`, { method: "GET", redirect: "error", headers: this.headers, signal: controller.signal });
        if (!res.ok) return false;
        ModelsSchema.parse(await this.json(res));
        return true;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  /** Record a successful transport-level response for diagnostics. */
  noteSuccess(): void {
    this._lastSuccessAt = this.now();
    this._consecutiveFailures = 0;
    this._lastFailure = null;
  }

  /** Record a failed transport-level attempt for diagnostics. */
  noteFailure(failure: { kind: "timeout" | "http_error" | "network_error"; error: string }): void {
    this._consecutiveFailures += 1;
    this._lastFailure = { at: this.now(), ...failure };
  }

  get queueState(): ReturnType<typeof modelQueue.stats> { return modelQueue.stats(); }

  complete(messages: LlmMessage[], options: CompletionOptions = {}): Promise<string> {
    return withSpan("llm", "complete", () => this.completeUntraced(messages, options), {
      attrs: { priority: options.priority ?? "normal", messages: messages.length, promptChars: messages.reduce((sum, m) => sum + m.content.length, 0) },
      settle: (response) => {
        if (this.modelId !== null) noteRunModel(this.modelId);
        // Token counts come from the server's `usage` block when it sends one.
        const usage = response.usage === null ? {} : { promptTokens: response.usage.prompt, completionTokens: response.usage.completion };
        return { status: "ok", attrs: { model: this.modelName, responseChars: response.content.length, ...usage } };
      },
      failReason: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        return { code: /timed? ?out|deadline|TimeoutError/i.test(message) ? "llm.timeout" : "llm.unavailable", detail: { error: message.slice(0, 300) } };
      },
    }).then((response) => response.content);
  }

  private async completeUntraced(messages: LlmMessage[], options: CompletionOptions): Promise<Completion> {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const timer = options.deadline !== undefined ? setTimeout(() => controller.abort(new DOMException("deadline exceeded", "TimeoutError")), Math.max(0, options.deadline - Date.now())) : undefined;
    try {
      if (options.deadline !== undefined && options.deadline <= Date.now()) controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
      // The queue carries text only; the job hands its token counts out here.
      const captured: { usage: Completion["usage"] } = { usage: null };
      const content = await modelQueue.add(async () => {
        const completion = await this.completeSerialized(messages, signal);
        captured.usage = completion.usage;
        return completion.content;
      }, signal, options.priority === "public");
      const usage = captured.usage;
      this._usage.calls += 1;
      if (usage !== null) {
        const total = usage.prompt + usage.completion;
        this._usage.promptTokens += usage.prompt;
        this._usage.completionTokens += usage.completion;
        this._usage.totalTokens += total;
        if (usage.cost !== null) this._usage.costUsd = (this._usage.costUsd ?? 0) + usage.cost;
        this._usage.last = { promptTokens: usage.prompt, completionTokens: usage.completion, totalTokens: total, costUsd: usage.cost };
      }
      return { content, usage };
    } finally { clearTimeout(timer); }
  }

  private async completeSerialized(messages: LlmMessage[], signal: AbortSignal): Promise<Completion> {
    const transport = { abandoned: false };
    try {
      await this.guard?.before(signal);
      return await this.attempts(messages, signal, transport);
    } finally {
      // Still owning the model: abandoned work must be gone before the next job.
      if (transport.abandoned && this.guard) await this.guard.settle();
    }
  }

  private async attempts(messages: LlmMessage[], signal: AbortSignal, transport: { abandoned: boolean }): Promise<Completion> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        signal.throwIfAborted();
        const response = await this.chatOnce(messages, signal, transport);
        signal.throwIfAborted();
        this.noteSuccess();
        return response;
      } catch (err) {
        signal.throwIfAborted();
        lastError = err;
        const error = err instanceof Error ? err : new Error(String(err));
        const kind = error.name === "AbortError"
          ? "timeout"
          : error.message.startsWith("llama.cpp returned HTTP") || error.message.startsWith("llama.cpp /v1/models returned HTTP")
            ? "http_error"
            : "network_error";
        this.noteFailure({ kind, error: error.message });
        if (isModelError(error)) this.modelId = null;
        this.onFailure?.({ kind, attempt: attempt + 1, error: error.message });
        if (attempt < this.maxRetries && isRetryable(error)) {
          const base = Math.min(5000, 250 * 2 ** attempt);
          await abortable(this.sleep(Math.round(base * (0.75 + this.random() * 0.5))), signal);
        } else if (attempt < this.maxRetries) {
          break;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async chatOnce(messages: LlmMessage[], parent: AbortSignal, transport: { abandoned: boolean }): Promise<Completion> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const signal = AbortSignal.any([controller.signal, parent]);
    try {
      const model = await this.resolveModelId(signal);
      const requestBody: Record<string, unknown> = {
        ...this.extraBody,
        model,
        messages,
        temperature: 0.2,
        max_tokens: this.maxTokens,
        stream: false,
      };
      if (this.chatTemplateKwargs) requestBody.chat_template_kwargs = { enable_thinking: false };
      const res = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        // Redirects are errors: a request never follows one off its configured endpoint.
        redirect: "error",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify(requestBody),
        signal,
      });
      if (!res.ok) throw await this.httpError(res, "llama.cpp returned");
      try { this.guard?.verify(res.headers); } catch (error) { await res.body?.cancel().catch(() => undefined); throw error; }
      const body = await this.json(res);
      const data = ChatCompletionSchema.parse(body);
      return { content: data.choices[0]!.message.content, usage: usageOf(body) };
    } catch (error) {
      // A request cut off by its deadline or caller may still be running upstream.
      if (signal.aborted) transport.abandoned = true;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveModelId(signal: AbortSignal): Promise<string> {
    if (this.pinnedModel !== null) return this.pinnedModel;
    if (this.modelId !== null) return this.modelId;
    const res = await this.fetchImpl(`${this.baseUrl}/v1/models`, { method: "GET", redirect: "error", headers: this.headers, signal });
    if (!res.ok) throw await this.httpError(res, "llama.cpp /v1/models returned");
    const parsed = ModelsSchema.parse(await this.json(res));
    this.modelId = parsed.data[0]!.id;
    return this.modelId;
  }

  private async json(res: Response): Promise<unknown> {
    return this.maxResponseBytes === undefined ? res.json() : JSON.parse(await readBounded(res, this.maxResponseBytes));
  }

  /** Only a short fixed error.code is kept from the body, never its message text. */
  private async httpError(res: Response, what: string): Promise<LlmHttpError> {
    let code: string | null = null;
    try {
      const body = JSON.parse(await readBounded(res, 4096)) as { error?: { code?: unknown } };
      const value = body?.error?.code;
      if (typeof value === "string" && /^[a-z_]{1,48}$/.test(value)) code = value;
    } catch { await res.body?.cancel().catch(() => undefined); }
    return new LlmHttpError(res.status, code, what);
  }
}

function isModelError(error: Error): boolean {
  return /HTTP (400|404)/.test(error.message) || error.message.includes("model") && error.message.includes("not found");
}

function isRetryable(error: Error): boolean {
  if (error.name === "AbortError" || error.message === "connection refused" || error.message.includes("fetch failed")) return true;
  const match = error.message.match(/HTTP (\d{3})/);
  if (match === null) return false;
  const status = Number(match[1]);
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true }); });
  try { return await Promise.race([work, cancelled]); } finally { signal.removeEventListener("abort", abort); }
}

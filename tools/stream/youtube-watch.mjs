/**
 * Outside check of the public broadcast. Maia can see that ffmpeg is sending,
 * not that YouTube is showing it: YouTube can end a long broadcast and not
 * start another (2026-11-28, three dark days with every local signal green).
 * This polls the channel's public /live page, which needs no credentials:
 *
 *   live     canonical is a watch page, "isLive":true and playability OK
 *   offline  canonical is the channel page (no live broadcast), or the watch
 *            page isn't live and playable (e.g. stuck at "Preparing stream")
 *   unknown  anything else: fetch error, HTTP error, consent or bot-check page
 *
 * Advisory only: check() never throws, runs one fetch at a time, and caps the
 * body it reads. Only the result codes and the public video id are kept.
 */

export const WATCH_DEFAULTS = Object.freeze({
  intervalMs: 5 * 60_000,
  firstDelayMs: 60_000,    // YouTube needs a moment after the encoder starts
  timeoutMs: 20_000,
  maxBytes: 4 * 1024 * 1024,
  staleMs: 30 * 60_000,    // an older answer counts as unknown
});

export const CHANNEL_ID = /^UC[\w-]{22}$/;

/** Classifies the HTML of https://www.youtube.com/channel/<id>/live. */
export function classifyLivePage(html, channelId) {
  const canonical = String(html ?? "").match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/([^"]+)"/)?.[1];
  if (!canonical) return { playback: "unknown", reason: "unrecognized-page" };
  const videoId = canonical.match(/^watch\?v=([\w-]{11})$/)?.[1];
  if (videoId) {
    const playability = html.match(/"playabilityStatus":\{"status":"([A-Z_]+)"/)?.[1] ?? null;
    if (playability === "OK" && html.includes('"isLive":true')) return { playback: "live", reason: "live", videoId };
    return { playback: "offline", reason: "broadcast-not-playing", videoId };
  }
  if (canonical === `channel/${channelId}` || canonical.startsWith("@")) return { playback: "offline", reason: "no-live-broadcast" };
  return { playback: "unknown", reason: "unrecognized-page" };
}

async function readCapped(res, maxBytes) {
  if (!res.body?.getReader) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let text = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - bytes;
    bytes += value.byteLength;
    text += decoder.decode(value.byteLength > room ? value.subarray(0, room) : value, { stream: true });
    if (bytes >= maxBytes) { await reader.cancel().catch(() => {}); break; }
  }
  return text;
}

export class YouTubeWatch {
  constructor({ channelId, now, log = () => {}, fetchImpl = globalThis.fetch, wallClock = () => new Date(), ...options }) {
    if (!CHANNEL_ID.test(channelId ?? "")) throw new Error("youtube channel id looks wrong");
    Object.assign(this, { channelId, now, log, fetchImpl, wallClock });
    this.o = { ...WATCH_DEFAULTS, ...options };
    this.url = `https://www.youtube.com/channel/${channelId}/live`;
    this.running = null;
    this.last = null;       // latest attempt, any outcome
    this.known = null;      // latest live/offline answer
    this.checks = 0; this.unknowns = 0;
  }

  check() {
    if (!this.running) this.running = this.attempt().finally(() => { this.running = null; });
    return this.running;
  }

  async attempt() {
    let result;
    try {
      const res = await this.fetchImpl(this.url, {
        headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64)", "accept-language": "en-US,en;q=0.8" },
        redirect: "follow", signal: AbortSignal.timeout(this.o.timeoutMs),
      });
      if (!res.ok) { await res.body?.cancel?.().catch(() => {}); result = { playback: "unknown", reason: `http-${res.status}` }; }
      else result = classifyLivePage(await readCapped(res, this.o.maxBytes), this.channelId);
    } catch (error) {
      result = { playback: "unknown", reason: error?.name === "TimeoutError" ? "timeout" : "fetch-failed" };
    }
    this.record(result);
    return result;
  }

  record(result) {
    const previous = this.last;
    this.checks++;
    this.last = { ...result, at: this.now(), checkedAt: this.wallClock().toISOString() };
    if (result.playback === "unknown") this.unknowns++;
    else this.known = this.last;
    if (previous?.playback !== result.playback || previous?.reason !== result.reason || previous?.videoId !== result.videoId)
      this.log("youtube playback", { playback: result.playback, reason: result.reason, videoId: result.videoId ?? null });
  }

  /** "live" | "offline" | "unknown", from the latest answer that isn't stale. */
  playback() {
    if (!this.known || this.now() - this.known.at > this.o.staleMs) return "unknown";
    return this.known.playback;
  }

  status() {
    const t = this.now(), known = this.known;
    return {
      enabled: true, playback: this.playback(),
      reason: known?.reason ?? null, videoId: known?.videoId ?? null,
      checkedAt: known?.checkedAt ?? null, checkedAgoSeconds: known ? Math.round((t - known.at) / 1000) : null,
      lastAttempt: this.last ? { reason: this.last.reason, agoSeconds: Math.round((t - this.last.at) / 1000) } : null,
      checks: this.checks, unknowns: this.unknowns,
    };
  }
}

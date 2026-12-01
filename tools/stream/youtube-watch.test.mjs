import test from "node:test";
import assert from "node:assert/strict";
import { classifyLivePage, YouTubeWatch } from "./youtube-watch.mjs";

const CH = "UCgON_yo3QDAdrALt_b8gj5Q";
const MIN = 60_000;
// Trimmed to the markers the real pages carried on 2026-12-01 (dark, then live).
const page = canonical => `<html><head><link rel="canonical" href="https://www.youtube.com/${canonical}"><link rel="alternate"></head>`;
const LIVE = `${page("watch?v=U0k-urPf-S0")}<script>var x={"playabilityStatus":{"status":"OK","playableInEmbed":true},"videoDetails":{"videoId":"U0k-urPf-S0","isLive":true,"isLiveContent":true}}</script>`;
const STUCK = `${page("watch?v=U0k-urPf-S0")}<script>var x={"playabilityStatus":{"status":"LIVE_STREAM_OFFLINE","reason":"x"},"videoDetails":{"isLiveContent":true}}</script>`;
const ENDED = `${page("watch?v=3_qi86qkt2s")}<script>var x={"playabilityStatus":{"status":"OK"},"videoDetails":{"isLiveContent":true}}</script>`;
const DARK = `${page(`channel/${CH}`)}<script>var x={"videoId":"3_qi86qkt2s"}</script>`;

test("the /live page classifies as live, offline or unknown", () => {
  assert.deepEqual(classifyLivePage(LIVE, CH), { playback: "live", reason: "live", videoId: "U0k-urPf-S0" });
  assert.deepEqual(classifyLivePage(DARK, CH), { playback: "offline", reason: "no-live-broadcast" }, "YouTube ended the broadcast and made no new one");
  assert.deepEqual(classifyLivePage(STUCK, CH), { playback: "offline", reason: "broadcast-not-playing", videoId: "U0k-urPf-S0" }, "stuck at Preparing stream");
  assert.equal(classifyLivePage(ENDED, CH).reason, "broadcast-not-playing", "a replay is not live");
  assert.equal(classifyLivePage(page("@cobblebob"), CH).playback, "offline");
  assert.deepEqual(classifyLivePage("<html>Before you continue to YouTube</html>", CH), { playback: "unknown", reason: "unrecognized-page" });
  assert.equal(classifyLivePage(page("channel/UCsomeoneElse0000000000x"), CH).playback, "unknown");
  assert.equal(classifyLivePage(undefined, CH).playback, "unknown");
});

function rig(responses) {
  let t = 1_000_000;
  const logs = [], urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === "number" ? new Response("nope", { status: next }) : new Response(next);
  };
  const w = new YouTubeWatch({ channelId: CH, now: () => t, log: (msg, e) => logs.push({ msg, ...e }), fetchImpl });
  return { w, logs, urls, advance: ms => { t += ms; } };
}

test("checks poll the public /live page; failures are unknown and never throw", async () => {
  const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
  const { w, urls } = rig([LIVE, 429, timeout, new TypeError("network"), "<html></html>"]);
  assert.equal(w.playback(), "unknown", "nothing checked yet");
  assert.equal((await w.check()).playback, "live");
  assert.equal(urls[0], `https://www.youtube.com/channel/${CH}/live`);
  assert.equal((await w.check()).reason, "http-429");
  assert.equal((await w.check()).reason, "timeout");
  assert.equal((await w.check()).reason, "fetch-failed");
  assert.equal((await w.check()).reason, "unrecognized-page");
  assert.equal(w.playback(), "live", "unknown answers keep the last real one");
  const s = w.status();
  assert.equal(s.videoId, "U0k-urPf-S0");
  assert.equal(s.lastAttempt.reason, "unrecognized-page");
  assert.deepEqual([s.checks, s.unknowns], [5, 4]);
});

test("an old answer goes stale and counts as unknown", async () => {
  const { w, advance } = rig([DARK]);
  await w.check();
  assert.equal(w.playback(), "offline");
  advance(29 * MIN); assert.equal(w.playback(), "offline");
  advance(2 * MIN); assert.equal(w.playback(), "unknown");
});

test("only changes are logged, and checks don't overlap", async () => {
  const { w, logs } = rig([DARK, DARK, LIVE]);
  const [a, b] = [w.check(), w.check()];
  assert.equal(a, b, "a check in flight is shared");
  await a; await w.check(); await w.check();
  assert.deepEqual(logs.map(l => l.reason), ["no-live-broadcast", "live"]);
});

test("the body read is capped", async () => {
  const { w } = rig([LIVE + "x".repeat(200)]);
  w.o.maxBytes = 64;
  assert.equal((await w.check()).reason, "unrecognized-page", "the markers past the cap are never read");
});

test("a bad channel id is refused", () => {
  assert.throws(() => new YouTubeWatch({ channelId: "not-a-channel", now: () => 0 }), /channel id/);
});

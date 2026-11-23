import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePackets, encodePacket, isErrorReply, parseItemCount, parsePosition, parseScore, parseTest } from "./rcon.js";
import { evaluate, regionKey, type PredicateContext } from "./predicates.js";
import { parseMinecraftParts } from "./spec.js";
import { AGENT_ENTRY, FOREIGN_SEED, buildEvalConfig, rebaseSeedImports, seedScript } from "./agent.js";
import { chatSettled } from "./settle.js";
import { loadFixture, scriptedReply } from "./scripted-model.js";
import { readdirSync, readFileSync } from "node:fs";
import { loadScenarios, parseScenario } from "../harness/spec.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MinecraftConfigSchema } from "../../src/config/schema.js";

// Replies recorded from the vanilla 1.21.4 server the harness runs (2026-11-23).
const RECORDED = {
  pos: "CobbleBob has the following entity data: [1000.5d, -30.0d, 0.5d]",
  posNegative: "CobbleBob has the following entity data: [997.5287135d, -34.0d, -19.5d]",
  noEntity: "No entity was found",
  noPlayer: "No player was found",
  found: "Found 5 matching item(s) on player CobbleBob",
  none: "No items were found on player CobbleBob",
  passed: "Test passed",
  passedCount: "Test passed, count: 1",
  failed: "Test failed",
  score: "CobbleBob has 2 [evalDeaths]",
  scoreUnset: "Can't get value of evalDeaths for CobbleBob; none is set",
  filled: "Successfully filled 25 block(s)",
  unknown: "Unknown or incomplete command, see below for errorfill 1 2 3<--[HERE]",
  tooMany: "Too many chunks in the specified area (maximum 256, specified 1024)",
  forceload: "Marked 42 chunks in minecraft:overworld from [60, -3] to [65, 3] to be force loaded",
};

test("RCON packets round-trip and split across TCP chunks", () => {
  const a = encodePacket(7, 2, "list");
  const b = encodePacket(8, 0, "There are 0 of a max of 4 players online: ");
  const both = Buffer.concat([a, b]);
  const first = decodePackets(both.subarray(0, a.length + 5));
  assert.deepEqual(first.packets, [{ id: 7, type: 2, body: "list" }]);
  const second = decodePackets(Buffer.concat([first.rest, both.subarray(a.length + 5)]));
  assert.deepEqual(second.packets, [{ id: 8, type: 0, body: "There are 0 of a max of 4 players online: " }]);
  assert.equal(second.rest.length, 0);
});

test("recorded RCON replies parse", () => {
  assert.deepEqual(parsePosition(RECORDED.pos), { x: 1000.5, y: -30, z: 0.5 });
  assert.deepEqual(parsePosition(RECORDED.posNegative), { x: 997.5287135, y: -34, z: -19.5 });
  assert.equal(parsePosition(RECORDED.noEntity), null);
  assert.equal(parseItemCount(RECORDED.found), 5);
  assert.equal(parseItemCount(RECORDED.none), 0);
  assert.equal(parseItemCount(RECORDED.noPlayer), null, "offline is not zero");
  assert.equal(parseTest(RECORDED.passed), true);
  assert.equal(parseTest(RECORDED.passedCount), true);
  assert.equal(parseTest(RECORDED.failed), false);
  assert.equal(parseTest(RECORDED.noEntity), null);
  assert.equal(parseScore(RECORDED.score), 2);
  assert.equal(parseScore(RECORDED.scoreUnset), 0);
  for (const reply of [RECORDED.unknown, RECORDED.tooMany, RECORDED.noPlayer, RECORDED.noEntity]) assert.equal(isErrorReply(reply), true, reply);
  for (const reply of [RECORDED.filled, RECORDED.forceload, RECORDED.passed, RECORDED.none]) assert.equal(isErrorReply(reply), false, reply);
});

const scenario = (body: string) => parseScenario(`id: t\norigin: test\nbudgets: { wall_seconds: 60 }\n${body}`);

test("minecraft parts parse with defaults and reject a success judged only by the agent", () => {
  const parts = parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 1, y: 0, z: 2 } } }\ngoal: { task: { type: go_home } }\nsuccess: [{ player_within: { x: 0, y: 0, z: 0, radius: 2 } }]\n`));
  assert.equal(parts.setup.time, 6000);
  assert.equal(parts.setup.difficulty, "peaceful");
  assert.equal(parts.setup.home.protected_size, 100);
  assert.deepEqual("task" in parts.goal && parts.goal.task, { type: "go_home", params: {}, source: "system", priority: 70 });
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } } }\ngoal: { task: { type: go_home } }\nsuccess: [{ final_reason_in: [path.] }]\n`)), /server-judged/);
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 }, inventory: [{ item: "minecraft:bread" }] } }\ngoal: { task: { type: go_home } }\nsuccess: [{ player_within: { x: 0, y: 0, z: 0, radius: 2 } }]\n`)), /bare item id/);
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } } }\ngoal: { task: { type: go_home } }\nsuccess: [{ player_whithin: { x: 0, y: 0, z: 0, radius: 2 } }]\n`)), /success\[0\]/, "a misspelt predicate is an error, not some other predicate");
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } }, comands: [] }\ngoal: { task: { type: go_home } }\nsuccess: [{ player_within: { x: 0, y: 0, z: 0, radius: 2, horizonal: true } }]\n`)), /setup/, "a misspelt setup key is an error");
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } } }\ngoal: { task: { type: go_home } }\nsuccess: [{ player_within: { x: 0, y: 0, z: 0, radius: 2, horizonal: true } }]\n`)), /success\[0\]/, "a misspelt option is an error");
  assert.throws(() => parseMinecraftParts(scenario(`setup: { home: { x: 0, y: 0, z: 0 }, bot: { spawn: { x: 0, y: 0, z: 0 } } }\ngoal: { walk: home }\nsuccess: [{ player_within: { x: 0, y: 0, z: 0, radius: 2 } }]\n`)), /goal/);
});

/** A fake server answering from a table of exact commands. */
function ctx(replies: Record<string, string>, extra: Partial<PredicateContext> = {}): PredicateContext & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    command: async (text) => { sent.push(text); return replies[text] ?? "Test failed"; },
    player: "CobbleBob",
    origin: { x: 1000, y: -30, z: 0 },
    deathsObjective: "evalDeaths",
    finalReason: null,
    snapshots: new Map(),
    ...extra,
  };
}

test("player_within measures from the home cell's centre, relative to the origin", async () => {
  const near = await evaluate({ player_within: { x: 0, y: 0, z: 0, radius: 2, horizontal: false } }, ctx({ "data get entity CobbleBob Pos": RECORDED.pos }));
  assert.equal(near.ok, true);
  assert.match(near.observed!, /at 0\.5,0\.0,0\.5, 0\.0 away/);
  const far = await evaluate({ player_within: { x: 0, y: 0, z: -20, radius: 1.5, horizontal: false } }, ctx({ "data get entity CobbleBob Pos": RECORDED.posNegative }));
  assert.equal(far.ok, false, "outside the wall of a sealed home is not home");
  const offline = await evaluate({ player_within: { x: 0, y: 0, z: 0, radius: 2, horizontal: false } }, ctx({ "data get entity CobbleBob Pos": RECORDED.noEntity }));
  assert.deepEqual([offline.ok, offline.observed], [false, "player not online"]);
  const flat = await evaluate({ player_within: { x: 0, y: 4, z: 0, radius: 1, horizontal: true } }, ctx({ "data get entity CobbleBob Pos": RECORDED.pos }));
  assert.equal(flat.ok, true, "horizontal ignores height");
});

test("inventory, block, death and reason predicates read the server's answers", async () => {
  const replies = {
    "clear CobbleBob minecraft:iron_ingot 0": RECORDED.found,
    "clear CobbleBob minecraft:lava_bucket 0": RECORDED.none,
    "execute if block 1002 -30 2 minecraft:furnace": RECORDED.passed,
    "scoreboard players get CobbleBob evalDeaths": RECORDED.score,
  };
  assert.equal((await evaluate({ inventory_has: { item: "iron_ingot", min: 5 } }, ctx(replies))).ok, true);
  assert.equal((await evaluate({ inventory_has: { item: "iron_ingot", min: 6 } }, ctx(replies))).ok, false);
  assert.equal((await evaluate({ inventory_lacks: { item: "lava_bucket" } }, ctx(replies))).ok, true);
  assert.equal((await evaluate({ inventory_lacks: { item: "lava_bucket" } }, ctx({ "clear CobbleBob minecraft:lava_bucket 0": RECORDED.noPlayer }))).ok, false, "offline is not 'lacks'");
  assert.equal((await evaluate({ block_is: { x: 2, y: 0, z: 2, block: "furnace" } }, ctx(replies))).ok, true);
  assert.equal((await evaluate({ deaths_at_most: 1 }, ctx(replies))).ok, false);
  assert.equal((await evaluate({ deaths_at_most: 2 }, ctx(replies))).ok, true);
  assert.equal((await evaluate({ final_reason_in: ["path.entrance"] }, ctx({}, { finalReason: "path.entrance_blocked" }))).ok, true);
  assert.equal((await evaluate({ final_reason_in: ["path.entrance"] }, ctx({}, { finalReason: null }))).ok, false);
});

test("any_of passes on the first passing alternative and stops asking", async () => {
  const c = ctx({ "data get entity CobbleBob Pos": RECORDED.pos }, { finalReason: "path.entrance_blocked" });
  const result = await evaluate({ any_of: [{ final_reason_in: ["path.entrance_blocked"] }, { player_within: { x: 0, y: 0, z: 0, radius: 1, horizontal: false } }] }, c);
  assert.equal(result.ok, true);
  assert.equal(c.sent.length, 0, "the second alternative was not evaluated");
});

test("blocks_count probes each cell and refuses oversized regions", async () => {
  const c = ctx({ "execute if block 1000 -31 0 minecraft:farmland": RECORDED.passed, "execute if block 1001 -31 0 minecraft:farmland": RECORDED.passed });
  const result = await evaluate({ blocks_count: { from: { x: 0, y: -1, z: 0 }, to: { x: 2, y: -1, z: 1 }, block: "farmland", min: 2 } }, c);
  assert.deepEqual([result.ok, result.observed, c.sent.length], [true, "2", 6]);
  const huge = await evaluate({ blocks_count: { from: { x: -100, y: 0, z: -100 }, to: { x: 100, y: 0, z: 100 }, block: "stone", max: 0 } }, ctx({}));
  assert.equal(huge.ok, false);
  assert.match(huge.observed!, /larger than/);
});

test("blocks_unchanged compares against the setup snapshot", async () => {
  const region = { from: { x: -2, y: 0, z: -2 }, to: { x: 2, y: 3, z: 2 } };
  const snapshots = new Map([[regionKey(region.from, region.to), { x: 998, y: 120, z: -2 }]]);
  const same = await evaluate({ blocks_unchanged: region }, ctx({ "execute if blocks 998 -30 -2 1002 -27 2 998 120 -2 all": RECORDED.passedCount }, { snapshots }));
  assert.equal(same.ok, true);
  const missing = await evaluate({ blocks_unchanged: region }, ctx({}));
  assert.deepEqual([missing.ok, missing.observed], [false, "no snapshot taken"]);
});

test("the eval config validates and differs from production only where it must", () => {
  const base = { server: { host: "maia", port: 25565, username: "CobbleBob", world_key: "live" }, home: { x: 22, y: 63, z: -40 }, policy: { health_retreat_threshold: 9 }, watchdog: { max_failures: 3 }, background: { check_interval_seconds: 30, llm_decisions: true, stockpiles: { wood: 64, food: 64, fuel: 64, torches: 64 } }, dashboard: { enabled: true, public_viewer: { enabled: true } }, status: { enabled: true }, storage: { db_path: "data/blockhead.db" } };
  const config = buildEvalConfig({ root: "/repo", runDir: "/tmp/run", server: { host: "127.0.0.1", port: 25599, username: "CobbleBob", worldKey: "eval-1" }, owner: "EvalOwner", home: { x: 1000, y: -30, z: 0, protectedSize: 100 }, llmBaseUrl: null }, base);
  const parsed = MinecraftConfigSchema.parse(config);
  assert.equal(parsed.storage?.db_path, "/tmp/run/agent.db", "never the checkout's data/");
  assert.equal(parsed.status?.enabled, false);
  assert.equal(parsed.dashboard?.enabled, false);
  assert.equal(parsed.dashboard?.public_viewer.enabled, false);
  assert.equal(parsed.tui?.enabled, false);
  assert.equal(parsed.background?.llm_decisions, false, "no model: rails only");
  assert.deepEqual(parsed.background?.stockpiles, { wood: 0, food: 0, fuel: 0, torches: 0 });
  assert.equal(parsed.policy?.health_retreat_threshold, 9, "production policy carries over");
  assert.equal(parsed.watchdog?.max_failures, 3);
  assert.equal(parsed.server.world_key, "eval-1");
  assert.equal(parsed.llm?.base_url, "http://127.0.0.1:9");
  assert.equal(parsed.llm?.mode, "rails", "rails unless a scenario asks for the planner");
});

test("planner scenarios set llm.mode; with a model the agent decides as in production", () => {
  const launch = { root: "/repo", runDir: "/tmp/run", server: { host: "127.0.0.1", port: 25599, username: "CobbleBob", worldKey: "eval-1" }, owner: "EvalOwner", home: { x: 1000, y: -30, z: 0, protectedSize: 100 }, llmBaseUrl: "http://127.0.0.1:8090" };
  const base = { server: { host: "maia", port: 25565, username: "CobbleBob", world_key: "live" }, home: { x: 22, y: 63, z: -40 } };
  const planner = MinecraftConfigSchema.parse(buildEvalConfig({ ...launch, llmMode: "planner" }, base));
  assert.equal(planner.llm?.mode, "planner");
  assert.equal(planner.background?.llm_decisions, true, "goal steps and the director need it, as in production");
});

test("scripted oracles route replies by system prompt, keep their own position, and fall back for anything else", () => {
  const fixture = { routes: [{ when: "planner", responses: ["plan-1"] }, { when: "plan just failed", responses: ["rec-1", "rec-2"] }], fallback: "wait" };
  const served = new Map<string, number>();
  assert.equal(scriptedReply(fixture, "You are CobbleBob's planner", served), "plan-1");
  assert.equal(scriptedReply(fixture, "the director", served), "wait");
  assert.equal(scriptedReply(fixture, "A step of the owner's plan just failed.", served), "rec-1");
  assert.equal(scriptedReply(fixture, "A step of the owner's plan just failed.", served), "rec-2");
  assert.equal(scriptedReply(fixture, "A step of the owner's plan just failed.", served), "rec-2", "the last reply repeats");
  const legacy = new Map<string, number>();
  assert.equal(scriptedReply({ responses: ["a", "b"] }, "anything", legacy), "a");
  assert.equal(scriptedReply({ responses: ["a", "b"] }, "anything", legacy), "b");
  assert.throws(() => scriptedReply({ routes: [{ when: "x", responses: ["y"] }] }, "z", new Map()), /no scripted response/);
});

test("every committed fixture loads", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const name of readdirSync(join(root, "eval", "fixtures")).filter((file) => file.endsWith(".json"))) assert.doesNotThrow(() => loadFixture(root, name.replace(/\.json$/, "")), name);
});

test("a chat attempt waits for a started plan to finish, a goal to settle, or a quiet terminal owner task", () => {
  const none = { started: false, finished: false };
  assert.equal(chatSettled({ task: { status: "failed" }, goal: null, plan: { started: true, finished: false }, terminalForMs: 60_000 }), false, "mid-plan: the model is choosing a recovery");
  assert.equal(chatSettled({ task: { status: "active" }, goal: null, plan: { started: true, finished: true }, terminalForMs: 0 }), true);
  assert.equal(chatSettled({ task: null, goal: { status: "active" }, plan: none, terminalForMs: 0 }), false);
  assert.equal(chatSettled({ task: null, goal: { status: "completed" }, plan: none, terminalForMs: 0 }), true);
  assert.equal(chatSettled({ task: { status: "completed" }, goal: null, plan: none, terminalForMs: 1000 }), false, "a plan or follow-up may still appear");
  assert.equal(chatSettled({ task: { status: "completed" }, goal: null, plan: none, terminalForMs: 3000 }), true);
  assert.equal(chatSettled({ task: null, goal: null, plan: none, terminalForMs: 0 }), false);
});

test("every committed scenario passes the strict minecraft validation", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios");
  for (const spec of loadScenarios(dir)) assert.doesNotThrow(() => parseMinecraftParts(spec), spec.id);
});

test("the harness runs the same entry point as npm start", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.start, `tsx ${AGENT_ENTRY}`, "eval/minecraft/agent.ts must launch what `npm start` launches");
});

test("EVAL_PORT moves the game port, and junk is refused", async () => {
  const { evalPort } = await import("./server.js");
  assert.equal(evalPort(undefined), 25599);
  assert.equal(evalPort(""), 25599);
  assert.equal(evalPort("26599"), 26599);
  assert.throws(() => evalPort("80"));
  assert.throws(() => evalPort("abc"));
});

test("an older checkout is seeded with its own src/, from a copy at its root", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  assert.equal(seedScript(root, root), join(root, "eval", "minecraft", "seed-agent-db.ts"), "the harness's own checkout uses the script in place");
  const own = readFileSync(join(root, "eval", "minecraft", "seed-agent-db.ts"), "utf8");
  const rebased = rebaseSeedImports(own);
  assert.ok(!rebased.includes('"../../src/'), "no import still reaches out of the foreign root");
  assert.ok(rebased.includes('from "./src/memory/migrations.js"'));
  const foreign = mkdtempSync(join(tmpdir(), "blockhead-agent-root-"));
  try {
    const path = seedScript(root, foreign);
    assert.equal(path, join(foreign, FOREIGN_SEED));
    assert.equal(readFileSync(path, "utf8"), rebased);
  } finally {
    rmSync(foreign, { recursive: true, force: true });
  }
});

test("goal x/y/z params are slot-relative like every other scenario coordinate", async () => {
  const { slotParams } = await import("./domain.js");
  assert.deepEqual(slotParams({ x: 0, y: 0, z: 20, dimension: "overworld" }, { x: 3000, y: -30, z: 0 }), { x: 3000, y: -30, z: 20, dimension: "overworld" });
  assert.deepEqual(slotParams({ resource: "oak_log", quantity: 2 }, { x: 3000, y: -30, z: 0 }), { resource: "oak_log", quantity: 2 }, "other params untouched");
});

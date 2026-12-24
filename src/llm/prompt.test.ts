import assert from "node:assert/strict";
import { test } from "node:test";
import type { SkillSuccess } from "../memory/skills.js";
import type { LlmMessage } from "./client.js";
import type { StateSnapshot } from "./context.js";
import { buildDirectorMessages, buildGoalDecisionMessages, buildMessages, fewShotsFromSkills } from "./prompt.js";
import { NextGoalActionSchema } from "./schemas.js";

function success(name: string, parameters: Record<string, unknown>): SkillSuccess {
  return {
    id: `id-${name}`,
    skillName: name,
    parameters,
    startingConditions: { inventorySummary: {}, homeDistance: 10 },
    outcome: { durationMs: 500, interruptions: 0, finalInventoryDelta: {} },
    description: "recorded run",
    createdAt: "2026-09-14T00:00:00.000Z",
  };
}

const SNAPSHOT: StateSnapshot = {
  self: { position: { x: 0, y: 64, z: 0 }, dimension: "overworld", health: 20, hunger: 50, creativeMode: false },
  task: { active: null, progress: null, lastError: null },
  nearby: { players: [] },
  recentChat: [],
  inventory: {
    food: 7,
    torches: 19,
    wood: { logs: 41, planks: 0, sticks: 3 },
    fuel: 6,
    iron: 0,
    materials: { cobblestone: 12 },
    freeSlots: 14,
  },
  equipment: {
    held: { name: "iron_pickaxe", durability: { used: 23, max: 60 } },
    offhand: null,
    armor: [{ name: "leather_helmet" }],
  },
  home: {
    known: true,
    distance: 93,
    dimension: "overworld",
    storage: { chests: 1, categories: ["general"] },
    stockpile: null,
  },
  recentEvents: [],
  recentTasks: [],
  blockedActions: [],
  activeGoal: null,
  queuedGoals: [],
  openBlocker: null,
  from: "Corey",
  instruction: "get me 32 oak logs",
};

test("fewShotsFromSkills converts user-facing skill runs into valid tool-call examples", () => {
  const shots = fewShotsFromSkills([
    success("collect_resource", { resource: "oak_log", quantity: 32 }),
    success("ensure_item_craft", { item: "iron_pickaxe", quantity: 1 }),
    success("gather_food", { quantity: 12 }),
    success("defend_player", { player: "Corey" }),
  ]);
  assert.equal(shots.length, 4);
  assert.equal(shots[0]!.user, "Corey: get me 32 oak_log");
  assert.equal(
    shots[0]!.assistant,
    '{"decision":{"type":"tool","tool":"collect_resource","arguments":{"resource":"oak_log","quantity":32}},"rationale":"Worked before; same approach."}',
  );
  assert.equal(shots[1]!.user, "Corey: get me 1 iron_pickaxe");
  assert.match(shots[1]!.assistant, /"tool":"ensure_item"/);
  assert.match(shots[1]!.assistant, /"arguments":\{"item":"iron_pickaxe","quantity":1\}/);
  assert.equal(shots[3]!.user, "Corey: defend Corey");
});

test("fewShotsFromSkills skips runs without a user-facing tool", () => {
  const shots = fewShotsFromSkills([
    success("death_recovery", { deathId: 7 }),
    success("bootstrap.wood", {}),
    success("ensure_torches", { quantity: 16 }),
  ]);
  assert.deepEqual(shots, [], "no tool exists that can re-invoke these runs");
});

test("fewShotsFromSkills dedupes identical skill+parameters runs, keeping the first occurrence", () => {
  const first = success("collect_resource", { resource: "oak_log", quantity: 32 });
  const sameRunAgain = { ...first, id: "dup", createdAt: "2026-09-14T01:00:00.000Z" };
  const shots = fewShotsFromSkills([
    sameRunAgain,
    success("gather_food", { quantity: 8 }),
    first,
  ]);
  assert.equal(shots.length, 2, "the repeated collect run appears once");
  assert.match(shots[0]!.assistant, /"tool":"collect_resource"/, "first occurrence kept");
  assert.match(shots[1]!.assistant, /"tool":"gather_food"/);
});

test("buildMessages puts dynamic few-shots first, caps the total at 4, and keeps the contract", () => {
  const dynamic = [
    { user: "Corey: get me 7 iron_ingot", assistant: '{"decision":{"type":"tool","tool":"ensure_item","arguments":{},"rationale":"a"}}' },
    { user: "Corey: get me 3 wood", assistant: '{"decision":{"type":"tool","tool":"collect_resource","arguments":{},"rationale":"b"}}' },
  ];
  const messages: LlmMessage[] = buildMessages(SNAPSHOT, "[]", dynamic);
  // system + 2 pairs of dynamic + 2 pairs of static (cap 4) + final instruction
  assert.equal(messages.length, 1 + 8 + 1);
  assert.equal(messages[1]!.role, "user");
  assert.equal(messages[1]!.content, dynamic[0]!.user, "dynamic run leads the examples");
  assert.equal(messages[3]!.content, dynamic[1]!.user);
  const finalUser = messages.at(-1)!.content;
  assert.match(finalUser, /Available tools:/);
  assert.match(finalUser, /Owner instruction: "get me 32 oak logs"/);
});

test("buildMessages without dynamic few-shots falls back to the static examples", () => {
  const messages = buildMessages(SNAPSHOT, "[]");
  assert.equal(messages.length, 1 + 2 * 4 + 1, "all four static examples used");
  assert.match(messages[1]!.content, /come here/, "first static example leads");
});

test("buildGoalDecisionMessages carries the objective context and the closed action vocabulary", () => {
  const context = "Objective: Prepare for a mining expedition.\nSuccess criteria: food stockpile >= 32; carried iron_pickaxe >= 1.";
  const messages = buildGoalDecisionMessages(SNAPSHOT, context);
  assert.equal(messages.length, 2, "system prompt + one user message");
  assert.equal(messages[0]!.role, "system");
  const user = messages[1]!.content;
  assert.match(user, /Prepare for a mining expedition/);
  assert.match(user, /"complete"/);
  assert.match(user, /"abandon"/);
  assert.match(user, /"ensure_item"/);
  assert.match(user, /Current state:/);
});

test("director and goal prompts ask for a spectator line before the live state; owner prompts don't", () => {
  for (const messages of [buildDirectorMessages(SNAPSHOT, "idle"), buildGoalDecisionMessages(SNAPSHOT, "goal")]) {
    const user = messages[1]!.content;
    const ask = user.indexOf('Also add "spectator"');
    assert.ok(ask > 0, "asks for the line");
    assert.ok(ask < user.indexOf("Current state:"), "static text stays in the cached prefix");
    assert.match(user, /No numbers, coordinates/);
  }
  const owner = buildMessages(SNAPSHOT, "[]").map((message) => message.content).join("\n");
  assert.doesNotMatch(owner, /spectator/, "owner-instruction thoughts never go public; don't spend tokens on them");
});

test("NextGoalActionSchema accepts a progress task, complete, and abandon — and rejects free actions", () => {
  const task = NextGoalActionSchema.safeParse({
    action: { type: "ensure_item", item: "iron_pickaxe", quantity: 1 },
    rationale: "craft the pickaxe",
  });
  assert.equal(task.success, true);
  assert.equal(task.data!.action.type, "ensure_item");

  const done = NextGoalActionSchema.safeParse({ action: { type: "complete" } });
  assert.equal(done.success, true, "complete is a valid terminal verdict");

  const abandon = NextGoalActionSchema.safeParse({ action: { type: "abandon" } });
  assert.equal(abandon.success, true, "abandon is a valid terminal verdict");

  const arbitrary = NextGoalActionSchema.safeParse({ action: { type: "tp", x: 0, y: 0, z: 0 } });
  assert.equal(arbitrary.success, false, "the LLM cannot emit arbitrary commands");

  const malformed = NextGoalActionSchema.safeParse({ action: { type: "ensure_item", item: "iron_pickaxe" } });
  assert.equal(malformed.success, false, "missing required arguments are rejected");
});

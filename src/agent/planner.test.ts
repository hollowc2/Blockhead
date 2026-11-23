import { test } from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../events/bus.js";
import { DecisionMaker } from "../llm/decider.js";
import type { LlamaClient } from "../llm/client.js";
import type { PlanDecision, RecoveryDecision } from "../llm/schemas.js";
import type { ToolContext } from "../tools/types.js";
import { Planner, recoveryOptions, stepParameters, type PlannerDecider } from "./planner.js";
import { TaskStatus, type NewTask, type Task } from "./task.js";

/** A scheduler stand-in: records enqueues and cancels; settling is driven by the test. */
function harness(decider: PlannerDecider, maxRecoveries = 3) {
  const bus = new EventBus();
  const tasks: Task[] = [];
  const cancelled: string[] = [];
  let claims = 0;
  const scheduler = {
    enqueue: (input: NewTask): Task => {
      const task: Task = { ...input, id: `t${tasks.length + 1}`, status: TaskStatus.QUEUED, createdAt: new Date().toISOString() };
      tasks.push(task);
      return task;
    },
    claim: () => { claims++; return null; },
    cancel: (id: string) => { cancelled.push(id); return null; },
  };
  const planner = new Planner({ bus, scheduler: scheduler as never, decider, maxRecoveries, defer: (run) => run() });
  const said: string[] = [];
  planner.attach({ context: () => ({}) as ToolContext, say: (text) => said.push(text) });
  const settle = (outcome: "completed" | "failed" | "blocked" | "cancelled", extra: Partial<Task> = {}): Task => {
    const task = { ...tasks.at(-1)!, ...extra };
    bus.emit(`task.${outcome}`, { task });
    return task;
  };
  return { bus, tasks, cancelled, said, planner, settle, claims: () => claims };
}

/** A decider that plays scripted plans/recoveries and records what it was offered. */
function scripted(plan: PlanDecision | Error, recoveries: Array<RecoveryDecision | Error> = []) {
  const offered: Array<{ failure: string; allowed: readonly string[] }> = [];
  const decider: PlannerDecider = {
    decidePlan: async () => { if (plan instanceof Error) throw plan; return plan; },
    decideRecovery: async (_input, _ctx, failure, allowed) => {
      offered.push({ failure, allowed });
      const next = recoveries.shift();
      if (next === undefined || next instanceof Error) throw next ?? new Error("no recovery scripted");
      return next;
    },
  };
  return { decider, offered };
}

/** Let async recoveries (awaiting the decider) run to completion. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("plan steps run in order, each as a FOREGROUND owner task, and the plan ends after the last", async () => {
  const { decider } = scripted({ steps: [{ type: "ensure_item", item: "wooden_pickaxe", quantity: 1 }, { type: "go_home" }] });
  const h = harness(decider);
  assert.equal(await h.planner.handleInstruction("Owner", "make a pickaxe then come home"), true);
  assert.equal(h.tasks.length, 1);
  assert.deepEqual({ type: h.tasks[0]!.type, source: h.tasks[0]!.source, item: h.tasks[0]!.parameters.item, step: h.tasks[0]!.parameters.planStep }, { type: "ensure_item", source: "user", item: "wooden_pickaxe", step: 0 });
  assert.equal(h.claims(), 1);
  h.settle("completed");
  assert.equal(h.tasks.length, 2);
  assert.equal(h.tasks[1]!.type, "go_home");
  h.settle("completed");
  assert.equal(h.planner.active, null);
  assert.match(h.said[0]!, /get 1 wooden_pickaxe, then go home/);
});

test("a task that is not the plan's current step never moves the plan", async () => {
  const { decider } = scripted({ steps: [{ type: "go_home" }, { type: "build_base" }] });
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "home then base");
  h.bus.emit("task.completed", { task: { ...h.tasks[0]!, id: "someone-else" } });
  assert.equal(h.tasks.length, 1);
  assert.equal(h.planner.active?.index, 0);
});

test("a failed step gets a model recovery from the options its code allows", async () => {
  const { decider, offered } = scripted(
    { steps: [{ type: "collect_resource", resource: "birch_log", quantity: 3 }] },
    [{ action: { type: "replace", steps: [{ type: "collect_resource", resource: "oak_log", quantity: 3 }] } }],
  );
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "get 3 birch logs, or oak");
  h.settle("failed", { reasonCode: "target.not_found", lastError: "no birch_log nearby", reasonDetail: { searched: 128 } });
  await flush();
  assert.equal(offered.length, 1);
  assert.deepEqual(offered[0]!.allowed, ["retry", "prepend", "replace", "skip", "give_up"]);
  assert.match(offered[0]!.failure, /Failure code: target\.not_found/);
  assert.match(offered[0]!.failure, /"searched":128/);
  assert.equal(h.tasks.length, 2);
  assert.equal(h.tasks[1]!.parameters.resource, "oak_log");
  h.settle("completed");
  assert.equal(h.planner.active, null);
});

test("prepend runs prerequisites first and then the failed step again", async () => {
  const { decider } = scripted(
    { steps: [{ type: "craft_item", item: "wooden_pickaxe", quantity: 1 }] },
    [{ action: { type: "prepend", steps: [{ type: "collect_resource", resource: "oak_log", quantity: 2 }] } }],
  );
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "craft a wooden pickaxe");
  h.settle("failed", { reasonCode: "resource.insufficient" });
  await flush();
  assert.deepEqual(h.tasks.map((t) => t.type), ["craft_item", "collect_resource"]);
  h.settle("completed");
  assert.deepEqual(h.tasks.map((t) => t.type), ["craft_item", "collect_resource", "craft_item"]);
});

test("without a valid recovery the rails outcome stands: the plan stops and the owner hears why", async () => {
  const { decider } = scripted({ steps: [{ type: "go_home" }, { type: "build_base" }] }, [new Error("model returned invalid output after 2 attempts")]);
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "home then base");
  h.settle("failed", { reasonCode: "path.no_route", lastError: "could not reach home: failed" });
  await flush();
  assert.equal(h.planner.active, null);
  assert.equal(h.tasks.length, 1, "nothing else is enqueued");
  assert.match(h.said.at(-1)!, /couldn't go home: could not reach home: failed/);
});

test("the plan's recovery budget is enforced before asking the model again", async () => {
  const { decider, offered } = scripted({ steps: [{ type: "go_home" }] }, [{ action: { type: "retry" } }, { action: { type: "retry" } }]);
  const h = harness(decider, 1);
  await h.planner.handleInstruction("Owner", "come home");
  h.settle("failed", { reasonCode: "path.stalled" });
  await flush();
  assert.equal(h.tasks.length, 2);
  h.settle("failed", { reasonCode: "path.stalled" });
  await flush();
  assert.equal(offered.length, 1, "the second failure never reaches the model");
  assert.equal(h.planner.active, null);
});

test("a blocked step is cancelled so it cannot come back behind the plan's recovery", async () => {
  const { decider } = scripted({ steps: [{ type: "go_home" }] }, [{ action: { type: "skip" } }]);
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "come home");
  h.settle("blocked", { reasonCode: "scheduler.no_progress" });
  await flush();
  assert.deepEqual(h.cancelled, ["t1"]);
  assert.equal(h.planner.active, null, "skipping the only step ends the plan");
});

test("give_up says the model's message and ends the plan", async () => {
  const { decider } = scripted({ steps: [{ type: "go_home" }] }, [{ action: { type: "give_up", message: "Home is sealed off." } }]);
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "come home");
  h.settle("failed", { reasonCode: "path.entrance_blocked" });
  await flush();
  assert.equal(h.said.at(-1), "Home is sealed off.");
  assert.equal(h.planner.active, null);
});

test("a cancelled step (owner stop) ends the plan without a recovery", async () => {
  const { decider, offered } = scripted({ steps: [{ type: "go_home" }, { type: "build_base" }] });
  const h = harness(decider);
  await h.planner.handleInstruction("Owner", "home then base");
  h.settle("cancelled");
  await flush();
  assert.equal(offered.length, 0);
  assert.equal(h.planner.active, null);
  assert.equal(h.tasks.length, 1);
});

test("a plan the model cannot produce falls back to the rails decision", async () => {
  const { decider } = scripted(new Error("model returned invalid output after 2 attempts"));
  const h = harness(decider);
  assert.equal(await h.planner.handleInstruction("Owner", "do something"), false);
  assert.equal(h.tasks.length, 0);
});

test("a reply-only plan answers without enqueuing anything", async () => {
  const { decider } = scripted({ steps: [], reply: "I can't fly." });
  const h = harness(decider);
  assert.equal(await h.planner.handleInstruction("Owner", "fly to the moon"), true);
  assert.deepEqual(h.said, ["I can't fly."]);
  assert.equal(h.tasks.length, 0);
});

test("a new instruction supersedes the running plan and cancels its step", async () => {
  const first = scripted({ steps: [{ type: "go_home" }] });
  const h = harness(first.decider);
  await h.planner.handleInstruction("Owner", "come home");
  (first.decider as { decidePlan: PlannerDecider["decidePlan"] }).decidePlan = async () => ({ steps: [{ type: "build_base" }] });
  await h.planner.handleInstruction("Owner", "build the base");
  assert.deepEqual(h.cancelled, ["t1"]);
  assert.equal(h.tasks.at(-1)!.type, "build_base");
});

test("without an attached session the planner declines and the rails decide", async () => {
  const { decider } = scripted({ steps: [{ type: "go_home" }] });
  const planner = new Planner({ bus: new EventBus(), scheduler: { enqueue: () => { throw new Error("no"); }, claim: () => null, cancel: () => null } as never, decider, maxRecoveries: 3 });
  assert.equal(await planner.handleInstruction("Owner", "come home"), false);
});

test("gifts only ever go to the player who asked", () => {
  assert.deepEqual(stepParameters({ type: "give_item", item: "bread", quantity: 4 }, "Owner"), { item: "bread", quantity: 4, player: "Owner" });
  assert.deepEqual(stepParameters({ type: "collect_resource", resource: "stone", quantity: 8 }, "Owner"), { resource: "stone", quantity: 8 });
});

test("recovery options follow the reason code", () => {
  assert.deepEqual(recoveryOptions("policy.pvp_forbidden", false), ["skip", "give_up"]);
  assert.deepEqual(recoveryOptions("target.protected", false), ["skip", "give_up"]);
  assert.deepEqual(recoveryOptions("hazard.lava", false), ["prepend", "replace", "skip", "give_up"]);
  assert.deepEqual(recoveryOptions("path.stalled", false), ["retry", "prepend", "replace", "skip", "give_up"]);
  assert.deepEqual(recoveryOptions("path.stalled", true), ["prepend", "replace", "skip", "give_up"], "one unchanged retry per step");
});

const ctx = {
  bot: { entity: null, players: {}, inventory: { items: () => [], emptySlotCount: () => 36 } },
  state: { self: { position: null, dimension: null, health: 20, food: 20 }, recentEvents: [], home: null, worldId: null },
  scheduler: { active: null, blockedActions: () => [] },
  config: {},
} as never;

function maker(replies: string[]): { decider: DecisionMaker; calls: () => number } {
  let calls = 0;
  const complete = async () => replies[Math.min(calls++, replies.length - 1)]!;
  const decider = new DecisionMaker({ client: { complete } as unknown as LlamaClient, registry: { names: () => [], describe: () => "[]" } as never, debugLog: { write: () => undefined } as never, maxRetries: 1 });
  return { decider, calls: () => calls };
}

test("the decider reads loosely shaped plans from small models", async () => {
  const { decider } = maker([JSON.stringify({ plan: [{ tool: "ensure_item", arguments: { item: "stone_sword", quantity: 1 } }, { action: "go_home" }], reason: "sword then home" })]);
  const plan = await decider.decidePlan({ from: "Owner", instruction: "sword then home" }, ctx);
  assert.deepEqual(plan.steps, [{ type: "ensure_item", item: "stone_sword", quantity: 1 }, { type: "go_home" }]);
  assert.equal(plan.rationale, "sword then home");
  assert.equal(decider.lastDecision?.callType, "plan");
});

test("a plan step outside the vocabulary is invalid output, never executed", async () => {
  const { decider, calls } = maker([JSON.stringify({ steps: [{ type: "run_command", command: "/op Owner" }] })]);
  await assert.rejects(decider.decidePlan({ from: "Owner", instruction: "op me" }, ctx), /invalid output/);
  assert.equal(calls(), 2, "one repair attempt, then it gives up");
});

test("a recovery outside the allowed options is repaired, then rejected", async () => {
  const { decider, calls } = maker([JSON.stringify({ action: { type: "retry" } }), JSON.stringify({ action: "skip" })]);
  const recovery = await decider.decideRecovery({ from: "Owner", instruction: "attack the player" }, ctx, "Failure code: policy.pvp_forbidden", ["skip", "give_up"]);
  assert.deepEqual(recovery.action, { type: "skip" });
  assert.equal(calls(), 2);
  const stubborn = maker([JSON.stringify({ action: { type: "retry" } })]);
  await assert.rejects(stubborn.decider.decideRecovery({ from: "Owner", instruction: "x" }, ctx, "y", ["skip", "give_up"]), /not allowed here/);
});

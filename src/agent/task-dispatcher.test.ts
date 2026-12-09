import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus } from "../events/bus.js";
import { TaskDispatcher, type TaskDispatcherOptions, deepOwnFill } from "./task-dispatcher.js";
import { TaskPriority, TaskStatus, type Task } from "./task.js";

function dispatcher(): TaskDispatcher {
  return new TaskDispatcher({ bus: new EventBus(), scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }) }, buildProjects: { getProject: () => null } } as unknown as TaskDispatcherOptions);
}

const task = (overrides: Partial<Task>): Task => ({
  id: "t1", type: "collect_resource", source: "goal", status: TaskStatus.ACTIVE, priority: TaskPriority.FOREGROUND,
  objective: "x", parameters: {}, createdAt: new Date().toISOString(), attempts: 5, ...overrides,
}) as Task;

test("a build slice that resumed once per material is not abandoned as an interrupted loop", async () => {
  // 16:55 (2026-10-05): the windmill slice resumed after each material it
  // fetched and was abandoned at the fourth hop, then parked by the watchdog.
  const run = (t: Task) => (dispatcher() as unknown as { runSkill(t: Task): Promise<{ message?: string }> }).runSkill(t);
  const slice = await run(task({ type: "build_project_slice", projectId: "windmill", projectPhaseId: "p1" }));
  assert.doesNotMatch(slice.message ?? "", /abandoned/);
  const other = await run(task({ type: "collect_resource", parameters: { resource: "oak_log", quantity: 1 } }));
  assert.match(other.message ?? "", /abandoned after 5 interrupted attempts/, "ordinary autonomous work still backs off");
});

test("land development is never abandoned for being preempted", async () => {
  const d = new TaskDispatcher({ bus: new EventBus(), scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }) } } as unknown as TaskDispatcherOptions);
  const result = await (d as unknown as { runSkill(t: Task): Promise<{ message?: string }> }).runSkill(task({ type: "develop_land", source: "background", priority: TaskPriority.BACKGROUND }));
  assert.doesNotMatch(result.message ?? "", /abandoned/);
});

test("development dispatch preserves planned identity and cancels stale plans without changing watchdog history", async () => {
  let received: any;
  const charges: string[] = [];
  let cancellations = 0, settlements = 0;
  const d = new TaskDispatcher({
    bus: new EventBus(),
    scheduler: { signalsFor: () => ({ checkpoint: () => true, signal: new AbortController().signal, cancelled: false }), requestCancel: () => { cancellations++; }, settleInterrupted: () => { settlements++; } },
    developLand: { run: async (options: unknown) => { received = options; return { ok: false, status: "failed", errorCode: "DEVELOPMENT_PLAN_STALE", message: "plot unavailable" }; } },
    watchdog: { record: (...args: unknown[]) => { charges.push(String(args)); } },
  } as unknown as TaskDispatcherOptions);
  const planned = { kind: "tidy", plot: "48,32" };
  const t = task({ type: "develop_land", source: "background", parameters: planned });
  const internals = d as any;
  const result = await internals.runSkill(t);
  assert.deepEqual(received.planned, planned);
  internals.recordOutcome(t, result);
  internals.settleResult(t, result);
  assert.equal(charges.length, 0, "an obsolete plan neither succeeds nor fails a different action");
  assert.equal(cancellations, 1);
  assert.equal(settlements, 1);
  received = undefined;
  const legacy = await internals.runSkill(task({ type: "develop_land", source: "background", parameters: {} }));
  assert.equal(legacy.errorCode, "DEVELOPMENT_PLAN_STALE");
  assert.equal(received, undefined, "unidentified legacy task cannot mutate freshly selected work");
  d.dispose();
});

test("a failure that explains its shortage carries the explanation and announces a blocker", () => {
  const bus = new EventBus();
  const failed: string[] = [];
  const blockers: unknown[] = [];
  bus.on("task.blocker", ({ blocker }) => blockers.push(blocker));
  const d = new TaskDispatcher({
    bus,
    scheduler: { failActive: (message: string) => { failed.push(message); } },
  } as unknown as TaskDispatcherOptions);
  const blocker = { need: { item: "glass", count: 18 }, missing: [{ item: "sand", count: 18, via: "gather" }], canFix: true };
  (d as any).settleResult(task({ type: "craft_item", source: "user" }), { ok: false, status: "failed", errorCode: "INSUFFICIENT_MATERIALS", message: "need 18 more sand and craft mode does not mine", retryable: false, data: { blocker } });
  assert.deepEqual(failed, ["Need 18 glass; missing 18 sand. I can gather it."]);
  assert.deepEqual(blockers, [blocker]);
  d.dispose();
});

test("cobblestone deep under home counts as the bot's own fill; near the surface it stays protected", () => {
  // 2026-12-09 10:14 and 10:25: iron runs stopped at cobblestone 29 blocks
  // under home, refused by the home protection.
  const home = { y: 66 };
  assert.equal(deepOwnFill("cobblestone", 37, home), true);
  assert.equal(deepOwnFill("minecraft:cobbled_deepslate", -10, home), true);
  assert.equal(deepOwnFill("cobblestone", 60, home), false, "the base and its foundations");
  assert.equal(deepOwnFill("stone_bricks", 20, home), false, "only rough fill");
  assert.equal(deepOwnFill("cobblestone", 20, null), false);
});

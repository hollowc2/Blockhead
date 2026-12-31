import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { WorldActionExecutor } from "../agent/world-actions.js";
import { stopWorldPrimitives } from "../agent/world-actions.js";
import { climbToward, creativeFlyToAndWait, digToolKind, thriftyPickaxe, hasRoof, nearestShore, reachableShorePath, stepOffPerch, swimToShore, followPlayer, dropAhead, raceTrip, stepOffPartialBlock, travelAndWait, unwedge, avoidStuckCell, stuckCellCost, travelHomeAndWait, walkToward, equipDigTool, setPickaxeFallback, SWIM_COST, routeEnds, plannedFixtureTouches, plannedHazardDigs, withinGoalRange, ownEscapeCells, boxedInByOwnBlocks, setOwnBlockOracle, doorBlocksPassage } from "./movement.js";
import { openReachableDoor, configureMovements, walledOffFromHome, withPathfinderDigging } from "./movement.js";
import prismarineBlock from "prismarine-block";
import pathfinderPkg from "mineflayer-pathfinder";
import { createRequire } from "node:module";
const requireLib = createRequire(import.meta.url);
const AStar = requireLib("mineflayer-pathfinder/lib/astar.js");
const Move = requireLib("mineflayer-pathfinder/lib/move.js");

function closedDoorBot() {
  const pos = new Vec3(2, 64, 0);
  const opened = [false, false];
  let activations = 0;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" },
    entity: { position: new Vec3(0.5, 64, 0.5) }, collectBlock: {},
    canSeeBlock: () => true,
    findBlocks: () => [pos],
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const half = at.y - pos.y;
      if (at.x === pos.x && at.z === pos.z && (half === 0 || half === 1)) {
        return { name: "oak_door", position: at, boundingBox: "block", getProperties: () => ({ half: half === 0 ? "lower" : "upper", open: opened[half] }) };
      }
      return { name: at.y < 64 ? "stone" : "air", position: at, boundingBox: at.y < 64 ? "block" : "empty" };
    },
    activateBlock: async () => { activations++; opened[0] = true; opened[1] = true; },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => {} },
  };
  return { bot, opened, get activations() { return activations; } };
}

test("a rejected short route opens a visible wooden door and replans", async () => {
  const h = closedDoorBot();
  let trips = 0;
  h.bot.pathfinder.goto = async () => {
    trips++;
    if (!h.opened.every(Boolean)) throw new Error("NoPath");
    h.bot.entity.position.set(5, 64, 0);
  };
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("closed-door", signal, () => travelAndWait(h.bot as never, { x: 5, y: 64, z: 0 }, { signal, range: 1, timeoutMs: 2000 }));
  assert.equal(result.status, "arrived");
  assert.equal(h.activations, 1);
  assert.equal(trips, 2);
});

test("door interactions require visibility and reach", async () => {
  const h = closedDoorBot();
  const signal = new AbortController().signal;
  await new WorldActionExecutor().run("hidden-door", signal, async () => {
    h.bot.canSeeBlock = () => false;
    assert.equal(await openReachableDoor(h.bot as never, signal), false);
    h.bot.canSeeBlock = () => true;
    h.bot.entity.position.set(20, 64, 0);
    assert.equal(await openReachableDoor(h.bot as never, signal), false);
  });
  assert.equal(h.activations, 0);
});

test("a closed door just out of reach is walked to before opening", async () => {
  const h = closedDoorBot();
  h.bot.entity.position.set(-3.5, 64, 4.5);
  const goals: Array<{ x: number; y: number; z: number }> = [];
  (h.bot.pathfinder as { goto: unknown }).goto = async (goal: { x: number; y: number; z: number }) => {
    goals.push({ x: goal.x, y: goal.y, z: goal.z });
    h.bot.entity.position.set(1.5, 64, 0.5);
  };
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("far-door", signal, () => openReachableDoor(h.bot as never, signal));
  assert.equal(result, true);
  assert.deepEqual(goals, [{ x: 2, y: 64, z: 0 }]);
  assert.equal(h.activations, 1);
});

test("a door opened for a route is closed behind the bot once it is through", async () => {
  const h = closedDoorBot();
  const ticks = new EventEmitter();
  let clicks = 0;
  Object.assign(h.bot, { on: ticks.on.bind(ticks), removeListener: ticks.removeListener.bind(ticks) });
  h.bot.activateBlock = async () => { clicks++; const open = !h.opened[0]; h.opened[0] = open; h.opened[1] = open; };
  const signal = new AbortController().signal;
  await new WorldActionExecutor().run("door-etiquette", signal, async () => {
    assert.equal(await openReachableDoor(h.bot as never, signal), true);
    h.bot.entity.position.set(2.5, 64, 0.5);
    ticks.emit("physicsTick");
    assert.equal(clicks, 1, "still in the doorway");
    h.bot.entity.position.set(4.5, 64, 0.5);
    ticks.emit("physicsTick");
    ticks.emit("physicsTick");
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  assert.equal(clicks, 2);
  assert.deepEqual(h.opened, [false, false]);
  assert.equal(ticks.listenerCount("physicsTick"), 0);
});

test("a door opened from across the room stays open until the bot has walked through it", async () => {
  const h = closedDoorBot();
  h.bot.entity.position.set(-1.5, 64, 0.5);
  const ticks = new EventEmitter();
  let clicks = 0;
  Object.assign(h.bot, { on: ticks.on.bind(ticks), removeListener: ticks.removeListener.bind(ticks) });
  h.bot.activateBlock = async () => { clicks++; const open = !h.opened[0]; h.opened[0] = open; h.opened[1] = open; };
  const signal = new AbortController().signal;
  await new WorldActionExecutor().run("door-across-room", signal, async () => {
    assert.equal(await openReachableDoor(h.bot as never, signal), true);
    ticks.emit("physicsTick");
    assert.equal(clicks, 1, "not shut in the bot's face before it moves");
    h.bot.entity.position.set(0.5, 64, 0.5);
    ticks.emit("physicsTick");
    assert.equal(clicks, 1, "still on the side it opened from");
    h.bot.entity.position.set(4.5, 64, 0.5);
    ticks.emit("physicsTick");
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  assert.equal(clicks, 2);
  assert.deepEqual(h.opened, [false, false]);
});

test("a door click without both server-observed open halves does not release the route", async () => {
  const h = closedDoorBot();
  h.bot.activateBlock = async () => { h.opened[0] = true; };
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("refused-door", signal, () => openReachableDoor(h.bot as never, signal));
  assert.equal(result, false);
});

test("cancelled movement waits for the underlying pathfinder promise to settle", async () => {
  const events: string[] = [];
  let resolveGoto!: () => void;
  const goto = new Promise<void>((resolve) => { resolveGoto = resolve; });
  // Wait for the stop itself, not a fixed sleep: under full-suite load the
  // 5 ms timeout had not fired after 15 ms and the test flaked.
  const stopped = Promise.withResolvers<void>();
  const bot = { pathfinder: { stop: () => { events.push("stop"); stopped.resolve(); } } } as never;
  const executor = new WorldActionExecutor();
  const trip = executor.run("movement-test", new AbortController().signal, () => raceTrip(
    bot,
    goto.then(() => { events.push("goto-settled"); return { status: "arrived" as const }; }),
    { timeoutMs: 5 },
  ));

  await stopped.promise;
  assert.deepEqual(events, ["stop"]);
  resolveGoto();
  assert.deepEqual(await trip, { status: "timed_out" });
  assert.deepEqual(events, ["stop", "goto-settled"]);
});

test("repeated jumps with no horizontal progress release the trip for escape recovery", async () => {
  const events = new EventEmitter();
  const position = new Vec3(10000.5, 75, 10000.5);
  const target = { x: 10001, y: 76, z: 10000 };
  const bot = Object.assign(events, {
    entity: { position, velocity: new Vec3(0, 0, 0), onGround: false },
    pathfinder: { goal: null, isMoving: () => false, stop: () => {} },
  });
  const trip = Promise.withResolvers<{ status: "arrived" }>();
  const signal = new AbortController().signal;
  const result = new WorldActionExecutor().run("jump-oscillation", signal, () => raceTrip(bot as never, trip.promise, { signal, timeoutMs: 3000 }));
  await new Promise(resolve => setImmediate(resolve));
  events.emit("path_update", { status: "success", path: [target] });
  for (const y of [75, 75.42, 75, 75.42]) {
    position.y = y;
    events.emit("path_reset", "stuck");
  }
  assert.ok(stuckCellCost(target) > 0, "jump oscillation must not reset the failed-step counter");
  trip.resolve({ status: "arrived" });
  assert.equal((await result).status, "failed");
});

test("repeated scaffold failures release a trip and penalize the failed step", async () => {
  const events = new EventEmitter();
  const target = { x: 11001, y: 76, z: 11000 };
  const bot = Object.assign(events, {
    entity: { position: new Vec3(11000.5, 75, 11000.5) },
    pathfinder: { goal: null, stop: () => {} },
  });
  const trip = Promise.withResolvers<{ status: "arrived" }>();
  const signal = new AbortController().signal;
  const result = new WorldActionExecutor().run("scaffold-recovery", signal, () =>
    raceTrip(bot as never, trip.promise, { signal, timeoutMs: 3000 }));
  await new Promise(resolve => setImmediate(resolve));
  const failPlacement = (x: number): void => {
    const node = { ...target, toPlace: [{ x, y: 75, z: 11000, dx: 1, dy: 0, dz: 0 }] };
    events.emit("path_update", { status: "success", path: [node] });
    node.toPlace.shift();
    events.emit("path_reset", "place_error");
  };
  failPlacement(11002);
  failPlacement(11000);
  failPlacement(11000);
  assert.equal(stuckCellCost(target), 0, "a different placement does not count toward the retry limit");
  failPlacement(11000);
  assert.ok(stuckCellCost(target) > 0);
  trip.resolve({ status: "arrived" });
  assert.deepEqual(await result, {
    status: "failed", error: "pathfinder repeatedly failed to place scaffolding", reason: "path.stalled",
  });
});

test("airborne place_error bursts coalesce within one jump but repeated spaced failures still abort", async () => {
  const events = new EventEmitter();
  const target = { x: 11101, y: 76, z: 11100 };
  let clock = 0;
  const bot = Object.assign(events, {
    entity: { position: new Vec3(11100.5, 75.2, 11100.5), onGround: false },
    pathfinder: { goal: null, stop: () => {} },
  });
  const trip = Promise.withResolvers<{ status: "arrived" }>();
  const signal = new AbortController().signal;
  const result = new WorldActionExecutor().run("airborne-scaffold-debounce", signal, () =>
    raceTrip(bot as never, trip.promise, { signal, timeoutMs: 3000, now: () => clock }));
  await new Promise(resolve => setImmediate(resolve));
  const failPlacement = (atMs: number): void => {
    clock = atMs;
    const node = { ...target, toPlace: [{ x: 11100, y: 75, z: 11100, dx: 1, dy: 0, dz: 0 }] };
    events.emit("path_update", { status: "success", path: [node] });
    node.toPlace.shift();
    events.emit("path_reset", "place_error");
  };
  for (const t of [0, 40, 90, 150]) failPlacement(t);
  assert.equal(stuckCellCost(target), 0, "rapid airborne place_error burst within 400ms coalesces into 1 attempt");
  failPlacement(450);
  assert.equal(stuckCellCost(target), 0, "second spaced failure does not yet abort");
  failPlacement(900);
  assert.ok(stuckCellCost(target) > 0, "third spaced failure penalizes the cell");
  trip.resolve({ status: "arrived" });
  assert.deepEqual(await result, {
    status: "failed", error: "pathfinder repeatedly failed to place scaffolding", reason: "path.stalled",
  });
});

test("a replaced follow goal cannot be stopped by the stale goal signal", async () => {
  const registry = minecraftData("1.21.11");
  const calls: string[] = [];
  const bot = {
    registry,
    entity: { position: new Vec3(0, 64, 0) },
    players: { alice: { entity: { position: new Vec3(10, 64, 0) } } },
    collectBlock: {},
    pathfinder: {
      setMovements: () => undefined,
      setGoal: (goal: unknown) => calls.push(goal === null ? "clear" : "goal"),
      stop: () => calls.push("stop"),
      goto: async () => undefined,
    },
  } as any;
  const firstController = new AbortController();
  await new WorldActionExecutor().run("follow-first", firstController.signal, async () => {
    assert.deepEqual((await followPlayer(bot, "alice")).ok, true);
  });
  await stopWorldPrimitives(bot);

  const secondController = new AbortController();
  await new WorldActionExecutor().run("follow-second", secondController.signal, async () => {
    assert.deepEqual((await followPlayer(bot, "alice")).ok, true);
  });
  const beforeStaleAbort = calls.length;
  firstController.abort(new Error("stale follow replaced"));
  assert.equal(calls.length, beforeStaleAbort);
  await stopWorldPrimitives(bot);
  assert.deepEqual(calls, ["goal", "stop", "clear", "goal", "stop", "clear"]);
});

test("home navigation recognizes the GoalNear boundary without routing forever", async () => {
  const registry = minecraftData("1.21.11");
  let gotoCalls = 0;
  const bot = {
    registry,
    game: { dimension: "overworld" },
    entity: { position: new Vec3(-43.5, -35, 0.5) },
    collectBlock: {},
    pathfinder: {
      setMovements: () => undefined,
      goto: async () => { gotoCalls += 1; },
      stop: () => undefined,
    },
  } as any;

  const controller = new AbortController();
  const result = await new WorldActionExecutor().run("home-boundary", controller.signal, () =>
    travelHomeAndWait(bot, { x: -46, y: 84, z: 0, dimension: "overworld" }, { signal: controller.signal }),
  );

  assert.deepEqual(result, { status: "already_there" });
  assert.equal(gotoCalls, 0);
});

test("home arrival targets a verified interior floor beneath a low roof", async () => {
  const position = new Vec3(73, 98, 51);
  const heights: number[] = [];
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position },
    blockAt: (at: Vec3) => {
      const house = Math.abs(at.x - 65) <= 3 && Math.abs(at.z - 51) <= 3;
      const solid = house ? at.y <= 96 || at.y === 99 || at.y === 102 : at.y <= 97;
      return { position: at, name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
    },
    clearControlStates: () => {}, setControlState: () => {}, lookAt: async () => {},
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number; goals?: Array<{ x: number; y: number; z: number }> }) => {
        const target = goal.goals?.[0] ?? goal;
        heights.push(target.y); position.set(target.x + 0.5, target.y, target.z + 0.5);
      },
    },
  } as never;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("sheltered-home", signal, () => travelHomeAndWait(bot, { x: 65, y: 100, z: 51, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.deepEqual(heights, [100], "the roof at 103 is not the arrival floor");
  position.set(65, 97, 51);
  const fromCellar = await new WorldActionExecutor().run("cellar-home", signal, () => travelHomeAndWait(bot, { x: 65, y: 100, z: 51, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(fromCellar.status, "arrived", "a cellar under home must not count as already arrived");
  assert.deepEqual(heights, [100, 100], "both approaches reach the interior floor beside the bed and storage");
  position.set(65, 97, 51);
  const stuck = bot as unknown as { health: number; pathfinder: { goto: () => Promise<void> } };
  stuck.health = 9; // A low-health bot must report failure rather than attempt a perch rescue.
  stuck.pathfinder.goto = async () => {};
  const blocked = await new WorldActionExecutor().run("cellar-no-progress", signal, () => travelHomeAndWait(bot, { x: 65, y: 100, z: 51, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(blocked.status, "failed", "empty-path/no-progress cannot claim cellar arrival");
});

test("a trip cut short by a pause reports aborted, not an unreachable destination", async () => {
  const registry = minecraftData("1.21.11");
  let paused = false;
  const bot = {
    registry,
    game: { dimension: "overworld" },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: () => null,
    collectBlock: {},
    pathfinder: {
      setMovements: () => undefined,
      // The self-defense reflex pauses the task and replaces the goal before
      // the trip's next shouldAbort poll.
      goto: async () => { paused = true; throw new Error("GoalChanged: The goal was changed before it could be completed!"); },
      stop: () => undefined,
      setGoal: () => undefined,
    },
  } as any;

  const controller = new AbortController();
  const result = await new WorldActionExecutor().run("paused-trip", controller.signal, () =>
    travelAndWait(bot, { x: 6, y: 64, z: 0 }, { range: 1, timeoutMs: 5_000, shouldAbort: () => paused }),
  );

  assert.deepEqual(result, { status: "aborted" });
});

test("a destination far below the bot switches to its real Y once horizontally close", async () => {
  const position = new Vec3(0, 94, 0);
  const legs: { x: number; y: number; z: number }[] = [];
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position, onGround: true },
    blockAt: (at: Vec3) => ({ position: at, name: at.y <= 93 ? "stone" : "air", boundingBox: at.y <= 93 ? "block" : "empty" }),
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number }) => { legs.push({ x: goal.x, y: goal.y, z: goal.z }); position.set(goal.x, goal.y, goal.z); },
    },
  } as never;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("deep-destination", signal, () => travelAndWait(bot, { x: 120, y: 35, z: 0 }, { signal, range: 1, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.deepEqual(legs, [{ x: 48, y: 94, z: 0 }, { x: 96, y: 94, z: 0 }, { x: 120, y: 35, z: 0 }]);
});

test("creative flight sends packets and detects arrival without a move event", async () => {
  const packets: Array<{ x: number; y: number; z: number }> = [];
  const bot = {
    entity: { position: new Vec3(0, -60, 0) },
    creative: { startFlying: () => undefined, stopFlying: () => undefined },
    _client: { write: (_name: string, packet: { x: number; y: number; z: number }) => packets.push(packet) },
    supportFeature: () => true,
    physics: { gravity: 0 },
  } as any;
  const controller = new AbortController();
  const result = await new WorldActionExecutor().run("creative-arrival", controller.signal, () =>
    creativeFlyToAndWait(bot, { x: 2, y: -56, z: 0 }, { timeoutMs: 1_000, signal: controller.signal }),
  );
  assert.deepEqual(result, { status: "arrived" });
  assert.ok(packets.length > 0);
  assert.ok(bot.entity.position.distanceTo(new Vec3(2, -56, 0)) <= 0.75);
});

test("creative flight has a bounded timeout and cancellation", async () => {
  const bot = {
    entity: { position: new Vec3(0, -60, 0) },
    creative: { startFlying: () => undefined, stopFlying: () => undefined },
    _client: { write: () => undefined },
    supportFeature: () => true,
    physics: { gravity: 0 },
  } as any;
  const timeoutController = new AbortController();
  const timedOut = await new WorldActionExecutor().run("creative-timeout", timeoutController.signal, () =>
    creativeFlyToAndWait(bot, { x: 100, y: -60, z: 0 }, { timeoutMs: 110, signal: timeoutController.signal }),
  );
  assert.deepEqual(timedOut, { status: "timed_out" });

  const leaseController = new AbortController();
  const cancelController = new AbortController();
  const cancelled = new WorldActionExecutor().run("creative-cancel", leaseController.signal, () =>
    creativeFlyToAndWait(bot, { x: 100, y: -60, z: 0 }, { timeoutMs: 1_000, signal: cancelController.signal }),
  );
  setTimeout(() => cancelController.abort(), 10);
  assert.deepEqual(await cancelled, { status: "aborted" });
});

test("walkToward returns on abort even when a dig never settles (death mid-dig)", async () => {
  const events: string[] = [];
  const stone = { name: "stone", boundingBox: "block", hardness: 1.5, position: new Vec3(1, 64, 0) };
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    inventory: { items: () => [] },
    blockAt: (pos: Vec3) => (pos.x === 1 && pos.y === 64 && pos.z === 0 ? stone : null),
    lookAt: async () => undefined,
    // Mineflayer settles a dig only on a block update to air, which never
    // arrives once the bot has died and respawned.
    dig: () => { events.push("dig"); return new Promise<void>(() => undefined); },
    stopDigging: () => events.push("stopDigging"),
    clearControlStates: () => undefined,
    setControlState: () => undefined,
  } as any;
  const controller = new AbortController();
  const walk = walkToward(bot, { x: 20, y: 64, z: 0 }, { signal: controller.signal, timeoutMs: 60_000 });
  while (!events.includes("dig")) await new Promise((resolve) => setTimeout(resolve, 20));
  const abortedAt = Date.now();
  controller.abort(new Error("task paused"));
  const result = await walk;
  assert.equal(result.arrived, false);
  assert.ok(Date.now() - abortedAt < 500, "walkToward must not wait on the wedged dig");
  assert.deepEqual(events, ["dig", "stopDigging"]);
});

test("a bot standing on the home chest walks off it before planning a trip", async () => {
  const { Vec3 } = await import("vec3");
  const position = new Vec3(65.5, 97.875, 49.5);
  const controls: string[] = [];
  const blockAt = (p: InstanceType<typeof Vec3>) => {
    const key = `${p.x},${p.y},${p.z}`;
    if (key === "65,97,49") return { name: "chest", boundingBox: "block" };
    if (p.y <= 96) return { name: "grass_block", boundingBox: "block" };
    return { name: "air", boundingBox: "empty" };
  };
  const bot = {
    entity: { position },
    blockAt,
    lookAt: async () => undefined,
    setControlState: (control: string, on: boolean) => {
      controls.push(`${control}:${on}`);
      if (on) position.x = 66.5; // walking east lands on open ground
    },
  } as never;
  await stepOffPartialBlock(bot);
  assert.deepEqual(controls, ["forward:true", "forward:false"]);
});

test("dropAhead sees a valley past a bridge edge and level ground", async () => {
  const { Vec3 } = await import("vec3");
  const ground = (groundY: (x: number) => number) => ({
    blockAt: (p: InstanceType<typeof Vec3>) => (p.y <= groundY(p.x) ? { name: "dirt", boundingBox: "block" } : { name: "air", boundingBox: "empty" }),
  }) as never;
  // Standing on a bridge at feet y=97 (block 96 under x<=82), valley floor at 71 beyond.
  const bridge = ground((x) => (x <= 82 ? 96 : 71));
  assert.ok(dropAhead(bridge, new Vec3(82.5, 97, 0.5), new Vec3(90, 97, 0.5)) > 3);
  const flat = ground(() => 96);
  assert.equal(dropAhead(flat, new Vec3(82.5, 97, 0.5), new Vec3(90, 97, 0.5)), 0);
});

test("unwedge moves a bot pinned on a block face toward its cell centre", async () => {
  const { Vec3 } = await import("vec3");
  const entity = { position: new Vec3(43.86, 91.42, -2.3), velocity: new Vec3(0.1, 0, 0.1), onGround: false };
  unwedge({ entity } as never);
  assert.ok(Math.abs(entity.position.z - -2.38) < 1e-9, "off the z=-2 face by 0.08");
  assert.ok(Math.abs(entity.position.x - 43.78) < 1e-9);
  assert.equal(entity.velocity.x, 0);
});

test("a cell the pathfinder kept failing costs extra for a few minutes", () => {
  avoidStuckCell({ x: 44.2, y: 92, z: -2.7 }, 1_000);
  assert.ok(stuckCellCost({ x: 44, y: 92, z: -3 }, 2_000) > 0);
  assert.ok(stuckCellCost({ x: 45, y: 93, z: -2 }, 2_000) > 0, "its neighbours too");
  assert.equal(stuckCellCost({ x: 50, y: 92, z: -3 }, 2_000), 0);
  assert.equal(stuckCellCost({ x: 44, y: 92, z: -3 }, 1_000 + 4 * 60_000), 0, "expires");
});

/** A solid-stone world with the given air cells; digging turns a cell to air. */
function stoneWorld(air: Vec3[], extra: Record<string, string> = {}) {
  const open = new Set(air.map((cell) => cell.toString()));
  const blockAt = (pos: Vec3) => {
    const at = pos.floored();
    const key = at.toString();
    const name = extra[key] ?? (open.has(key) ? "air" : "stone");
    const solid = name !== "air" && !/water|lava/.test(name);
    return { name, position: at, boundingBox: solid ? "block" : "empty", hardness: solid ? 1.5 : 0, material: "mineable/pickaxe" };
  };
  return { open, blockAt };
}

test("a bot in a sealed pocket staircases up to the destination's height", async () => {
  // Live 2026-10-04: trapped at y=37, the walkToward stall detector climbed
  // ~1 block per 8 s and the watchdog cancelled the trip every 5 minutes.
  const world = stoneWorld([new Vec3(0, 60, 0), new Vec3(0, 61, 0)]);
  const position = new Vec3(0.5, 60, 0.5);
  const bot = {
    entity: { position },
    blockAt: world.blockAt,
    inventory: { items: () => [] },
    lookAt: async () => {},
    dig: async (block: { position: Vec3 }) => { world.open.add(block.position.toString()); },
    stopDigging: () => {},
    setControlState: () => {},
    pathfinder: {
      setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number }) => {
        // The one-block step succeeds when both cells of the step are open.
        if (!world.open.has(new Vec3(goal.x, goal.y, goal.z).toString()) || !world.open.has(new Vec3(goal.x, goal.y + 1, goal.z).toString())) throw new Error("blocked");
        position.x = goal.x + 0.5; position.y = goal.y; position.z = goal.z + 0.5;
      },
    },
  } as unknown as Parameters<typeof climbToward>[0];
  const gained = await climbToward(bot, { x: 20, y: 70, z: 0 }, (block) => block !== null && block.boundingBox === "block", () => {}, { deadline: Date.now() + 5_000 });
  assert.ok(gained >= 8, `gained ${gained}`);
  assert.ok(position.x > 5, "the stair heads toward the destination");
});

test("the staircase never opens a cell next to lava", async () => {
  // Lava sits over the head cell every step and the pillar would open, so
  // the climb must stop rather than dig.
  const world = stoneWorld([new Vec3(0, 60, 0), new Vec3(0, 61, 0)], { "(0, 63, 0)": "lava" });
  const dug: string[] = [];
  const bot = {
    entity: { position: new Vec3(0.5, 60, 0.5) },
    blockAt: world.blockAt,
    inventory: { items: () => [] },
    lookAt: async () => {},
    dig: async (block: { position: Vec3 }) => { dug.push(block.position.toString()); world.open.add(block.position.toString()); },
    stopDigging: () => {},
    setControlState: () => {},
    pathfinder: { setGoal: () => {}, goto: async () => { throw new Error("blocked"); } },
  } as unknown as Parameters<typeof climbToward>[0];
  await climbToward(bot, { x: 20, y: 70, z: 0 }, (block) => block !== null && block.boundingBox === "block", () => {}, { deadline: Date.now() + 2_000 });
  assert.deepEqual(dug, []);
});

test("the staircase never opens a cell with water beside it", async () => {
  // 2026-10-22 12:53: stairs dug into an aquifer's side at y=13 flooded and
  // drowned the bot. Water rings the shaft two blocks out, so every stair cell
  // touches it; only the straight-up shaft may be dug.
  const water: Record<string, string> = {};
  for (let y = 58; y <= 72; y++) for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) {
    if (Math.max(Math.abs(x), Math.abs(z)) === 2) water[new Vec3(x, y, z).toString()] = "water";
  }
  const world = stoneWorld([new Vec3(0, 60, 0), new Vec3(0, 61, 0)], water);
  const dug: string[] = [];
  const bot = {
    entity: { position: new Vec3(0.5, 60, 0.5) },
    blockAt: world.blockAt,
    inventory: { items: () => [] },
    lookAt: async () => {},
    dig: async (block: { position: Vec3 }) => { dug.push(block.position.toString()); world.open.add(block.position.toString()); },
    stopDigging: () => {},
    setControlState: () => {},
    pathfinder: { setGoal: () => {}, goto: async () => { throw new Error("blocked"); } },
  } as unknown as Parameters<typeof climbToward>[0];
  await climbToward(bot, { x: 20, y: 70, z: 0 }, (block) => block !== null && block.boundingBox === "block", () => {}, { deadline: Date.now() + 2_000 });
  assert.deepEqual(dug.filter((cell) => !cell.startsWith("(0, ") || !cell.endsWith(", 0)")), []);
});

test("dig tools follow the block's material, not its name", () => {
  assert.equal(digToolKind({ name: "andesite", material: "mineable/pickaxe" }), "pickaxe");
  assert.equal(digToolKind({ name: "coal_ore", material: "mineable/pickaxe" }), "pickaxe");
  assert.equal(digToolKind({ name: "dirt", material: "mineable/shovel" }), "shovel");
  assert.equal(digToolKind({ name: "oak_log", material: "mineable/axe" }), "axe");
  assert.equal(digToolKind({ name: "tuff" }), "pickaxe");
});

/** An open-air world: a perch column at (0, 0..top-1, 0) over flat ground at y=-1. */
function perchWorld(top: number, groundY: number, extra: Record<string, string> = {}) {
  return (pos: Vec3) => {
    const at = pos.floored();
    const name = extra[at.toString()] ?? (at.y <= groundY ? "stone" : at.x === 0 && at.z === 0 && at.y < top ? "cobblestone" : "air");
    const solid = name !== "air" && !/water|lava/.test(name);
    return { name, position: at, boundingBox: solid ? "block" : "empty", hardness: solid ? 2 : 0, material: "mineable/pickaxe" };
  };
}

test("in the open the climb never towers up", async () => {
  // 18:31 2026-10-04: climbToward pillared three blocks up in open air and
  // the bot sat stranded on its own cobblestone column for 10+ minutes.
  let placed = 0;
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    blockAt: perchWorld(0, 63),
    inventory: { items: () => [{ name: "cobblestone", count: 32 }] },
    lookAt: async () => {},
    dig: async () => {},
    equip: async () => {},
    placeBlock: async () => { placed += 1; },
    setControlState: () => {},
    pathfinder: { setGoal: () => {}, goto: async () => { throw new Error("blocked"); } },
  } as unknown as Parameters<typeof climbToward>[0];
  assert.equal(hasRoof(bot, new Vec3(0.5, 64, 0.5)), false);
  await climbToward(bot, { x: 20, y: 70, z: 0 }, (block) => block !== null && block.boundingBox === "block", () => {}, { deadline: Date.now() + 1_000 });
  assert.equal(placed, 0);
});

test("an enclosed bot without a pickaxe uses one overhead dig per pillar level", async () => {
  const position = new Vec3(0.5, 60, 0.5);
  const cleared = new Set<string>();
  const pillars = new Set<string>();
  let onGround = true;
  let digs = 0;
  let placed = 0;
  const bot = {
    entity: { position, get onGround() { return onGround; } },
    inventory: { items: () => [{ name: "cobblestone", count: 32 }] },
    blockAt: (at: Vec3) => {
      const pos = at.floored();
      const pillar = pillars.has(pos.toString());
      const air = !pillar && ((pos.x === 0 && pos.z === 0 && (pos.y === 60 || pos.y === 61)) || cleared.has(pos.toString()));
      return { name: air ? "air" : pillar ? "cobblestone" : "stone", position: pos, boundingBox: air ? "empty" : "block" };
    },
    lookAt: async () => {}, equip: async () => {},
    dig: async (block: { position: Vec3 }) => { assert.equal(onGround, true, "wait for landing before another dig"); digs++; cleared.add(block.position.toString()); },
    placeBlock: async (reference: { position: Vec3 }, face: Vec3) => { placed++; pillars.add(reference.position.plus(face).toString()); },
    setControlState: (control: string, on: boolean) => {
      if (control !== "jump") return;
      if (on) { position.y += 1; onGround = false; }
      else if (!onGround) setTimeout(() => { onGround = true; }, 10);
    },
    pathfinder: { goto: async () => assert.fail("no staircase jumps needed") },
  } as never;
  const signal = new AbortController().signal;
  const gained = await new WorldActionExecutor().run("barehand-shaft", signal, () => climbToward(bot, { x: 20, y: 68, z: 0 }, block => block?.name === "stone", () => {}, { signal, deadline: Date.now() + 3000 }));
  // Solid stone all the way up: still buried, so it climbs to the target height.
  assert.equal(gained, 8);
  assert.equal(digs, 8);
  assert.equal(placed, 8);
  assert.equal(position.x, 0.5);
});

function perchBot(health: number, blockAt: ReturnType<typeof perchWorld>) {
  const position = new Vec3(0.5, 3, 0.5); // on a 3-block column; ground at y=-2 is a 4-block drop
  const controls: Record<string, boolean> = {};
  const bot = {
    health,
    entity: { position, onGround: true },
    blockAt,
    lookAt: async () => {},
    clearControlStates: () => {},
    setControlState: (control: string, on: boolean) => {
      controls[control] = on;
      if (control === "forward" && on) { position.x = 1.5; position.y = 0; }
    },
  } as unknown as Parameters<typeof stepOffPerch>[0];
  return { bot, position };
}

test("a long trip rejected on a perch rescues before blind-walk fallback", async () => {
  const { bot, position } = perchBot(20, perchWorld(3, -2));
  const live = bot as any;
  live.registry = minecraftData("1.21.4");
  live.game = { dimension: "overworld" };
  live.collectBlock = {};
  let trips = 0;
  live.pathfinder = {
    setMovements: () => {}, stop: () => {}, setGoal: () => {},
    goto: async () => {
      trips += 1;
      if (trips === 1) throw new Error("NoPath: No path to the goal!");
      position.set(50, 0, 0);
    },
  };
  const controller = new AbortController();
  const result = await new WorldActionExecutor().run("perch-rejection", controller.signal, () =>
    travelAndWait(bot, { x: 50, y: 0, z: 0 }, { signal: controller.signal, timeoutMs: 3000 }),
  );
  assert.equal(result.status, "arrived");
  assert.equal(trips, 2);
});

test("a bot stranded on a perch steps off onto a landing within 5 blocks", async () => {
  const { bot, position } = perchBot(20, perchWorld(3, -2));
  assert.equal(await stepOffPerch(bot, { x: 50, z: 0 }), true);
  assert.equal(position.y, 0);
});

test("a perch whose floor is just past the pathfinder's drop limit is stepped off", async () => {
  // 2026-10-06 00:31-00:58: on its own scaffold pillar inside a cottage, three
  // blocks of air over the floor. The pathfinder measures that drop as 4
  // (feet to floor block) and refused it; the rescue counted 3 as safe for
  // the pathfinder and did nothing. The bot stood there half an hour.
  const { bot, position } = perchBot(20, perchWorld(3, -1));
  assert.equal(await stepOffPerch(bot, { x: 50, z: 0 }), true);
  assert.equal(position.y, 0);
});

test("a perch rescue refuses lava landings, deep drops, and low health", async () => {
  const lava: Record<string, string> = {};
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) lava[new Vec3(x, -2, z).toString()] = "lava";
  assert.equal(await stepOffPerch(perchBot(20, perchWorld(3, -2, lava)).bot, { x: 50, z: 0 }), false, "lava below");
  assert.equal(await stepOffPerch(perchBot(13, perchWorld(3, -5)).bot, { x: 50, z: 0 }), false, "7-block drop would leave less than 10 health");
  assert.equal(await stepOffPerch(perchBot(20, perchWorld(3, -12)).bot, { x: 50, z: 0 }), false, "drop exceeds the 13-block cap");
  assert.equal(await stepOffPerch(perchBot(6, perchWorld(3, -2)).bot, { x: 50, z: 0 }), false, "low health");
});

/** A pool of water (x < 3, y 58..59) with an andesite bank at x >= 3 whose top is y=59. */
function poolWorld(pos: Vec3) {
  const at = pos.floored();
  let name = "air";
  if (at.y < 58) name = "andesite";
  else if (at.x >= 3 && at.y <= 59) name = "andesite";
  else if (at.x < 3 && at.y <= 59) name = "water";
  const solid = name === "andesite";
  return { name, position: at, boundingBox: solid ? "block" : "empty" };
}

test("a bot treading water in a cave pool swims to the bank", async () => {
  // 18:59 2026-10-04: in a pool every route leg was noPath after one node and
  // the coal haul never reached the chest.
  const position = new Vec3(0.5, 59.4, 0.5);
  const entity = { position, onGround: false };
  const bot = {
    entity,
    blockAt: poolWorld,
    lookAt: async () => {},
    clearControlStates: () => {},
    setControlState: (control: string, on: boolean) => {
      if (control === "forward" && on) { position.x = 3.5; position.y = 60; entity.onGround = true; }
    },
  } as unknown as Parameters<typeof swimToShore>[0];
  const shore = nearestShore(bot, { x: 50, z: 0 });
  assert.ok(shore !== null && shore.x >= 3 && shore.y === 60, `shore ${shore}`);
  assert.equal(await swimToShore(bot, { x: 50, z: 0 }), true);
});

test("a water route to the bank rounds the corner instead of swimming through stone", () => {
  const water = new Set(["0,59,0", "0,59,1", "1,59,1"]);
  const bot = {
    entity: { position: new Vec3(0.5, 59.4, 0.5) },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const key = `${p.x},${p.y},${p.z}`;
      const name = water.has(key) ? "water" : (p.x === 2 && p.z === 1 && (p.y >= 59 && p.y <= 61)) ? (p.y === 59 ? "andesite" : "air") : "stone";
      return { name, position: p, boundingBox: name === "water" || name === "air" ? "empty" : "block" };
    },
  } as unknown as Parameters<typeof reachableShorePath>[0];
  const route = reachableShorePath(bot, { x: 50, z: 0 });
  assert.deepEqual(route?.map(cell => `${cell.x},${cell.y},${cell.z}`), ["0,59,0", "0,59,1", "1,59,1", "2,60,1"]);
});

test("a bot on dry ground is not sent swimming", async () => {
  const bot = { entity: { position: new Vec3(4.5, 60, 0.5), onGround: true }, blockAt: poolWorld } as unknown as Parameters<typeof swimToShore>[0];
  assert.equal(await swimToShore(bot, { x: 50, z: 0 }), false);
});

test("equipDigTool waits for the pickaxe before a stone dig, and never takes a pickaxe for an axe", async () => {
  const events: string[] = [];
  const items = [
    { name: "stone_sword" },
    { name: "wooden_pickaxe" },
    { name: "stone_pickaxe" },
    { name: "stone_axe" },
  ];
  const bot = {
    heldItem: items[0],
    inventory: { items: () => items },
    equip: async (item: { name: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      bot.heldItem = item;
      events.push(`equipped ${item.name}`);
    },
  } as any;
  const stone = { name: "stone", material: "mineable/pickaxe" } as any;
  await equipDigTool(bot, stone);
  // Live 18:20: the un-awaited swap left the sword in hand, 7.5 s per stone.
  assert.equal(bot.heldItem.name, "stone_pickaxe", "swap finished before the dig would start");
  await equipDigTool(bot, stone);
  assert.deepEqual(events, ["equipped stone_pickaxe"], "already held: no second swap");
  await equipDigTool(bot, { name: "oak_log", material: "mineable/axe" } as any);
  assert.equal(bot.heldItem.name, "stone_axe");
});

test("a pickaxe that broke mid-climb is replaced on the spot before the next stone cell", async () => {
  // Live 23:28:32: the wooden pickaxe broke on a stone staircase and every
  // later cell was dug by hand at 7.5 s, with 55 cobblestone and a table on hand.
  const items: { name: string }[] = [{ name: "cobblestone" }];
  let crafts = 0;
  const bot = {
    heldItem: items[0],
    inventory: { items: () => items },
    equip: async (item: { name: string }) => { bot.heldItem = item; },
  } as any;
  setPickaxeFallback(async () => { crafts += 1; items.push({ name: "stone_pickaxe" }); });
  try {
    const stone = { name: "stone", material: "mineable/pickaxe" } as any;
    await equipDigTool(bot, stone);
    assert.equal(crafts, 1);
    assert.equal(bot.heldItem.name, "stone_pickaxe");
    items.pop();
    await equipDigTool(bot, stone);
    assert.equal(crafts, 1, "at most one field craft a minute");
    await equipDigTool(bot, { name: "dirt", material: "mineable/shovel" } as any);
    assert.equal(crafts, 1, "no pickaxe craft for a shovel block");
  } finally {
    setPickaxeFallback(null);
  }
});

test("an unloaded home column does not send the trip to the stale stored home Y", async () => {
  // 19:43 2026-10-04: just spawned, home column unloaded, stored home y=86
  // under a surface at 98; the leg ended at y=86 and dug under the house.
  const registry = minecraftData("1.21.11");
  let homeLoaded = false;
  const goals: number[] = [];
  const solid = { name: "stone", boundingBox: "block" };
  const air = { name: "air", boundingBox: "empty" };
  const bot = {
    registry,
    game: { dimension: "overworld" },
    entity: { position: new Vec3(40.5, 98, 38.5), onGround: true },
    blockAt: (pos: Vec3) => (pos.x >= 60 && !homeLoaded ? null : pos.y < 98 ? solid : air),
    collectBlock: {},
    pathfinder: {
      setMovements: () => undefined,
      goto: async (goal: { x: number; y: number; z: number }) => {
        goals.push(goal.y);
        bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
        homeLoaded = true;
      },
      stop: () => undefined,
      setGoal: () => undefined,
    },
  } as any;

  const controller = new AbortController();
  const result = await new WorldActionExecutor().run("unloaded-home", controller.signal, () =>
    travelHomeAndWait(bot, { x: 65, y: 86, z: 51, dimension: "overworld" }, { signal: controller.signal, timeoutMs: 10_000 }),
  );

  assert.ok(goals.length > 0);
  assert.ok(goals.every((y) => y >= 95), `no leg aimed underground: ${goals.join(",")}`);
  assert.notEqual(result.status, "timed_out");
});

test("swimming costs enough that a lake is walked around", () => {
  // 2026-10-06 09:06, 09:21: drowned killed the bot crossing open water on
  // ordinary trips; at 4 per block a 40-block lake beat a 200-block detour.
  const lake = 40;
  const detour = 200;
  assert.ok(lake * (1 + SWIM_COST) > detour * 2, "a 40-block swim costs more than a 200-block walk round with climbs");
});

test("a healthy bot can escape a 7-block perch while retaining at least 10 health", async () => {
  assert.equal(await stepOffPerch(perchBot(20, perchWorld(3, -5)).bot, { x: 50, z: 0 }), true);
});

test("a failed home approach tries supported standing cells without tunneling under the house", async () => {
  const position = new Vec3(65.5, 102, 55.5);
  let trips = 0;
  let movements: any;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, entity: { position },
    blockAt: (at: Vec3) => {
      // The centre of this raised, roofed house is obstructed. Its verified
      // interior floor at 66,102,50 remains reachable from a different side.
      const p = at.floored();
      const solid = p.y === 105 || (p.x === 66 && p.z === 50 && p.y === 101)
        || (p.x === 65 && p.z === 51 && p.y === 102) || p.y <= 98;
      return { position: p, name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
    },
    pathfinder: {
      setMovements: (m: any) => { movements = m; }, stop: () => {}, setGoal: () => {},
      goto: async (goal: any) => {
        trips++;
        if (trips === 1) throw new Error("Timeout: Took too long to decide path to goal");
        assert.equal(movements.canDig, false);
        assert.deepEqual(movements.scafoldingBlocks, []);
        assert.ok(goal.goals.some((g: any) => g.x === 66 && g.y === 102 && g.z === 50));
        position.set(66.5,102,50.5);
      },
    },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("home-supported", signal, () => travelHomeAndWait(bot, { x:65,y:103,z:51,dimension:"overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.equal(trips, 2);
  assert.equal(movements.canDig, true, "temporary movement limits are restored");
});

test("an inaccessible home reports its entrance blocker without blind digging", async () => {
  const position = new Vec3(65.5,102,55.5);
  let trips = 0;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, entity: { position },
    blockAt: (at: Vec3) => ({ position: at, name: "oak_planks", boundingBox: "block" }),
    dig: async () => { assert.fail("home walls must not be dug"); },
    lookAt: async () => { assert.fail("blind walking must not start at an inaccessible house"); },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => { trips++; throw new Error("NoPath"); } },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("blocked-home",signal,()=>travelHomeAndWait(bot,{x:65,y:103,z:51,dimension:"overworld"},{signal,timeoutMs:3000}));
  assert.equal(result.status,"failed");
  assert.match((result as {error:string}).error,/entrance needs repair/);
  assert.equal(trips,1);
});

test("a tree canopy high over the home steps off instead of reporting the entrance", async () => {
  // 19:55 2026-11-03 to 10:50 2026-11-04: respawned on oak leaves at y=73
  // beside a y=59 home, every trip home failed "entrance needs repair".
  const position = new Vec3(29.5, 73, -44.5);
  let trips = 0;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, health: 20,
    entity: { position, onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = p.y <= 62 ? "dirt" : p.x === 29 && p.z === -45 && p.y <= 72 ? "oak_leaves" : "air";
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block", hardness: 0.2, material: "mineable/shovel" };
    },
    inventory: { items: () => [] },
    lookAt: async () => {}, clearControlStates: () => {},
    setControlState: (control: string, on: boolean) => { if (control === "forward" && on) position.set(28.5, 63, -44.5); },
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async () => {
        trips++;
        if (position.y > 70) throw new Error("NoPath: No path to the goal!");
        position.set(22.5, 63, -40.5);
      },
    },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("canopy-over-home", signal, () =>
    travelHomeAndWait(bot, { x: 22, y: 63, z: -40, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.doesNotMatch(String((result as { error?: string }).error), /entrance needs repair/);
  assert.ok(position.y < 70, "stepped down off the canopy");
});

test("a pocket two blocks under home is not satisfied by the wide final-leg goal", async () => {
  // 2026-11-08: at 22,48,-40 under a y=50 home the 3D GoalNear(range 3) was
  // already met, so every trip "arrived" without moving and failed no-progress.
  const { goals } = requireLib("mineflayer-pathfinder");
  const position = new Vec3(22.38, 48, -39.5);
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, health: 1,
    entity: { position, onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const pocket = p.x === 22 && p.z === -40 && p.y >= 48 && p.y <= 51;
      const roomFloor = p.x === 24 && p.z === -39 && p.y >= 50 && p.y <= 51;
      const solid = !pocket && !roomFloor && (p.y <= 47 || p.y === 49 || p.y === 50 || p.y === 51 || p.y === 52);
      return { position: p, name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty", hardness: 1.5 };
    },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { isEnd(node: { x: number; y: number; z: number }): boolean }) => {
        if (goal.isEnd(position.floored())) return; // the real pathfinder returns at once
        position.set(22.5, 50, -39.5);
      },
    },
  } as any;
  void goals;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("pocket-under-home", signal, () =>
    travelHomeAndWait(bot, { x: 22, y: 50, z: -40, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.equal(position.y, 50);
});

test("a cave far under the home column climbs out instead of reporting the entrance", async () => {
  // 18:24 2026-10-18: at y=25 under a y=103 home every trip home failed with
  // "entrance needs repair" and the staircase climb never ran.
  const position = new Vec3(65.5, 25, 47.5);
  const controller = new AbortController();
  let climbed = false;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, entity: { position, onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const solid = p.y <= 24 || (p.y >= 27 && p.y <= 102);
      return { position: p, name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty", hardness: 1.5 };
    },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
    lookAt: async () => { climbed = true; controller.abort(); },
    dig: async () => { climbed = true; controller.abort(); },
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto: async () => { throw new Error("NoPath"); } },
  } as any;
  // The fallback is aborted as soon as it starts moving the bot.
  const result = await new WorldActionExecutor().run("cave-under-home", controller.signal, () =>
    travelHomeAndWait(bot, { x: 65, y: 103, z: 51, dimension: "overworld" }, { signal: controller.signal, timeoutMs: 3000 }))
    .catch((err: unknown) => ({ status: "failed", error: String(err) }));
  assert.ok(climbed, "a recovery move ran under the home column");
  assert.doesNotMatch(String((result as { error?: string }).error), /entrance needs repair/);
});


test("action arrival recognizes fractional supported stance before an empty path and rejects wrong dimension", async () => {
  const h = closedDoorBot();
  h.bot.entity.position.set(112.5,96.9375,69.5483);
  let trips = 0;
  h.bot.pathfinder.goto = async () => { trips++; };
  const signal = new AbortController().signal;
  await new WorldActionExecutor().run("fractional-arrival", signal, async () => {
    const options = { signal, range:0, dimension:"overworld", arrivalCheck:()=>null };
    assert.equal((await travelAndWait(h.bot as never,{x:112.5,y:97,z:69.5},options)).status,"already_there");
    assert.equal((await travelAndWait(h.bot as never,{x:112.5,y:97,z:69.5},{...options,dimension:"the_nether"})).status,"wrong_dimension");
  });
  assert.equal(trips,0);
});

test("empty-path success cannot satisfy an infeasible action or repeat indefinitely", async () => {
  const h = closedDoorBot();
  let trips = 0;
  h.bot.pathfinder.goto = async () => { trips++; };
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("invalid-action-arrival", signal, () => travelAndWait(h.bot as never,{x:1,y:64,z:0},{signal,range:0,arrivalCheck:()=>"target outside actual eye reach"}));
  assert.deepEqual(result,{status:"failed",error:"arrival precondition: target outside actual eye reach",reason:"path.arrival_precondition"});
  assert.equal(trips,1);
});


test("installed GoalNear resolves the observed fractional pose as an empty-path goal", async () => {
  const { createRequire } = await import("node:module");
  const { goals } = createRequire(import.meta.url)("mineflayer-pathfinder");
  const goal = new goals.GoalNear(112.5,97,69.5,0);
  assert.equal(goal.isEnd({x:112,y:97,z:69}),true);
  assert.ok(new Vec3(112.5,96.9375,69.5483).distanceTo(new Vec3(112.5,97,69.5)) > .078);
});

test("creative transport cannot bypass action arrival or post-flight dimension checks", async () => {
  const signal = new AbortController().signal;
  const h = closedDoorBot();
  const bot = Object.assign(h.bot, {
    game:{dimension:"overworld",gameMode:"creative"},
    creative:{flyTo:async()=>{},startFlying:()=>{},stopFlying:()=>{}},
    physics:{gravity:0},supportFeature:()=>true,
    _client:{write:()=>{}},
  });
  await new WorldActionExecutor().run("creative-action-boundary",signal,async()=>{
    const failed = await travelAndWait(bot as never,{x:.5,y:64,z:.5},{signal,dimension:"overworld",arrivalCheck:()=>"unsupported action pose"});
    assert.deepEqual(failed,{status:"failed",error:"arrival precondition: unsupported action pose",reason:"path.arrival_precondition"});
    bot._client.write = () => {bot.game.dimension="the_nether";};
    const changed = await travelAndWait(bot as never,{x:.5,y:64,z:.5},{signal,dimension:"overworld",arrivalCheck:()=>"awaiting flight"});
    assert.equal(changed.status,"wrong_dimension");
  });
});

test("a transit leg landing inside distance range still requires action preconditions", async () => {
  const h = closedDoorBot();
  let trips = 0;
  h.bot.pathfinder.goto = async () => {trips++;h.bot.entity.position.set(120,64,0);};
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("transit-action-boundary",signal,()=>travelAndWait(h.bot as never,{x:120,y:64,z:0},{signal,range:2,arrivalCheck:()=>"target access obstructed"}));
  assert.deepEqual(result,{status:"failed",error:"arrival precondition: target access obstructed",reason:"path.arrival_precondition"});
  assert.equal(trips,1);
});

test("a route out of the house walks straight through the open doorway before turning", () => {
  // 18:13-18:37 2026-10-18: the plan left the doorway diagonally into the
  // open panel on its east edge and the bot stalled inside every trip out.
  const registry = minecraftData("1.21.4");
  const Block = (prismarineBlock as unknown as (r: unknown) => { fromProperties: (n: string, p: object, b: number) => any })(registry);
  const door = (half: string) => Block.fromProperties("birch_door", { facing: "south", half, open: "true", hinge: "left", powered: "false" }, 0);
  const at = (p: Vec3): any => {
    // Floor at y=0; a wall along z=1 with the doorway at x=0; the room is z<=0.
    if (p.y === 0) return Block.fromProperties("oak_planks", {}, 0);
    if (p.z === 1 && p.x === 0 && p.y <= 2) return door(p.y === 1 ? "lower" : "upper");
    if (p.z === 1 && p.y <= 2) return Block.fromProperties("birch_planks", {}, 0);
    return Block.fromProperties("air", {}, 0);
  };
  const bot: any = {
    registry, version: "1.21.4", game: { dimension: "overworld" }, entity: { position: new Vec3(0.5, 1, 0.5), height: 1.8 }, entities: {},
    inventory: { items: () => [], slots: [] }, pathfinder: { setMovements() {} },
    blockAt: (pos: Vec3) => { const p = pos.floored(); const b = Object.create(at(p)); b.position = p; return b; },
  };
  const movements = new pathfinderPkg.Movements(bot);
  configureMovements(bot, movements);
  movements.canDig = false;
  const result = new (AStar as any)(new (Move as any)(0, 1, 0, 0, 0), movements, new pathfinderPkg.goals.GoalBlock(3, 1, 4), 5_000, 5_000, -1).compute();
  assert.equal(result.status, "success");
  const path = [{ x: 0, z: 0 }, ...result.path as Array<{ x: number; z: number }>];
  const doorway = path.findIndex(node => node.x === 0 && node.z === 1);
  assert.ok(doorway > 0, "the route uses the doorway");
  assert.deepEqual([path[doorway - 1], path[doorway + 1]].map(node => node!.x), [0, 0], `straight in and out: ${JSON.stringify(path)}`);
});

test("a route never digs out the block a door stands on", () => {
  // door-closed-behind: a route tunnelling under the hut took the grass from
  // under its door, and the door dropped as an item.
  const registry = minecraftData("1.21.4");
  const Block = (prismarineBlock as unknown as (r: unknown) => { fromProperties: (n: string, p: object, b: number) => any })(registry);
  const at = (p: Vec3): any => {
    if (p.x === 0 && p.z === 3 && (p.y === 1 || p.y === 2)) return Block.fromProperties("oak_door", { facing: "south", half: p.y === 1 ? "lower" : "upper", open: "false", hinge: "left", powered: "false" }, 0);
    return Block.fromProperties(p.y <= 0 ? "grass_block" : "air", {}, 0);
  };
  const bot: any = {
    registry, version: "1.21.4", game: { dimension: "overworld" }, entity: { position: new Vec3(0.5, 1, 0.5), height: 1.8 }, entities: {},
    inventory: { items: () => [], slots: [] }, pathfinder: { setMovements() {}, bestHarvestTool: () => null },
    blockAt: (pos: Vec3) => { const p = pos.floored(); const b = Object.create(at(p)); b.position = p; return b; },
  };
  const movements = new pathfinderPkg.Movements(bot);
  configureMovements(bot, movements);
  const under = (x: number, z: number) => { const b = movements.getBlock(new Vec3(x, 0, z) as never, 0, 0, 0); return movements.safeToBreak(b); };
  assert.equal(under(0, 3), false, "the grass under the door stays");
  assert.equal(under(1, 3), true, "grass beside it is still fair game");
});

test("home arrival keeps the interior floor under a tall built roof", async () => {
  // The live base: floor at 97, plank roof at 102 and a chest left on top of it.
  const position = new Vec3(75, 97, 51);
  const heights: number[] = [];
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position },
    blockAt: (at: Vec3) => {
      const house = Math.abs(at.x - 65) <= 3 && Math.abs(at.z - 51) <= 3;
      const name = at.y <= 96 ? "dirt" : house && at.y === 102 ? "oak_planks" : house && at.y === 103 && at.x === 65 && at.z === 51 ? "chest" : "air";
      return { position: at, name, boundingBox: name === "air" ? "empty" : "block" };
    },
    clearControlStates: () => {}, setControlState: () => {}, lookAt: async () => {},
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number; goals?: Array<{ x: number; y: number; z: number }> }) => {
        const target = goal.goals?.[0] ?? goal;
        heights.push(target.y); position.set(target.x + 0.5, target.y, target.z + 0.5);
      },
    },
  } as never;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("tall-roof-home", signal, () => travelHomeAndWait(bot, { x: 65, y: 97, z: 51, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert(heights.length > 0 && heights.every((y) => y === 97), `routed to ${heights.join(",")}, not the floor at 97`);
});

test("a short trip that settles as arrived without moving is a failure", async () => {
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position: new Vec3(66.5, 97, 49.5) },
    blockAt: () => null,
    pathfinder: { setMovements: () => undefined, stop: () => undefined, setGoal: () => undefined, goto: async () => undefined },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("sealed-in", signal, () => travelAndWait(bot, { x: 103, y: 95, z: 33 }, { signal, range: 4, timeoutMs: 3000 }));
  assert.equal(result.status, "failed");
});

test("postprocessed open-door waypoints stay on the floor, with real collision shapes preserved", () => {
  const registry = minecraftData("1.21.4");
  const Block = (prismarineBlock as unknown as (r: unknown) => { fromProperties: (n: string, p: object, b: number) => any })(registry);
  let opened = true;
  const bot: any = Object.assign(new EventEmitter(), {
    registry, version: "1.21.4", game: { dimension: "overworld" }, entities: {},
    entity: { position: new Vec3(65.5, 100, 55.5), height: 1.8 },
    inventory: { items: () => [], slots: [] }, pathfinder: { setMovements: () => {} },
    blockAt: (p: Vec3) => {
      const at = p.floored();
      const name = at.x === 65 && at.z === 54 && [100, 101].includes(at.y) ? "birch_door" : at.y === 99 ? "oak_planks" : "air";
      const b = Block.fromProperties(name, name === "birch_door" ? { facing: "south", half: at.y === 100 ? "lower" : "upper", open: String(opened), hinge: "left", powered: "false" } : {}, 0);
      b.position = at;
      return b;
    },
  });
  const configured = new pathfinderPkg.Movements(bot);
  configureMovements(bot, configured);
  configureMovements(bot, new pathfinderPkg.Movements(bot));
  assert.equal(bot.listenerCount("path_update"), 1, "movement resets must not duplicate the hook");
  // Death 560 (2026-12-12): a retreat dropped 19 blocks into a flooded cave.
  assert.equal((configured as unknown as { infiniteLiquidDropdownDistance: boolean }).infiniteLiquidDropdownDistance, false, "drops into water are capped like any drop");
  const waypoint = () => ({ x: 65.703125, y: 101, z: 54.5, toBreak: [], toPlace: [] });
  const node = waypoint();
  bot.emit("path_update", { path: [node] });
  assert.deepEqual([node.x, node.y, node.z], [65.5, 100, 54.5]);
  assert.ok(bot.blockAt(new Vec3(65, 100, 54)).shapes.length > 0, "physics must retain the panel");
  opened = false;
  const closed = waypoint();
  bot.emit("path_update", { path: [closed] });
  assert.equal(closed.y, 101, "closed doors are still obstacles");
});

test("plain stone is dug with the stone pickaxe; the iron one is kept for what needs it", async () => {
  // 2026-10-22: 11 iron pickaxes crafted and 7 broken on stone, so the iron
  // never added up to armor.
  const items = [{ name: "iron_pickaxe", type: 2 }, { name: "stone_pickaxe", type: 1 }, { name: "iron_axe", type: 3 }];
  const stoneHarvestable = (type: number | null) => type === 1 || type === 2;
  const ironOnly = (type: number | null) => type === 2;
  assert.equal(thriftyPickaxe(items, { name: "stone", material: "mineable/pickaxe", canHarvest: stoneHarvestable })?.name, "stone_pickaxe");
  assert.equal(thriftyPickaxe(items, { name: "iron_ore", material: "mineable/pickaxe", canHarvest: stoneHarvestable })?.name, "stone_pickaxe");
  assert.equal(thriftyPickaxe(items, { name: "diamond_ore", material: "mineable/pickaxe", canHarvest: ironOnly }), null, "diamond needs the iron pickaxe");
  assert.equal(thriftyPickaxe(items, { name: "oak_log", material: "mineable/axe" }), null, "not a pickaxe block");
  assert.equal(thriftyPickaxe([items[0]!], { name: "stone", material: "mineable/pickaxe", canHarvest: stoneHarvestable }), null, "no stone pickaxe: fall back to the best");

  let held = { name: "stone_sword" };
  const bot = { get heldItem() { return held; }, inventory: { items: () => items }, equip: async (item: { name: string }) => { held = item; } } as any;
  await equipDigTool(bot, { name: "stone", material: "mineable/pickaxe", canHarvest: stoneHarvestable } as any);
  assert.equal(held.name, "stone_pickaxe");
});

test("solid wall corners require a cardinal step before turning", () => {
  const registry = minecraftData("1.21.4");
  const Block = (prismarineBlock as any)(registry);
  const bot: any = {
    registry, version: "1.21.4", game: { dimension: "overworld" },
    entity: { position: new Vec3(21.5, 68, 2.5), height: 1.8 }, entities: {},
    inventory: { items: () => [], slots: [] }, pathfinder: { setMovements() {} },
    blockAt: (pos: Vec3) => {
      const p = pos.floored();
      const name = p.y < 68 ? "grass_block" : p.x === 21 && p.z === 1 && p.y < 72 ? "birch_planks" : "air";
      const b = Block.fromProperties(name, {}, 0); b.position = p; return b;
    },
  };
  const movements = new pathfinderPkg.Movements(bot);
  configureMovements(bot, movements);
  const neighbors: any[] = [];
  movements.getMoveDiagonal(new (Move as any)(21,68,2,0,0), { x: -1, z: -1 }, neighbors);
  assert.equal(neighbors.length, 0, "the diagonal clips the protected wall corner");
  const route = new (AStar as any)(new (Move as any)(21,68,2,0,0), movements, new pathfinderPkg.goals.GoalBlock(20,68,0), 5000,5000,-1).compute();
  assert.equal(route.status, "success");
  assert.equal(route.path[0].z, 2, "step west before going north");
});

test("a failed homing attempt runs bounded local recovery once, preserving its failure", async () => {
  const { setHomingRecovery } = await import("./movement.js");
  const h = closedDoorBot();
  const signal = new AbortController().signal;
  let recoveries = 0;
  setHomingRecovery(async (_bot, recoverySignal) => { assert.equal(recoverySignal, signal); recoveries++; });
  try {
    await new WorldActionExecutor().run("blocked-home-recovery", signal, async () => {
      for (let i = 0; i < 2; i++) {
        const result = await travelHomeAndWait(h.bot as never, { x: 50, y: 64, z: 0, dimension: "overworld" }, { signal, timeoutMs: 0 });
        assert.equal(result.status, "timed_out");
      }
    });
    assert.equal(recoveries, 1, "cooldown prevents repeated supply work on the same bot");
  } finally { setHomingRecovery(null); }
});

test("a failed homing attempt does not restock when a pickaxe is carried", async () => {
  const { setHomingRecovery } = await import("./movement.js");
  const h = closedDoorBot();
  const bot = Object.assign(h.bot, { inventory: { items: () => [{ name: "stone_pickaxe" }] } });
  const signal = new AbortController().signal;
  let recoveries = 0;
  setHomingRecovery(async () => { recoveries++; });
  try {
    const result = await new WorldActionExecutor().run("equipped-home-recovery", signal, () =>
      travelHomeAndWait(bot as never, { x: 50, y: 64, z: 0, dimension: "overworld" }, { signal, timeoutMs: 0 }));
    assert.equal(result.status, "timed_out");
    assert.equal(recoveries, 0);
  } finally { setHomingRecovery(null); }
});

test("a log approach waits for landing before judging its digging stance", async () => {
  const h = closedDoorBot();
  (h.bot.entity as any).onGround = true;
  h.bot.pathfinder.goto = async () => {
    h.bot.entity.position.set(5.5,64.42,0.5);
    (h.bot.entity as any).onGround = false;
    setTimeout(() => { h.bot.entity.position.y = 64; (h.bot.entity as any).onGround = true; }, 50);
  };
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("landing-log", signal, () => travelAndWait(h.bot as never,
    { x:5,y:64,z:0 }, { signal, range:0, arrivalCheck: () => h.bot.entity.position.x < 5 ? "target outside actual eye reach" : (h.bot.entity as any).onGround ? null : "standing support does not match feet height" }));
  assert.equal(result.status, "arrived");
  assert.equal(h.bot.entity.position.y, 64);
});

test("a trip walled in under cover retries once through the bot's own cobblestone fill", async () => {
  const registry = minecraftData("1.21.4");
  const cobblestone = registry.blocksByName.cobblestone!.id;
  const position = new Vec3(22.5, 55, -41.5);
  let movements: any;
  const fillDiggable: boolean[] = [];
  const bot = {
    registry, game: { dimension: "overworld" }, collectBlock: {}, entity: { position, onGround: true },
    blockAt: (at: Vec3) => {
      // A pocket under the base: cobblestone walls and roof all round.
      const p = at.floored();
      const open = p.x === 22 && p.z === -42 && (p.y === 55 || p.y === 56);
      return { position: p, name: open ? "air" : "cobblestone", boundingBox: open ? "empty" : "block", getProperties: () => ({}) };
    },
    pathfinder: {
      setMovements: (m: any) => { movements = m; }, stop: () => {}, setGoal: () => {},
      goto: async () => {
        const diggable = !movements.blocksCantBreak.has(cobblestone);
        fillDiggable.push(diggable);
        if (!diggable) throw new Error("NoPath: No path to the goal!");
        position.set(30.5, 63, -42.5);
      },
    },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("dig-out", signal, () => travelAndWait(bot, { x: 30, y: 63, z: -42 }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.equal(fillDiggable.at(-1), true, "the retry may dig cobblestone");
  assert.equal(fillDiggable[0], false, "the first attempt may not");
  assert.equal(movements.blocksCantBreak.has(cobblestone), true, "cobblestone is protected again afterwards");
});

test("boxed into one cell beside home, the trip home digs out through the bot's own cobblestone fill", async () => {
  // 2026-12-08: a 1x1 pocket at 22,66,-42, two blocks from a 24,66,-43 home,
  // walled by planks, crafting tables and cobblestone under a plank roof.
  // The home route reported a blocked entrance, never NoPath, for 7 hours.
  const registry = minecraftData("1.21.4");
  const cobblestone = registry.blocksByName.cobblestone!.id;
  const position = new Vec3(22.5, 66, -41.5);
  const walls: Record<string, string> = {
    "21,-42": "oak_planks", "23,-42": "crafting_table", "22,-41": "crafting_table", "22,-43": "cobblestone",
  };
  let movements: any;
  const fillDiggable: boolean[] = [];
  const bot = {
    registry, game: { dimension: "overworld" }, collectBlock: {}, health: 20, entity: { position, onGround: true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const wall = (p.y === 66 || p.y === 67) ? walls[`${p.x},${p.z}`] : undefined;
      const name = p.y <= 65 || p.y === 68 ? "oak_planks" : wall ?? "air";
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block", hardness: 2, getProperties: () => ({}) };
    },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
    pathfinder: {
      setMovements: (m: any) => { movements = m; }, stop: () => {}, setGoal: () => {},
      goto: async () => {
        const diggable = !movements.blocksCantBreak.has(cobblestone) && movements.canDig;
        fillDiggable.push(diggable);
        if (!diggable) throw new Error("NoPath: No path to the goal!");
        position.set(23.5, 66, -42.5);
      },
    },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("boxed-in-home", signal, () =>
    travelHomeAndWait(bot, { x: 24, y: 66, z: -43, dimension: "overworld" }, { signal, timeoutMs: 5000 }));
  assert.equal(result.status, "arrived");
  assert.equal(fillDiggable[0], false, "the first attempt may not dig the fill");
  assert.equal(fillDiggable.at(-1), true, "the retry digs the cobblestone between the pocket and home");
  assert.equal(movements.blocksCantBreak.has(cobblestone), true, "cobblestone is protected again afterwards");
});

/**
 * A sealed 5x5 stone-brick hut centred on 0,0: shell from `floorY` to
 * `floorY + 4`, dirt under y=0 outside it. `loaded()` false reads as an
 * unloaded column (null), like the first moments after a spawn.
 */
function sealedHutBot(floorY: number, start: Vec3, goto: (goal: any) => Promise<void>, loaded: () => boolean = () => true) {
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {}, health: 20,
    entity: { position: start, onGround: true },
    blockAt: (at: Vec3) => {
      if (!loaded()) return null;
      const p = at.floored();
      const inHut = Math.abs(p.x) <= 2 && Math.abs(p.z) <= 2 && p.y >= floorY && p.y <= floorY + 4;
      const shell = inHut && (Math.abs(p.x) === 2 || Math.abs(p.z) === 2 || p.y === floorY || p.y === floorY + 4);
      const name = shell ? "stone_bricks" : inHut ? "air" : p.y < 0 ? "dirt" : "air";
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block", hardness: name === "dirt" ? 0.5 : 1.5 };
    },
    inventory: { items: () => [] },
    clearControlStates: () => {}, setControlState: () => {},
    pathfinder: { setMovements: () => {}, stop: () => {}, setGoal: () => {}, goto },
  } as any;
  return bot;
}

test("the cell just outside a sealed hut's wall is not home, however close", async () => {
  // Eval home-behind-wall: 2.55 blocks from the anchor, inside the 2.75
  // radius and at floor height, go_home reported completed from outside.
  const goals: any[] = [];
  const bot = sealedHutBot(-1, new Vec3(0.5, 0, -2.5), async (goal) => {
    goals.push(goal);
    throw new Error("Timeout: Took to long to decide path to goal!");
  });
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("outside-hut-wall", signal, () =>
    travelHomeAndWait(bot, { x: 0, y: 0, z: 0, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "failed");
  assert.equal((result as { reason?: string }).reason, "path.entrance_blocked");
  const targets = goals.flatMap((goal) => goal.goals ?? [goal]);
  assert.ok(targets.length > 0 && targets.every((g: any) => Math.abs(g.x) <= 1 && Math.abs(g.z) <= 1),
    `every approach demands an interior cell: ${JSON.stringify(targets.map((g: any) => [g.x, g.y, g.z]))}`);
});

test("a pocket dug under the hut floor is not home once the home column loads", async () => {
  // Eval home-entrance-blocked: the column was unloaded when the trip began,
  // the pathfinder tunnelled under the floor, and the stale 3-block height
  // accepted the pocket. Here home Y is the floor block itself.
  let loaded = false;
  let trips = 0;
  const bot = sealedHutBot(0, new Vec3(0.5, 0, -19.5), async () => {
    trips += 1;
    if (trips > 1) throw new Error("NoPath: No path to the goal!");
    loaded = true;
    bot.entity.position.set(0.5, -2, 0.5);
  }, () => loaded);
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("under-hut-floor", signal, () =>
    travelHomeAndWait(bot, { x: 0, y: 0, z: 0, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "failed");
  assert.equal((result as { reason?: string }).reason, "path.entrance_blocked");
});

test("a partial route that settles outside the hut wall reports the entrance, not no progress", async () => {
  // The real pathfinder resolves an empty partial path as arrived: from
  // beside the wall every leg "arrived" without moving.
  let trips = 0;
  const bot = sealedHutBot(-1, new Vec3(0.5, 0, -19.5), async () => {
    trips += 1;
    bot.entity.position.set(0.5, 0, -2.5);
  });
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("partial-outside-hut", signal, () =>
    travelHomeAndWait(bot, { x: 0, y: 0, z: 0, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "failed");
  assert.equal((result as { reason?: string }).reason, "path.entrance_blocked");
  assert.equal(trips, 2, "one leg, then one no-dig try for an interior cell");
});

test("walled off outside the back of a 7x7 house, travelHomeAndWait routes to the doorway first", async () => {
  const registry = minecraftData("1.21.4");
  const oakDoor = registry.blocksByName.oak_door!;
  const position = new Vec3(0.5, 0, -3.5);
  const visitedGoals: Array<{ x?: number; y?: number; z?: number; range?: number }> = [];
  const blockAt = (at: Vec3) => {
    const p = at.floored();
    if (p.x === 0 && p.z === 3 && (p.y === 0 || p.y === 1)) {
      return {
        position: p,
        name: "oak_door",
        boundingBox: "empty",
        hardness: 3,
        getProperties: () => ({ half: p.y === 0 ? "lower" : "upper", open: true }),
      };
    }
    const inHouse = Math.abs(p.x) <= 3 && Math.abs(p.z) <= 3 && p.y >= -1 && p.y <= 4;
    const shell = inHouse && (Math.abs(p.x) === 3 || Math.abs(p.z) === 3 || p.y === -1 || p.y === 4);
    const name = shell ? "oak_planks" : inHouse ? "air" : p.y < 0 ? "dirt" : "air";
    return { position: p, name, boundingBox: name === "air" ? "empty" : "block", hardness: name === "dirt" ? 0.5 : 1.5 };
  };
  const bot = {
    registry,
    game: { dimension: "overworld" },
    entity: { position, onGround: true, velocity: new Vec3(0, -0.078, 0) },
    blockAt,
    findBlocks: ({ matching }: { matching: number[] }) => matching.includes(oakDoor.id) ? [new Vec3(0, 0, 3)] : [],
    inventory: { items: () => [] },
    clearControlStates: () => {},
    setControlState: () => {},
    pathfinder: {
      setMovements: () => {},
      stop: () => {},
      setGoal: () => {},
      goto: async (goal: { x?: number; y?: number; z?: number; rangeSq?: number; goals?: Array<{ x?: number; y?: number; z?: number }> }) => {
        visitedGoals.push({ x: goal.x, y: goal.y, z: goal.z, range: goal.rangeSq });
        if (goal.x === 0 && goal.y === 0 && goal.z === 3 && goal.rangeSq === 1) {
          position.set(0.5, 0, 3.5);
          return;
        }
        if (position.z > 2) {
          position.set(0.5, 0, 0.5);
          return;
        }
        // Partial route stops outside the north wall without reaching home.
      },
    },
  } as any;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("doorway-waypoint-home", signal, () =>
    travelHomeAndWait(bot, { x: 0, y: 0, z: 0, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.ok(visitedGoals.some((g) => g.x === 0 && g.y === 0 && g.z === 3 && g.range === 1),
    `expected doorway waypoint goal, saw ${JSON.stringify(visitedGoals)}`);
});

test("furniture or a door between the bot and the home column is not a wall", () => {
  const blocks = new Map<string, string>([["0,64,1", "chest"], ["1,64,0", "oak_door"], ["1,65,0", "oak_door"]]);
  const bot = {
    blockAt: (at: Vec3) => {
      const name = blocks.get(`${at.x},${at.y},${at.z}`) ?? "air";
      return { position: at, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as any;
  const home = { x: 0, y: 64, z: 0 };
  assert.equal(walledOffFromHome(bot, home, { x: 0.5, y: 64, z: 2.5 }), false, "a chest blocks only the feet ray");
  assert.equal(walledOffFromHome(bot, home, { x: 2.5, y: 64, z: 0.5 }), false, "a closed door is the way in");
  blocks.set("0,65,1", "chest");
  assert.equal(walledOffFromHome(bot, home, { x: 0.5, y: 64, z: 2.5 }), false, "a lone pillar is walked around");
  for (const x of [-1, 1]) for (const y of [64, 65]) blocks.set(`${x},${y},1`, "cobblestone");
  assert.equal(walledOffFromHome(bot, home, { x: 0.5, y: 64, z: 2.5 }), true, "two high across the way is a wall");
});

test("a cell diagonal to home past a block's corner is not walled off (2026-11-30)", () => {
  // Home at 24,67,-43 with granite at 23,67 and a chest at 23,68 to its west:
  // the ray from 23.3,-43.5 clipped that column and every trip home failed.
  const blocks = new Map<string, string>([["23,67,-43", "granite"], ["23,68,-43", "chest"], ["25,67,-43", "cobblestone"]]);
  const bot = {
    blockAt: (at: Vec3) => {
      const name = blocks.get(`${at.x},${at.y},${at.z}`) ?? "air";
      return { position: at, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as any;
  const home = { x: 24, y: 67, z: -43 };
  assert.equal(walledOffFromHome(bot, home, { x: 23.31, y: 67, z: -43.48 }), false);
  assert.equal(walledOffFromHome(bot, home, { x: 22.5, y: 67, z: -43.46 }), false);
});

test("walled in on the home bed, the bot digs its own fill on the side with a floor and walks off", async () => {
  // 2026-12-09 12:10: cobblestone on three sides of the bed's head and low
  // planks over its foot; the bot woke on the bed and 180 trips an hour
  // failed "pathfinder reported arrival 32 blocks from the goal".
  const { Vec3 } = await import("vec3");
  const { WorldActionExecutor } = await import("../agent/world-actions.js");
  const position = new Vec3(25.5, 66.5625, -43.5);
  const world = new Map<string, string>(Object.entries({
    "24,66,-44": "white_bed", "25,66,-44": "white_bed", "24,68,-44": "oak_planks",
    "26,66,-44": "cobblestone", "26,67,-44": "cobblestone",
    "25,66,-45": "cobblestone", "25,67,-45": "dirt",
    "25,66,-43": "cobblestone", "25,67,-43": "cobblestone",
    "25,65,-45": "cobblestone", "25,65,-43": "oak_planks",
  }));
  const blockAt = (p: InstanceType<typeof Vec3>) => {
    const at = p.floored();
    const name = world.get(`${at.x},${at.y},${at.z}`) ?? "air";
    return { name, position: at, boundingBox: name === "air" ? "empty" : "block" };
  };
  const dug: string[] = [];
  const mutations: Array<{ action: string; bedExit?: boolean }> = [];
  const bot = {
    entity: { position }, blockAt,
    lookAt: async () => undefined,
    dig: async (block: { position: InstanceType<typeof Vec3> }) => { const p = block.position; world.delete(`${p.x},${p.y},${p.z}`); dug.push(`${p.x},${p.y},${p.z}`); },
    setControlState: (control: string, on: boolean) => { if (on && control === "forward") { position.z = -41.5; position.y = 66; } },
  } as never;
  await new WorldActionExecutor().run("trip", new AbortController().signal, () => stepOffPartialBlock(bot), { beforeMutation: (mutation) => { mutations.push(mutation); } });
  assert.equal(dug.length, 2, `dug ${dug.join(" ")}`);
  assert.ok(dug.every((cell) => cell.endsWith(",-45") || cell.endsWith(",-43")), "north or south, not into the east drop");
  assert.ok(mutations.every((m) => m.action !== "dig" || m.bedExit === true));
  assert.notEqual(position.z, -43.5, "walked off the bed");
});

test("route ends are the bot and every point of the goal", () => {
  const bot = {
    entity: { position: { x: 1, y: 64, z: 2 } },
    pathfinder: { goal: { goals: [{ x: 24, y: 66, z: -43, rangeSq: 4 }, { x: 22, z: -41 }, { entity: { position: { x: 5, z: 6 } } }] } },
  } as any;
  assert.deepEqual(routeEnds(bot).map((p) => [p.x, p.z]), [[1, 2], [24, -43], [22, -41], [5, 6]]);
  assert.deepEqual(routeEnds({ entity: null, pathfinder: { goal: null } } as any), []);
});

test("the staircase never opens a cell with gravel or sand over it", async () => {
  // Death 547 (2026-12-11): a climb home dug under gravel at -3,51,-107 and
  // the gravel fell into the bot's own cells.
  const world = stoneWorld([new Vec3(0, 60, 0), new Vec3(0, 61, 0)], { "(0, 63, 0)": "gravel" });
  const dug: string[] = [];
  const bot = {
    entity: { position: new Vec3(0.5, 60, 0.5) },
    blockAt: world.blockAt,
    inventory: { items: () => [{ name: "cobblestone", count: 16 }] },
    equip: async () => {},
    lookAt: async () => {},
    dig: async (block: { position: Vec3 }) => { dug.push(block.position.toString()); world.open.add(block.position.toString()); },
    stopDigging: () => {},
    setControlState: () => {},
    pathfinder: { setGoal: () => {}, goto: async () => { throw new Error("blocked"); } },
  } as unknown as Parameters<typeof climbToward>[0];
  await climbToward(bot, { x: 20, y: 70, z: 0 }, (block) => block !== null && block.boundingBox === "block", () => {}, { deadline: Date.now() + 2_000 });
  assert.ok(!dug.includes(new Vec3(0, 62, 0).toString()), `dug under the gravel: ${dug.join(" ")}`);
});

test("a planned path that would break a built block is named", () => {
  // 2026-12-12: a route out of home broke the bed four times.
  const world: Record<string, string> = { "23,66,-44": "white_bed", "24,66,-43": "stone", "25,66,-43": "oak_planks" };
  const bot = { blockAt: (v: Vec3) => ({ name: world[`${v.x},${v.y},${v.z}`] ?? "air" }) } as any;
  const touched = plannedFixtureTouches(bot, [
    { toBreak: [{ x: 24, y: 66, z: -43 }] },
    { toBreak: [{ x: 23, y: 66, z: -44 }, { x: 25, y: 66, z: -43 }] },
    { toPlace: [{ x: 26, y: 66, z: -43 }] },
  ]);
  assert.deepEqual(touched.map((t) => `${t.name}@${t.at}`), ["white_bed@23,66,-44", "oak_planks@25,66,-43"], "stone is terrain; the bed and planks are built");
});

test("after a fight the pathfinder is back on the configured movements", async () => {
  // 2026-12-13: mineflayer-pvp's attack() installed its stock Movements (17
  // unbreakable block types against our 948) and nothing put ours back; a
  // route after a creeper fight was planned through built blocks and the
  // bot fell 20 blocks to its death.
  const registry = minecraftData("1.21.4");
  const bot: any = {
    registry, version: "1.21.4", game: { dimension: "overworld" }, entity: { position: new Vec3(0.5, 1, 0.5), height: 1.8 }, entities: {},
    inventory: { items: () => [], slots: [] }, blockAt: () => null, collectBlock: {},
    pathfinder: { movements: null as unknown, setMovements(m: unknown) { this.movements = m; } },
  };
  const stock = new pathfinderPkg.Movements(bot);
  bot.pvp = { movements: stock };
  await withPathfinderDigging(bot, true, async () => undefined);
  const configured = bot.pathfinder.movements;
  assert.notEqual(configured, stock);
  assert.equal(bot.pvp.movements, configured, "the next attack() installs the configured set");
  assert.equal(bot.collectBlock.movements, configured);
  // A fight swaps the pathfinder's set anyway: the next trip puts it back.
  bot.pathfinder.setMovements(stock);
  await withPathfinderDigging(bot, true, async () => undefined);
  assert.equal(bot.pathfinder.movements, configured);
  assert.ok(configured.blocksCantBreak.size > stock.blocksCantBreak.size * 10);
});

test("walkToward in the open never towers up toward a destination above", async () => {
  // 2026-12-13: a failed route home re-ran walkToward's climb until a
  // five-block dirt pillar stood beside home, and the bot stood on top of it
  // for most of two hours "refusing to step off a drop".
  let placed = 0;
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true },
    blockAt: perchWorld(0, 63),
    inventory: { items: () => [{ name: "dirt", count: 32 }] },
    lookAt: async () => {},
    dig: async () => {},
    equip: async () => {},
    placeBlock: async () => { placed += 1; },
    stopDigging: () => undefined,
    clearControlStates: () => undefined,
    setControlState: () => undefined,
  } as any;
  assert.equal(hasRoof(bot, new Vec3(0.5, 64, 0.5)), false);
  await walkToward(bot, { x: 3, y: 70, z: 0 }, { timeoutMs: 1_500 });
  assert.equal(placed, 0);
});

test("plans that dig beside water or under gravel are named", () => {
  const names: Record<string, string> = { "5,61,0": "water", "9,62,0": "gravel" };
  const bot = { blockAt: (p: Vec3) => ({ name: names[`${p.x},${p.y},${p.z}`] ?? "stone" }) } as never;
  const hazards = plannedHazardDigs(bot, [{ toBreak: [{ x: 4, y: 61, z: 0 }, { x: 9, y: 61, z: 0 }, { x: 20, y: 61, z: 0 }] }]);
  assert.deepEqual(hazards, [{ at: "4,61,0", hazard: "water" }, { at: "9,61,0", hazard: "gravel above" }]);
});

test("the danger-zone step cost never throws inside the pathfinder", async () => {
  // 2026-12-13 19:36: a block with no position reached the step cost and the
  // throw, inside the pathfinder's tick, crash-looped the process 15 times.
  const { dangerZones } = await import("./danger-zones.js");
  dangerZones.add(new Vec3(0, 64, 0), "test", 60_000, 16);
  try {
    const registry = minecraftData("1.21.4");
    const bot: any = {
      registry, version: "1.21.4", game: { dimension: "overworld" }, entity: { position: new Vec3(40.5, 64, 0.5), height: 1.8 }, entities: {},
      inventory: { items: () => [], slots: [] }, pathfinder: { setMovements() {}, goal: { entity: {} } }, blockAt: () => null,
    };
    const movements = new pathfinderPkg.Movements(bot);
    configureMovements(bot, movements);
    const steps = (movements as unknown as { exclusionAreasStep: Array<(block: unknown) => number> }).exclusionAreasStep;
    for (const step of steps) {
      assert.equal(step(undefined), 0);
      assert.equal(step({}), 0);
    }
    const cost = steps.reduce((sum, step) => sum + step({ position: new Vec3(1, 64, 1) }), 0);
    assert.ok(cost > 0, "a real step into the zone still costs");
  } finally {
    dangerZones.clear();
  }
});

test("a bot the pathfinder considers arrived counts as arrived", () => {
  // 2026-12-14: under a log two blocks up at 551,66,343 the bot stood at
  // 551.5,64,343.7 (cell distance 2, GoalNear(2) finished) and the trip
  // failed "no progress at distance 2.18".
  assert.equal(withinGoalRange({ x: 551.5, y: 64, z: 343.7 }, { x: 551, y: 66, z: 343 }, 2), true);
  assert.equal(withinGoalRange({ x: 551.5, y: 63, z: 343.7 }, { x: 551, y: 66, z: 343 }, 2), false);
  assert.equal(withinGoalRange({ x: 560, y: 64, z: 343 }, { x: 551, y: 66, z: 343 }, 2), false);
});

test("off a bed walled in on three sides, the bot steps down into a one-block hole", async () => {
  // 2026-12-16 01:56: on the bed under the base's roof gap, the only open
  // side had a hole under it; no way off was found and the repair failed.
  const { Vec3 } = await import("vec3");
  const position = new Vec3(500.3, 71.5625, 340.3);
  const controls: string[] = [];
  const blockAt = (p: InstanceType<typeof Vec3>) => {
    const key = `${p.x},${p.y},${p.z}`;
    if (key === "500,71,340" || key === "499,71,340") return { name: "white_bed", boundingBox: "block" };
    if (key === "500,71,339" || key === "500,71,341") return { name: "cobblestone", boundingBox: "block" };
    if (key === "501,70,340") return { name: "air", boundingBox: "empty" }; // the hole
    if (p.y <= 70) return { name: "dirt", boundingBox: "block" };
    return { name: "air", boundingBox: "empty" };
  };
  const bot = {
    entity: { position },
    blockAt,
    lookAt: async () => undefined,
    setControlState: (control: string, on: boolean) => {
      controls.push(`${control}:${on}`);
      if (on) { position.x = 501.5; position.y = 70; }
    },
  } as never;
  await stepOffPartialBlock(bot);
  assert.deepEqual(controls, ["forward:true", "forward:false"]);
});

test("home over a dug-out pit is its interior, not the roof", async () => {
  // A 7x7 hut at 499,71,340: planks walls y71-72, roof y73, and nothing
  // under the interior down to y65 (2026-12-19, every trip aimed at y74).
  const position = new Vec3(499.5, 71, 346.5);
  const heights: number[] = [];
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const dx = Math.abs(p.x - 499), dz = Math.abs(p.z - 340);
      const inHouse = dx <= 3 && dz <= 3;
      let solid: boolean;
      if (inHouse) solid = p.y === 73 || ((dx === 3 || dz === 3) && (p.y === 71 || p.y === 72)) || p.y <= 64;
      else solid = p.y <= 70;
      return { position: p, name: solid ? (inHouse && p.y >= 71 ? "oak_planks" : "stone") : "air", boundingBox: solid ? "block" : "empty" };
    },
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async (goal: { x: number; y: number; z: number; goals?: Array<{ x: number; y: number; z: number }> }) => {
        const target = goal.goals?.[0] ?? goal;
        heights.push(target.y); position.set(499.5, target.y, 340.5);
      },
    },
  } as never;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("pit-home", signal, () => travelHomeAndWait(bot, { x: 499, y: 71, z: 340, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.deepEqual(heights, [71], "the interior level, not the roof top at 74");
});

test("an escape may cut through the bot's own blocks around it, nothing else", () => {
  const feet = new Vec3(503, 72, 342);
  const own = new Set(["504,72,342", "504,73,342", "503,74,342"]);
  const bot = {
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = own.has(`${p.x},${p.y},${p.z}`) ? "oak_planks" : p.x === 502 ? "oak_planks" : p.y === 71 ? "granite" : "air";
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as never;
  const cells = ownEscapeCells(bot, feet, (_bot, cell) => own.has(`${cell.x},${cell.y},${cell.z}`));
  assert.deepEqual(cells.map((c) => `${c.x},${c.y},${c.z}`).sort(), [...own].sort());
  assert.deepEqual(ownEscapeCells(bot, feet, null), [], "no ledger, no escape cells");
});

test("a reflex taking the pathfinder's goal mid-trip re-plans the leg instead of failing home", async () => {
  const position = new Vec3(65.5, 64, 70.5);
  let trips = 0;
  const bot = {
    registry: minecraftData("1.21.4"), game: { dimension: "overworld" }, collectBlock: {},
    entity: { position },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const solid = p.y <= 63;
      return { position: p, name: solid ? "stone" : "air", boundingBox: solid ? "block" : "empty" };
    },
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {},
      goto: async () => {
        trips += 1;
        if (trips === 1) throw new Error("GoalChanged: The goal was changed before it could be completed!");
        position.set(65.5, 64, 51.5);
      },
    },
  } as never;
  const signal = new AbortController().signal;
  const result = await new WorldActionExecutor().run("goal-changed", signal, () => travelHomeAndWait(bot, { x: 65, y: 64, z: 51, dimension: "overworld" }, { signal, timeoutMs: 3000 }));
  assert.equal(result.status, "arrived");
  assert.equal(trips, 2);
});

test("a doorway walled by the bot's own planks, a bed and a long drop is a pocket to cut out of", () => {
  // 2026-12-20 13:00: 501,72,345, bed north, own planks east and west, a
  // six-block drop south, and no roof left overhead.
  const blocks = new Map<string, string>([
    ["501,72,344", "black_bed"], ["500,72,345", "oak_planks"], ["502,72,345", "birch_planks"],
    ["501,71,345", "oak_planks"], ["500,71,345", "dirt"], ["502,71,345", "dirt"], ["501,71,344", "dirt"],
  ]);
  const bot = {
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? (p.y <= 65 ? "stone" : "air");
      return { position: p, name, boundingBox: name === "air" ? "empty" : "block" };
    },
  } as never;
  const own = new Set(["500,72,345", "502,72,345"]);
  setOwnBlockOracle((_bot, cell) => own.has(`${cell.x},${cell.y},${cell.z}`));
  try {
    assert.equal(boxedInByOwnBlocks(bot, new Vec3(501.5, 72, 345.5)), true);
    own.clear();
    assert.equal(boxedInByOwnBlocks(bot, new Vec3(501.5, 72, 345.5)), false, "walls that are not the bot's own are the terrain's");
  } finally {
    setOwnBlockOracle(null);
  }
});

test("a door blocks its doorway by where its panel lies, not by whether it is open", () => {
  // 2026-12-20 13:49: the house door in an east-west wall was set in facing
  // east; opened, its panel lay across the way out and the bot was shut in.
  const bot = {
    blockAt: (at: Vec3) => {
      const p = at.floored();
      const wall = p.z === 343 && (p.x === 498 || p.x === 500);
      return { position: p, name: wall ? "oak_planks" : "air", boundingBox: wall ? "block" : "empty" };
    },
  } as never;
  const door = (open: boolean, shape: number[]) => ({ position: new Vec3(499, 71, 343), getProperties: () => ({ open }), shapes: [shape] });
  assert.equal(doorBlocksPassage(bot, door(true, [0, 0, 0, 1, 1, 0.1875])), true, "open, panel across the north-south way");
  assert.equal(doorBlocksPassage(bot, door(false, [0, 0, 0, 0.1875, 1, 1])), false, "shut, panel along the west edge: the way is clear");
  assert.equal(doorBlocksPassage(bot, door(false, [0, 0, 0.8125, 1, 1, 1])), true, "an ordinary shut door");
});

test("raceTrip logs each built-block touch only once per trip across repeated path updates", async () => {
  const { logger } = await import("../logger.js");
  const emitter = new EventEmitter();
  const bot = Object.assign(emitter, {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, velocity: new Vec3(0, 0, 0) },
    pathfinder: { stop: () => undefined, isMoving: () => true },
    blockAt: (at: Vec3) => {
      const p = at.floored();
      if (p.x === 2 && p.y === 64 && p.z === 0) return { name: "oak_planks", boundingBox: "block" };
      if (p.x === 3 && p.y === 64 && p.z === 0) return { name: "cobblestone", boundingBox: "block" };
      return { name: "air", boundingBox: "empty" };
    },
  }) as unknown as Parameters<typeof raceTrip>[0];
  const warns: Array<{ touched?: Array<{ at: string; action: string }>; msg?: string }> = [];
  const origWarn = logger.warn.bind(logger);
  (logger as unknown as { warn: (...args: unknown[]) => void }).warn = (obj: unknown, msg?: unknown) => {
    if (msg === "trip: plan touches a built block") warns.push({ ...(obj as object), msg: String(msg) });
  };
  try {
    const signal = new AbortController().signal;
    await new WorldActionExecutor().run("test-dedup-touches", signal, async (lease) => {
      let finish!: (v: { status: "arrived" }) => void;
      const trip = new Promise<{ status: "arrived" }>((resolve) => { finish = resolve; });
      const running = raceTrip(bot, trip, { timeoutMs: 2_000, signal: lease.signal });
      // First update sees oak_planks@2,64,0
      emitter.emit("path_update", { status: "partial", path: [{ x: 2, y: 64, z: 0, toPlace: [{ x: 2, y: 64, z: 0 }] }] });
      // Second update repeats oak_planks@2,64,0 — should not warn again
      emitter.emit("path_update", { status: "partial", path: [{ x: 2, y: 64, z: 0, toPlace: [{ x: 2, y: 64, z: 0 }] }] });
      // Third update repeats oak_planks@2,64,0 and adds cobblestone@3,64,0 — should warn only for cobblestone
      emitter.emit("path_update", { status: "partial", path: [{ x: 2, y: 64, z: 0, toPlace: [{ x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }] }] });
      finish({ status: "arrived" });
      await running;
    });
  } finally {
    (logger as unknown as { warn: typeof origWarn }).warn = origWarn;
  }
  assert.equal(warns.length, 2, `expected 2 deduped warnings, got ${warns.length}`);
  assert.deepEqual(warns[0]!.touched?.map((t) => `${t.action}:${t.at}`), ["place:2,64,0"]);
  assert.deepEqual(warns[1]!.touched?.map((t) => `${t.action}:${t.at}`), ["place:3,64,0"]);
});

test("travelHomeAndWait and travelAndWait replan around avoided cells after path.stalled", async () => {
  const mcData = minecraftData("1.21.4");
  // 1. travelHomeAndWait replans after 4 stuck resets
  {
    const emitter = new EventEmitter();
    const pos = new Vec3(512.3, 70, 335.5);
    let trips = 0;
    const bot = Object.assign(emitter, {
      entity: { position: pos, onGround: true, velocity: new Vec3(0, 0, 0) },
      game: { dimension: "overworld", gameMode: "survival" },
      registry: mcData,
      inventory: { items: () => [] },
      blockAt: (at: Vec3) => ({ name: Math.floor(at.y) <= 69 ? "grass_block" : "air", boundingBox: Math.floor(at.y) <= 69 ? "block" : "empty" }),
      pathfinder: {
        setMovements: () => {}, stop: () => {}, setGoal: () => {}, isMoving: () => true,
        goto: () => {
          trips += 1;
          if (trips === 1) {
            return new Promise<void>(() => {
              setImmediate(() => {
                emitter.emit("path_update", { status: "partial", path: [{ x: 511, y: 71, z: 335, toBreak: [], toPlace: [] }] });
                for (let i = 0; i < 4; i++) emitter.emit("path_reset", "stuck");
              });
            });
          }
          pos.set(499.5, 71, 340.5);
          return Promise.resolve();
        },
      },
    }) as never;
    const signal = new AbortController().signal;
    const res = await new WorldActionExecutor().run("test-home-stall-replan", signal, (lease) =>
      travelHomeAndWait(bot, { x: 499, y: 71, z: 340, dimension: "overworld" }, { signal: lease.signal, timeoutMs: 5_000 }),
    );
    assert.equal(res.status, "arrived");
    assert.equal(trips, 2, "should replan once after path.stalled instead of falling back");
  }

  // 2. travelAndWait (short trip) replans after 4 stuck resets
  {
    const emitter = new EventEmitter();
    const pos = new Vec3(10.5, 64, 10.5);
    let trips = 0;
    const bot = Object.assign(emitter, {
      entity: { position: pos, onGround: true, velocity: new Vec3(0, 0, 0) },
      game: { dimension: "overworld", gameMode: "survival" },
      registry: mcData,
      inventory: { items: () => [] },
      blockAt: (at: Vec3) => ({ name: Math.floor(at.y) <= 63 ? "grass_block" : "air", boundingBox: Math.floor(at.y) <= 63 ? "block" : "empty" }),
      pathfinder: {
        setMovements: () => {}, stop: () => {}, setGoal: () => {}, isMoving: () => true,
        goto: () => {
          trips += 1;
          if (trips === 1) {
            return new Promise<void>(() => {
              setImmediate(() => {
                emitter.emit("path_update", { status: "partial", path: [{ x: 11, y: 65, z: 10, toBreak: [], toPlace: [] }] });
                for (let i = 0; i < 4; i++) emitter.emit("path_reset", "stuck");
              });
            });
          }
          pos.set(18.5, 64, 10.5);
          return Promise.resolve();
        },
      },
    }) as never;
    const signal = new AbortController().signal;
    const res = await new WorldActionExecutor().run("test-short-stall-replan", signal, (lease) =>
      travelAndWait(bot, { x: 18, y: 64, z: 10 }, { range: 1, signal: lease.signal, timeoutMs: 5_000 }),
    );
    assert.equal(res.status, "arrived");
    assert.equal(trips, 2, "short trip should replan once after path.stalled");
  }
});

test("transitFallbackY and unloaded home transit legs aim at the higher altitude", async () => {
  const { transitFallbackY } = await import("./movement.js");
  assert.equal(transitFallbackY(-28, 71), 71);
  assert.equal(transitFallbackY(71, -28), 71);
  assert.equal(transitFallbackY(64.8, 63.2), 64);

  const mcData = minecraftData("1.21.4");
  const goalsSeen: Array<{ x: number; y: number; z: number }> = [];
  const pos = new Vec3(592.5, -28, 335.5);
  const bot = {
    entity: { position: pos, onGround: true, velocity: new Vec3(0, 0, 0) },
    game: { dimension: "overworld", gameMode: "survival" },
    registry: mcData,
    inventory: { items: () => [] },
    blockAt: () => null, // unloaded transit and home columns
    pathfinder: {
      setMovements: () => {}, stop: () => {}, setGoal: () => {}, isMoving: () => true,
      goto: async (goal: { x: number; y: number; z: number }) => {
        goalsSeen.push({ x: goal.x, y: goal.y, z: goal.z });
        pos.set(499.5, 71, 340.5);
      },
    },
    on: () => {}, removeListener: () => {}, off: () => {},
  } as never;
  const signal = new AbortController().signal;
  const res = await new WorldActionExecutor().run("test-unloaded-transit-y", signal, (lease) =>
    travelHomeAndWait(bot, { x: 499, y: 71, z: 340, dimension: "overworld" }, { signal: lease.signal, timeoutMs: 5_000 }),
  );
  assert.equal(res.status, "arrived");
  assert.ok(goalsSeen.length >= 1);
  assert.equal(goalsSeen[0]!.y, 71, "unloaded transit leg from y=-28 toward home y=71 must aim at y=71, not -28");
});

test("towerUp skips non-replaceable feet blocks like torches and pauses autoEat during pillar placement", async () => {
  const { towerUp } = await import("./movement.js");
  let equipCalls = 0;
  let placeCalls = 0;
  const torchBot = {
    entity: { position: new Vec3(497.5, 65, 334.5), onGround: true },
    inventory: { items: () => [{ name: "cobblestone", count: 8 }] },
    blockAt: (p: Vec3) => {
      const f = p.floored();
      if (f.y === 64) return { name: "stone", boundingBox: "block", position: f, hardness: 1.5 };
      if (f.y === 65) return { name: "torch", boundingBox: "empty", position: f, hardness: 0 };
      return { name: "air", boundingBox: "empty", position: f, hardness: 0 };
    },
    equip: async () => { equipCalls += 1; },
    placeBlock: async () => { placeCalls += 1; },
    lookAt: async () => {},
    setControlState: () => {},
  } as never;
  assert.equal(await towerUp(torchBot, 1), 0);
  assert.equal(equipCalls, 0);
  assert.equal(placeCalls, 0);

  const order: string[] = [];
  const pos = new Vec3(497.5, 65, 334.5);
  const airBot = {
    entity: { position: pos, onGround: true },
    inventory: { items: () => [{ name: "cobblestone", count: 8 }] },
    autoEat: {
      disableAuto: () => order.push("disable"),
      cancelEat: async () => { order.push("cancel"); },
      enableAuto: () => order.push("enable"),
    },
    blockAt: (p: Vec3) => {
      const f = p.floored();
      if (f.y === 64) return { name: "stone", boundingBox: "block", position: f, hardness: 1.5 };
      return { name: "air", boundingBox: "empty", position: f, hardness: 0 };
    },
    equip: async () => { order.push("equip"); },
    lookAt: async () => {},
    setControlState: (state: string, on: boolean) => {
      if (state === "jump" && on) pos.y = 66;
    },
    placeBlock: async () => { order.push("place"); },
  } as never;
  assert.equal(await towerUp(airBot, 1), 1);
  assert.deepEqual(order, ["disable", "cancel", "equip", "place", "enable"]);
});

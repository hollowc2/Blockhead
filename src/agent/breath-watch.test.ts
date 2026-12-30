import assert from "node:assert/strict";
import { test } from "node:test";
import { Vec3 } from "vec3";
import { BreathWatch, airPath, centredUnder, CRITICAL_OXYGEN, LOW_OXYGEN, nearestAir, shouldSurface } from "./breath-watch.js";

const base = { alive: true, oxygen: 20, headUnderwater: true, pathfinderMoving: false, surfacing: false };

test("an idle bot low on air with its head underwater swims up until the bar refills", () => {
  // 2026-10-04 19:00: idle between tasks, it sank from y=59 to y=49 and drowned.
  assert.equal(shouldSurface(base), false, "full air: no need yet");
  assert.equal(shouldSurface({ ...base, oxygen: LOW_OXYGEN }), true);
  assert.equal(shouldSurface({ ...base, oxygen: 17, surfacing: true }), true, "keeps going until recovered");
  assert.equal(shouldSurface({ ...base, oxygen: 19, surfacing: true }), false);
});

test("the breath watch leaves the controls alone while moving with air to spare, on land or dead", () => {
  assert.equal(shouldSurface({ ...base, oxygen: 10, pathfinderMoving: true }), false);
  // Nearly out of air, it takes over from a route stalled underwater.
  assert.equal(shouldSurface({ ...base, oxygen: CRITICAL_OXYGEN, pathfinderMoving: true }), true);
  assert.equal(shouldSurface({ ...base, oxygen: 5, headUnderwater: false }), false);
  assert.equal(shouldSurface({ ...base, oxygen: 5, alive: false }), false);
});

test("under a stone ceiling the nearest air is found to the side", () => {
  // 2026-10-22 drowning: water at y56-57 under stone, air two blocks east.
  const world = new Map<string, string>();
  for (let x = 40; x <= 50; x++) for (let y = 54; y <= 60; y++) for (let z = -100; z <= -90; z++) world.set(`${x},${y},${z}`, "stone");
  for (const x of [44, 45, 46]) for (const y of [56, 57]) world.set(`${x},${y},-96`, "water");
  world.set("47,57,-96", "air");
  const cell = (x: number, y: number, z: number) => world.get(`${x},${y},${z}`) ?? null;
  assert.deepEqual(nearestAir(cell, { x: 45, y: 57, z: -96 }), { x: 47, y: 57, z: -96 });
  world.set("45,58,-96", "water"); world.set("45,59,-96", "air");
  assert.deepEqual(nearestAir(cell, { x: 45, y: 57, z: -96 }), { x: 45, y: 59, z: -96 }, "open water overhead still goes up");
  world.set("47,57,-96", "stone"); world.set("45,59,-96", "stone");
  assert.equal(nearestAir(cell, { x: 45, y: 57, z: -96 }), null);
});

test("the air route rounds a corner instead of pointing at the air through a wall", () => {
  // 2026-12-24: water at (508,5,343), air at (507,6,341), gravel at
  // (508,5,342). A straight aim pressed into the gravel for twelve hours.
  const water = new Set(["0,5,0", "-1,5,0", "-1,5,-1", "-1,5,-2"]);
  const cell = (x: number, y: number, z: number): string => {
    const key = `${x},${y},${z}`;
    if (water.has(key)) return "water";
    if (key === "-1,6,-2") return "air";
    return "stone";
  };
  const head = { x: 0, y: 5, z: 0 };
  assert.deepEqual(airPath(cell, head), [
    { x: -1, y: 5, z: 0 },
    { x: -1, y: 5, z: -1 },
    { x: -1, y: 5, z: -2 },
    { x: -1, y: 6, z: -2 },
  ]);

  const position = new Vec3(0.5, 4, 0.5);
  const looks: Vec3[] = [];
  const bot = {
    entity: { position },
    health: 20,
    oxygenLevel: 4,
    blockAt: (v: Vec3) => ({ name: cell(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) }),
    lookAt: async (target: Vec3) => { looks.push(target); },
    setControlState: () => undefined,
    pathfinder: { isMoving: () => false },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check();
  assert.equal(looks.length, 1);
  assert.equal(looks[0]!.x, -0.5, "first waypoint is west, around the corner");
  assert.equal(looks[0]!.y, 5.5);
  assert.equal(looks[0]!.z, 0.5);

  position.set(-0.5, 4, 0.5); // centred in the west cell
  watch.check();
  assert.equal(looks[1]!.x, -0.5);
  assert.equal(looks[1]!.z, -0.5, "then north along the water route");
});

test("a control reset mid-surfacing is undone on the next check", () => {
  // Death 535 (2026-12-10): pathfinder resets cleared jump while the watch
  // believed it was still swimming up; the bot sank 6 blocks and drowned.
  const controls: Record<string, boolean> = {};
  const water = { name: "water" };
  const bot = {
    entity: { position: { offset: () => ({ floored: () => ({ x: 0, y: 61, z: 0 }) }), floored: () => ({ x: 0, y: 60, z: 0 }) } },
    health: 15,
    oxygenLevel: 2,
    blockAt: () => water,
    setControlState: (name: string, on: boolean) => { controls[name] = on; },
    pathfinder: { isMoving: () => false },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check();
  assert.equal(controls.jump, true);
  controls.jump = false; // bot.clearControlStates() from a pathfinder reset
  watch.check();
  assert.equal(controls.jump, true);
});

test("an escape from under a ceiling keeps steering until the body, not just the eyes, is clear", () => {
  // Deaths 546, 548 (2026-12-11), reproduced locally: under an overhang ending
  // at x=16, the eyes crossed into the open column at x=16.05 while the body
  // still caught the ceiling; the watch stopped steering and the bot drifted back.
  assert.equal(centredUnder({ x: 16.05, z: -59.5 }, { x: 16, z: -60 }), false);
  assert.equal(centredUnder({ x: 16.45, z: -59.5 }, { x: 16, z: -60 }), true);
  const controls: Record<string, boolean> = {};
  const position = { x: 15.6, y: 61.2, z: -59.5, offset: (_dx: number, dy: number) => ({ floored: () => ({ x: Math.floor(position.x), y: Math.floor(position.y + dy), z: -60 }) }), floored: () => ({ x: Math.floor(position.x), y: 61, z: -60 }) };
  const world = (x: number, y: number, z: number): string => {
    if (z !== -60) return "stone";
    if (y <= 62) return "water";
    if (y === 63 && x <= 15) return "stone"; // the overhang
    return "air";
  };
  const bot = {
    entity: { position },
    health: 20,
    oxygenLevel: 3,
    blockAt: (v: { x: number; y: number; z: number }) => ({ name: world(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)) }),
    lookAt: async () => undefined,
    setControlState: (name: string, on: boolean) => { controls[name] = on; },
    pathfinder: { isMoving: () => false },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check();
  assert.equal(controls.forward, true, "under the overhang it steers toward the air");
  position.x = 16.05; // the eyes are in the open column, the body is not
  watch.check();
  assert.equal(controls.forward, true, "still steering until the body is clear");
  position.x = 16.5;
  watch.check();
  assert.equal(controls.forward, false, "clear of the ceiling: just swim up");
});

test("routes wait while the watch swims a drowning bot to air", async () => {
  // Death 678 (2026-12-15): four routes in ten seconds took the controls
  // from the watch in a flooded pocket with air three blocks away.
  const { setMovementHold, waitForMovementHold } = await import("../minecraft/movement.js");
  const bot = {
    entity: { position: { offset: () => ({ floored: () => ({ x: 0, y: 61, z: 0 }) }), floored: () => ({ x: 0, y: 60, z: 0 }) } },
    health: 10, oxygenLevel: 4,
    blockAt: () => ({ name: "water" }),
    setControlState: () => undefined,
    pathfinder: { isMoving: () => false },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: () => undefined } as any });
  assert.equal(watch.holdingControls, false, "nothing to hold before the watch acts");
  watch.check();
  assert.equal(watch.holdingControls, true);
  setMovementHold(() => watch.holdingControls);
  try {
    let released = false;
    const route = waitForMovementHold().then(() => { released = true; });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(released, false, "the route waits");
    bot.oxygenLevel = 20;
    bot.blockAt = () => ({ name: "air" });
    watch.check();
    await route;
    assert.equal(released, true, "and goes once the bot breathes");
    const aborted = new AbortController();
    aborted.abort();
    bot.oxygenLevel = 4; bot.blockAt = () => ({ name: "water" });
    watch.check();
    await waitForMovementHold({ signal: aborted.signal }); // returns at once
  } finally {
    setMovementHold(null);
  }
});

test("trapped under stone with no air in reach, the watch digs up a pocket of air", async () => {
  // Death 685 (2026-12-15): a flooded crack at 479,57,352, stone overhead.
  const { ceilingToDig } = await import("./breath-watch.js");
  const world = (x: number, y: number, z: number): string => (y >= 59 ? "stone" : Math.abs(x) <= 1 && Math.abs(z) <= 30 ? "water" : "stone");
  assert.deepEqual(ceilingToDig(world, { x: 0, y: 58, z: 0 }), { x: 0, y: 59, z: 0 });
  assert.equal(ceilingToDig((x, y, z) => (y === 59 ? "bedrock" : world(x, y, z)), { x: 0, y: 58, z: 0 }), null, "never bedrock");
  assert.equal(ceilingToDig((x, y, z) => (y === 59 ? "gravel" : world(x, y, z)), { x: 0, y: 58, z: 0 }), null, "gravel would fall in");
  assert.equal(ceilingToDig((x, y, z) => (y === 59 ? "air" : world(x, y, z)), { x: 0, y: 58, z: 0 }), null, "air overhead: just swim up");

  const dug: string[] = [];
  const position = { x: 0.5, y: 57.2, z: 0.5, offset: (_dx: number, dy: number) => ({ floored: () => ({ x: 0, y: Math.floor(57.2 + dy), z: 0 }) }), floored: () => ({ x: 0, y: 57, z: 0 }) };
  const bot = {
    entity: { position },
    health: 14,
    oxygenLevel: 4,
    blockAt: (v: { x: number; y: number; z: number }) => ({ name: world(Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)), position: v }),
    lookAt: async () => undefined,
    dig: async (block: { position: { x: number; y: number; z: number } }) => { dug.push(`${block.position.x},${block.position.y},${block.position.z}`); },
    setControlState: () => undefined,
    pathfinder: { isMoving: () => false },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dug, ["0,59,0"]);
});

test("after surfacing with feet still in water, an idle bot keeps treading instead of sinking and repeating", () => {
  const controls: Record<string, boolean> = {};
  const warnings: string[] = [];
  let headBlock = "water";
  let feetBlock = "water";
  let isInWater = true;
  let moving = false;
  const position = new Vec3(517.5, 16, 339.5);
  const bot = {
    entity: {
      position,
      get isInWater() { return isInWater; },
    },
    health: 20,
    oxygenLevel: 14,
    blockAt: (v: Vec3) => ({ name: Math.floor(v.y) >= 17 ? headBlock : feetBlock }),
    setControlState: (name: string, on: boolean) => { controls[name] = on; },
    pathfinder: { isMoving: () => moving },
  } as any;
  const watch = new BreathWatch({ bot, logger: { warn: (_obj: unknown, msg: string) => warnings.push(msg) } as any });

  // Head underwater and low on air: swim up and warn once.
  watch.check();
  assert.equal(controls.jump, true);
  assert.equal(warnings.length, 1);

  // Head reaches air while feet remain in water and idle: keep holding jump
  // without re-warning or holding controls away from routes.
  headBlock = "air";
  bot.oxygenLevel = 20;
  watch.check();
  assert.equal(controls.jump, true, "treads water while idle with feet still in water");
  assert.equal(watch.holdingControls, false, "routes remain free to start");
  assert.equal(warnings.length, 1);

  // A control reset while treading is restored on the next check.
  controls.jump = false;
  watch.check();
  assert.equal(controls.jump, true, "re-presses jump after reset while treading");

  // Once a route starts moving, release jump so pathfinder owns controls.
  moving = true;
  watch.check();
  assert.equal(controls.jump, false, "releases jump when pathfinder starts moving");

  // Start surfacing again, clear head onto surface, then step onto dry land.
  moving = false;
  headBlock = "water";
  bot.oxygenLevel = 14;
  watch.check();
  assert.equal(controls.jump, true);
  headBlock = "air";
  bot.oxygenLevel = 20;
  watch.check();
  assert.equal(controls.jump, true);
  feetBlock = "stone";
  isInWater = false;
  watch.check();
  assert.equal(controls.jump, false, "releases jump on dry land");
});

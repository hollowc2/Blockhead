import assert from "node:assert/strict";
import { test } from "node:test";
import { CROWD_ZONE_MS, CROWD_ZONE_RADIUS, DEATH_ZONE_MS, DEATH_ZONE_RADIUS, DangerZones } from "./danger-zones.js";

test("a death marks its site for an hour; routes pay to cross it and errands skip it", () => {
  // 2026-12-09: ten deaths in three hours, mostly by walking back into the
  // same cave, patrol and shade.
  let now = 0;
  const zones = new DangerZones(() => now);
  zones.add({ x: 42.6, y: 49, z: 3.4 }, "died to a zombie", DEATH_ZONE_MS, DEATH_ZONE_RADIUS);
  assert.ok(zones.at({ x: 50, y: 70, z: 10 }) !== null, "the cave below counts: horizontal distance");
  assert.equal(zones.at({ x: 42, y: 49, z: 30 }), null);
  assert.ok(zones.stepPenalty({ x: 42, y: 49, z: 3 }) > 0);
  assert.equal(zones.stepPenalty({ x: 100, y: 64, z: 100 }), 0);
  now = DEATH_ZONE_MS + 1;
  assert.equal(zones.at({ x: 42, y: 49, z: 3 }), null, "lapsed");
  assert.equal(zones.stepPenalty({ x: 42, y: 49, z: 3 }), 0);
});

test("being overrun marks a smaller zone for a shorter while", () => {
  let now = 0;
  const zones = new DangerZones(() => now);
  zones.add({ x: 39, y: 69, z: 1 }, "outnumbered by 5 hostiles", CROWD_ZONE_MS, CROWD_ZONE_RADIUS);
  assert.ok(zones.at({ x: 45, y: 69, z: 5 }) !== null);
  now = CROWD_ZONE_MS + 1;
  assert.equal(zones.active().length, 0);
});

test("a zone holding either end of the route costs nothing to cross", () => {
  // 2026-12-10: a death in the cave under home (25,44,-35) zoned home itself;
  // every route home paid the penalty and timed out 6 blocks from the door.
  const zones = new DangerZones(() => 0);
  zones.add({ x: 25, y: 44, z: -35 }, "died to a zombie", DEATH_ZONE_MS, DEATH_ZONE_RADIUS);
  const step = { x: 22, y: 66, z: -42 };
  assert.ok(zones.stepPenalty(step) > 0);
  assert.equal(zones.stepPenalty(step, [{ x: 100, z: 100 }, { x: 24, z: -43 }]), 0, "goal (home) inside");
  assert.equal(zones.stepPenalty(step, [{ x: 18.5, z: -38.5 }, { x: 100, z: 100 }]), 0, "start inside");
  assert.ok(zones.stepPenalty(step, [{ x: 80, z: -40 }, { x: -40, z: -40 }]) > 0, "crossing still pays");
  zones.add({ x: 22, y: 66, z: -60 }, "outnumbered", CROWD_ZONE_MS, CROWD_ZONE_RADIUS);
  assert.ok(zones.stepPenalty({ x: 22, y: 66, z: -50 }, [{ x: 24, z: -43 }]) > 0, "another zone over the step still counts");
});

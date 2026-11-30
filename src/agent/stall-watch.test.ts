import { test } from "node:test";
import assert from "node:assert/strict";
import { StallWatch } from "./stall-watch.js";

const MIN = 60_000;

test("a bot standing still for the whole window is due a resync, once per interval", () => {
  const watch = new StallWatch(45 * MIN, 4, 120 * MIN);
  const here = { x: 25.6, y: 66, z: -41.4 };
  assert.equal(watch.check(0, here), false);
  assert.equal(watch.check(44 * MIN, { ...here, x: 27 }), false);
  assert.equal(watch.check(45 * MIN, here), true);
  // Still stuck after the reconnect: not again until the interval is up.
  assert.equal(watch.check(46 * MIN, here), false);
  assert.equal(watch.check(100 * MIN, here), false);
  assert.equal(watch.check(165 * MIN, here), true);
});

test("moving past the radius, or not being spawned, restarts the window", () => {
  const watch = new StallWatch(45 * MIN, 4, 120 * MIN);
  assert.equal(watch.check(0, { x: 0, y: 64, z: 0 }), false);
  assert.equal(watch.check(30 * MIN, { x: 5, y: 64, z: 0 }), false);
  assert.equal(watch.check(60 * MIN, { x: 5, y: 64, z: 0 }), false);
  assert.equal(watch.check(70 * MIN, null), false);
  assert.equal(watch.check(80 * MIN, { x: 5, y: 64, z: 0 }), false);
  assert.equal(watch.check(125 * MIN, { x: 5, y: 64, z: 0 }), true);
});

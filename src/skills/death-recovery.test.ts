import assert from "node:assert/strict";
import { test } from "node:test";
import { atGuardedSite, floodedSite } from "./death-recovery.js";

test("a guarded death site is left when the bot is already in it, waited out from afar", () => {
  // Deaths 533, 534 (2026-12-10): a resumed recovery waited in the cave at
  // -35,3,-88 among skeletons and a creeper.
  const site = { x: -35.5, y: 3, z: -88.3 };
  assert.equal(atGuardedSite({ x: -34, y: 3, z: -91 }, site), true);
  assert.equal(atGuardedSite({ x: 24, y: 66, z: -43 }, site), false, "from home it waits");
  assert.equal(atGuardedSite({ x: -35, y: 40, z: -88 }, site), false, "far above it waits");
  assert.equal(atGuardedSite(null, site), false);
});

test("a flooded death site is not gone back to", () => {
  // Deaths 544, 545 (2026-12-11): water at the head, lava beside, at 51,47,-90.
  const cave = (x: number, y: number, z: number) => (x === 50 && y === 47 && z === -90 ? "lava" : y >= 48 ? "water" : y === 47 ? "air" : "stone");
  assert.match(floodedSite(cave, { x: 51.2, y: 47, z: -89.2 }) ?? "", /water at 51,48,-90/);
  const lavaOnly = (x: number, y: number, z: number) => (x === 53 && y === 47 && z === -90 ? "lava" : y >= 47 ? "air" : "stone");
  assert.match(floodedSite(lavaOnly, { x: 51.5, y: 47, z: -89.5 }) ?? "", /lava/);
  const dry = (_x: number, y: number) => (y >= 47 ? "air" : "stone");
  assert.equal(floodedSite(dry, { x: 51.5, y: 47, z: -89.5 }), null);
  assert.equal(floodedSite(() => null, { x: 0, y: 0, z: 0 }), null, "an unloaded site is not judged");
});

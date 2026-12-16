import assert from "node:assert/strict";
import { test } from "node:test";
import { castStand, isExposedLavaSource, waterSourcesNear, type CastBlockView } from "./obsidian.js";

/** Flat stone at y<=63, air above, with extra cells laid on top. */
function world(extra: Record<string, { name: string; boundingBox: string; level?: number }> = {}): CastBlockView {
  return (x, y, z) => extra[`${x},${y},${z}`] ?? (y <= 63 ? { name: "stone", boundingBox: "block" } : { name: "air", boundingBox: "empty" });
}
const LAVA = { name: "lava", boundingBox: "empty", level: 0 };

test("only lava sources with an open face count: no x-ray", () => {
  const view = world({ "0,63,0": LAVA, "5,60,5": LAVA, "1,63,0": { ...LAVA, level: 3 } });
  assert.equal(isExposedLavaSource(view, { x: 0, y: 63, z: 0 }), true, "pool at the surface");
  assert.equal(isExposedLavaSource(view, { x: 5, y: 60, z: 5 }), false, "buried in stone");
  assert.equal(isExposedLavaSource(view, { x: 1, y: 63, z: 0 }), false, "flowing, not a source");
});

test("the caster stands on firm ground two or three blocks off, clear of lava", () => {
  const view = world({ "0,63,0": LAVA, "1,63,0": LAVA });
  const stand = castStand(view, { x: 0, y: 63, z: 0 });
  assert.ok(stand !== null);
  assert.equal(stand.y, 64, "on the ground beside the pool");
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    assert.notEqual(view(stand.x + dx, 63, stand.z + dz)?.name, "lava", `not beside lava at ${stand}`);
  }
  assert.equal(castStand(world({ "0,63,0": LAVA, "0,64,0": { name: "stone", boundingBox: "block" } }), { x: 0, y: 63, z: 0 }) !== null, true);
});

test("the poured water source is found again to scoop up", () => {
  const view = world({ "0,64,0": { name: "water", boundingBox: "empty", level: 0 }, "1,64,0": { name: "water", boundingBox: "empty", level: 1 } });
  assert.deepEqual(waterSourcesNear(view, { x: 1, y: 63, z: 0 }).map(String), ["(0, 64, 0)"]);
});

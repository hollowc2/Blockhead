import assert from "node:assert/strict";
import { test } from "node:test";
import { Vec3 } from "vec3";
import { PORTAL_OBSIDIAN, pickPortalSite, portalPlan, type PortalBlockView } from "./nether-portal.js";

test("a cornerless portal frame takes ten obsidian around a 2x3 opening", () => {
  const plan = portalPlan(new Vec3(10, 64, 0), "x");
  assert.equal(plan.blocks.filter((b) => b.item === "obsidian").length, PORTAL_OBSIDIAN);
  assert.equal(plan.blocks.length, 14, "plus four cobblestone corners");
  assert.equal(plan.interior.length, 6);
  assert.deepEqual(plan.ignite, new Vec3(11, 64, 0));
  assert.ok(plan.interior.every((p) => p.y >= 65 && p.y <= 67 && (p.x === 11 || p.x === 12)));
});

test("every frame block leans on the ground or a block placed before it", () => {
  for (const axis of ["x", "z"] as const) {
    const plan = portalPlan(new Vec3(0, 64, 0), axis);
    const placed = new Set<string>();
    for (const block of plan.blocks) {
      const p = block.at;
      const below = `${p.x},${p.y - 1},${p.z}`;
      const sides = ([[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]] as const).map(([dx, dy, dz]) => `${p.x + dx},${p.y + dy},${p.z + dz}`);
      assert.ok(p.y === 64 || placed.has(below) || sides.some((s) => placed.has(s)), `${axis}: ${p} has nothing to lean on`);
      placed.add(`${p.x},${p.y},${p.z}`);
    }
  }
});

test("the portal goes on open flat ground near home, off the base", () => {
  const home = { x: 0, y: 64, z: 0, dimension: "overworld" };
  // Flat grass at y=63; a pond fills x<=-4.
  const view: PortalBlockView = (x, y) => (y <= 63 ? (x <= -4 ? { name: "water", boundingBox: "empty" } : { name: "grass_block", boundingBox: "block" }) : { name: "air", boundingBox: "empty" });
  const plan = pickPortalSite(view, home);
  assert.ok(plan !== null);
  const d = Math.hypot(plan.origin.x, plan.origin.z);
  assert.ok(d >= 6 && d <= 16, `distance ${d}`);
  assert.equal(plan.origin.y, 64, "on the ground");
  assert.ok(plan.blocks.every((b) => b.at.x > -4), "not over the pond");
  assert.equal(pickPortalSite(() => ({ name: "stone", boundingBox: "block" }), home), null, "solid rock: nowhere");
});

test("obsidian digs with a diamond pickaxe take 9.4 s, not mineflayer's 75", async () => {
  const { obsidianDigMs } = await import("./nether-portal-runner.js");
  assert.equal(obsidianDigMs("obsidian", "diamond_pickaxe", true), 9375 + 400);
  assert.equal(obsidianDigMs("obsidian", "iron_pickaxe", true), null, "an iron pickaxe cannot harvest it");
  assert.equal(obsidianDigMs("stone", "diamond_pickaxe", true), null);
  assert.ok((obsidianDigMs("obsidian", "diamond_pickaxe", false) ?? 0) > 40_000, "five times slower off the ground");
});

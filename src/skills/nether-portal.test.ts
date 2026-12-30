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

test("tier-gated blocks dig at the pickaxe's speed, not mineflayer's slow figure", async () => {
  const { fixTierDigTime } = await import("../minecraft/bot.js");
  const mcData = (await import("minecraft-data")).default("1.21.4");
  const Block = (await import("prismarine-block")).default("1.21.4");
  const block = (name: string) => Block.fromStateId(mcData.blocksByName[name]!.defaultState, 0);
  const held = { type: mcData.itemsByName.diamond_pickaxe!.id };
  const bot = { digTime: (b: any) => b.digTime(held.type, false, false, false, [], {}) } as any;
  assert.equal(bot.digTime(block("obsidian")), 75_000, "mineflayer's own figure");
  fixTierDigTime(bot);
  assert.equal(bot.digTime(block("obsidian")), 9_400);
  held.type = mcData.itemsByName.iron_pickaxe!.id;
  assert.equal(bot.digTime(block("deepslate_iron_ore")), 1_150);
  assert.equal(bot.digTime(block("stone")), 400, "ordinary pickaxe blocks unchanged");
});

test("portalCanAdvance skips portal runs when pickaxe is ready, obsidian is short, and no castable lava is nearby", async () => {
  const { portalCanAdvance } = await import("./nether-portal-runner.js");
  const makeBot = (items: Array<{ name: string; count: number }>, hasLava: boolean) => ({
    entity: { position: new Vec3(0, 64, 0) },
    inventory: { items: () => items },
    findBlocks: ({ matching, useExtraInfo }: { matching: (b: { name: string }) => boolean; useExtraInfo?: (b: { name: string; position: Vec3 }) => boolean }) => {
      if (!hasLava || !matching({ name: "lava" })) return [];
      const pos = new Vec3(4, 64, 0);
      if (useExtraInfo && !useExtraInfo({ name: "lava", position: pos })) return [];
      return [pos];
    },
    blockAt: (at: Vec3) => {
      if (!hasLava) return { name: "air", boundingBox: "empty", metadata: 0 };
      const x = Math.floor(at.x), y = Math.floor(at.y), z = Math.floor(at.z);
      if (x === 4 && y === 64 && z === 0) return { name: "lava", boundingBox: "empty", metadata: 0 };
      if (y <= 63) return { name: "stone", boundingBox: "block", metadata: 0 };
      return { name: "air", boundingBox: "empty", metadata: 0 };
    },
  }) as any;

  assert.equal(portalCanAdvance(makeBot([{ name: "diamond_pickaxe", count: 1 }], false)), false);
  assert.equal(portalCanAdvance(makeBot([{ name: "iron_pickaxe", count: 1 }], false)), true, "needs diamond pickaxe");
  assert.equal(portalCanAdvance(makeBot([{ name: "diamond_pickaxe", count: 1 }, { name: "obsidian", count: 10 }], false)), true, "has enough obsidian");
  assert.equal(portalCanAdvance(makeBot([{ name: "diamond_pickaxe", count: 1 }], true)), true, "has castable lava nearby");
});

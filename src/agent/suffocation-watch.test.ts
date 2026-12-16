import assert from "node:assert/strict";
import { test } from "node:test";
import { Vec3 } from "vec3";
import { buriedHead, SuffocationWatch } from "./suffocation-watch.js";

const solid = (name: string) => ({ name, boundingBox: "block" });
const open = { name: "air", boundingBox: "empty" };

test("a full block in the eye cell buries the head; air, glass and leaves do not", () => {
  const eyes = new Vec3(0.5, 65.62, 0.5);
  assert.deepEqual(buriedHead(() => solid("gravel"), eyes), new Vec3(0, 65, 0));
  for (const name of ["oak_leaves", "glass", "water"]) assert.equal(buriedHead(() => ({ name, boundingBox: name === "water" ? "empty" : "block" }), eyes), null, name);
  assert.equal(buriedHead(() => open, eyes), null);
  assert.equal(buriedHead(() => solid("bedrock"), eyes), null, "bedrock cannot be dug");
});

test("gravel landing in the head is dug out at once", async () => {
  // Death 687 (2026-12-15): gravel fell into the head at 404,16,349.
  const dug: string[] = [];
  const world = new Map<string, string>([["404,17,349", "gravel"]]);
  const bot = {
    entity: { position: new Vec3(404.5, 16, 349.5) },
    health: 12,
    blockAt: (p: Vec3) => { const n = world.get(`${p.x},${p.y},${p.z}`); return n === undefined ? { ...open, position: p } : { ...solid(n), position: p }; },
    dig: async (block: { position: Vec3 }) => { dug.push(String(block.position)); world.delete(`${block.position.x},${block.position.y},${block.position.z}`); },
    pathfinder: { setGoal: () => undefined },
  } as any;
  const watch = new SuffocationWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dug, ["(404, 17, 349)"]);
  watch.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dug.length, 1, "nothing more once the head is clear");
});

test("a plank in the head at full health is left alone; only lost health digs it", async () => {
  // 2026-12-16 01:45: on the bed, the eye height sat in the plank roof.
  const dug: string[] = [];
  const bot = {
    entity: { position: new Vec3(500.5, 71.5625, 340.5) },
    health: 20,
    blockAt: (p: Vec3) => (p.y === 73 ? { ...solid("oak_planks"), position: p } : { ...open, position: p }),
    dig: async (block: { position: Vec3 }) => { dug.push(String(block.position)); },
    pathfinder: { setGoal: () => undefined },
  } as any;
  const watch = new SuffocationWatch({ bot, logger: { warn: () => undefined } as any });
  watch.check(); watch.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dug, [], "no harm, no dig");
  bot.health = 18;
  watch.check();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dug, ["(500, 73, 340)"], "hurting while buried: dig");
});

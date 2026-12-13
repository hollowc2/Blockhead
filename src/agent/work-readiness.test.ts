import { equal } from "node:assert/strict";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { workReadiness } from "./work-readiness.js";

function bot(names = ["stone_sword", "stone_axe", "stone_pickaxe"]): Bot {
  return { health: 20, entity: { position: new Vec3(0, 64, 0) }, entities: {}, inventory: { items: () => [...names.map(name => ({ name, count: 1 })), { name: "cobblestone", count: 32 }] } } as unknown as Bot;
}
test("hurt and unequipped bots defer discretionary work; restored tools release the gate", () => {
  const b = bot();
  b.health = 9;
  equal(workReadiness(b)?.item, undefined);
  equal(workReadiness(b)?.reason.includes("heal"), true);
  b.health = 20;
  equal(workReadiness(b), null);
  equal(workReadiness(bot(["stone_sword", "stone_axe"]))?.item, "stone_pickaxe");
});
test("an exposed archer blocks work, but a mob behind solid cover does not", () => {
  const b = bot();
  b.entities[7] = { name: "skeleton", type: "hostile", position: new Vec3(12, 64, 0) } as never;
  equal(workReadiness(b)?.reason, "exposed to skeleton nearby");
  b.blockAt = (() => ({ name: "stone", boundingBox: "block" })) as never;
  equal(workReadiness(b), null);
});
test("low health without carried food requests bread instead of waiting without regeneration", () => {
  const b = bot(); b.health = 9; b.food = 17;
  equal(workReadiness(b)?.item, "bread");
  equal(workReadiness(b)?.quantity, 6);
});

test("healthy bots stock carried food before starting discretionary work", () => {
  const b = bot(); b.food = 20;
  equal(workReadiness(b)?.item, "bread");
  equal(workReadiness(b)?.quantity, 6);
  b.inventory.items = (() => [{ name: "bread", count: 6 }, { name: "cobblestone", count: 32 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))]) as never;
  equal(workReadiness(b), null);
});

test("carried food permits missing-tool recovery before reserve top-up", () => {
  const b = bot(["stone_sword", "iron_axe"]); b.food = 17;
  b.inventory.items = (() => [{ name: "bread", count: 4 }, { name: "stone_sword", count: 1 }, { name: "iron_axe", count: 1 }]) as never;
  equal(workReadiness(b)?.item, "stone_pickaxe");
  b.inventory.items = (() => [{ name: "stone_sword", count: 1 }, { name: "iron_axe", count: 1 }]) as never;
  equal(workReadiness(b)?.item, "bread", "an empty food supply still comes first");
});


test("an equipped bot with a partial food reserve can do useful work", () => {
  const b = bot(["stone_sword", "stone_axe", "stone_pickaxe", "bread"]); b.food = 20;
  equal(workReadiness(b), null);
  b.inventory.items = (() => [{ name:"stone_sword",count:1 }, { name:"stone_axe",count:1 }, { name:"wooden_pickaxe",count:1 }, { name:"bread",count:2 }, { name:"dirt",count:20 }]) as never;
  equal(workReadiness(b), null, "a six-bread target must not block survival-ready work");
});

test("an equipped, fed bot restocks wall-in blocks before discretionary work", () => {
  // 2026-12-13: "no blocks to wall in with" left the bot in the open eleven
  // times, mostly fresh from a respawn, against pillager patrols.
  const b = bot(); b.food = 20;
  b.inventory.items = (() => [{ name: "bread", count: 6 }, { name: "dirt", count: 5 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))]) as never;
  equal(workReadiness(b)?.item, "cobblestone");
  equal(workReadiness(b)?.quantity, 32);
  b.inventory.items = (() => [{ name: "bread", count: 6 }, { name: "dirt", count: 5 }, { name: "andesite", count: 12 }, ...["stone_sword", "stone_axe", "stone_pickaxe"].map(name => ({ name, count: 1 }))]) as never;
  equal(workReadiness(b), null, "any mix of wall blocks counts");
});

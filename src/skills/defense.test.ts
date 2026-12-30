import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Bot } from "mineflayer";
import pino from "pino";
import type { AgentState } from "../agent/state.js";
import type { MinecraftConfig } from "../config/schema.js";
import { EventBus } from "../events/bus.js";
import type { SkillsRepository } from "../memory/skills.js";
import type { TravelWaitOptions, TravelWaitResult } from "../minecraft/movement.js";
import { deathSiteDanger, waitForClearSite } from "./death-recovery.js";
import { bodyOverlaps, DefenseRunner, diagonalCells, occupantOf, perchHolds, retreatTarget, unprotected, wallInPlacements, type DefenseActions } from "./defense.js";

type Point = { x: number; y: number; z: number };
type Mob = { id: number; type: string; name: string; position: Point; health?: number };

const HOME: Point = { x: 0, y: 64, z: 0 };

test("a failed retreat is reported as unsafe instead of a successful defense", async () => {
  const h = harness({ health: 6 });
  h.hooks.travel = () => ({ status: "timed_out" });
  const result = await h.runner.defendSelf({ reflex: true });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "PATH_UNREACHABLE");
  assert.equal(result.data?.retreated, false);
});

function harness(options: { health?: number; self?: Point } = {}) {
  const self = { id: 1, type: "player", name: "CobbleBob", position: { ...(options.self ?? { x: 20, y: 64, z: 0 }) } };
  const entities: Record<number, Mob> = {};
  const bot = Object.assign(new EventEmitter(), {
    entity: self,
    health: options.health ?? 20,
    entities,
    players: {},
    time: { isDay: true },
    inventory: { items: () => [] },
    chat: () => undefined,
  }) as unknown as Bot;
  const travels: Array<{ to: Point; options: TravelWaitOptions }> = [];
  const attacked: string[] = [];
  // Per-test hooks; defaults: every trip arrives, every attack kills.
  const hooks = {
    travel: (_to: Point, _options: TravelWaitOptions): TravelWaitResult => ({ status: "arrived" }),
    attack: (target: Mob): Promise<void> => {
      target.health = 0;
      return Promise.resolve();
    },
  };
  let stopFight: (() => void) | null = null;
  const actions: DefenseActions = {
    travel: async (_bot, to, travelOptions = {}) => {
      travels.push({ to: { x: to.x, y: to.y, z: to.z }, options: travelOptions });
      return hooks.travel(to, travelOptions);
    },
    attack: async (_bot, target) => {
      attacked.push(target.name ?? "?");
      await new Promise<void>((resolve, reject) => {
        stopFight = resolve;
        hooks.attack(target as unknown as Mob).then(resolve, reject);
      });
    },
    stop: async () => { stopFight?.(); },
    equip: async () => undefined,
  };
  const runner = new DefenseRunner({
    bot,
    state: { worldId: null } as unknown as AgentState,
    config: { home: HOME, behavior: { allow_pvp: false } } as unknown as MinecraftConfig,
    bus: new EventBus(),
    skills: { record: () => undefined } as unknown as SkillsRepository,
    logger: pino({ level: "silent" }),
    actions,
  });
  const add = (mob: Mob): Mob => { entities[mob.id] = mob; return mob; };
  return { bot, self, entities, travels, attacked, hooks, runner, add };
}

const mob = (id: number, name: string, position: Point): Mob => ({ id, type: "hostile", name, position });
const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.z - b.z);

test("an unreachable archer makes the reflex retreat instead of reporting 'no hostiles nearby'", async () => {
  const h = harness();
  const skeleton = h.add(mob(7, "skeleton", { x: 30, y: 72, z: 0 }));
  h.hooks.travel = (to) => (distance(to, skeleton.position) < 1 ? { status: "timed_out" } : { status: "arrived" });

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.equal(result.ok, true);
  assert.equal(result.status, "completed");
  assert.equal(result.data?.retreated, true);
  assert.match(result.message ?? "", /^retreated: could not approach the skeleton/);
  assert.deepEqual(h.attacked, [], "never swung at a mob it could not reach");
  const retreat = h.travels.at(-1)!.to;
  assert.ok(distance(retreat, skeleton.position) > distance(h.self.position, skeleton.position), "ran away from the skeleton");
});

test("a mob in melee range is fought before a farther one", async () => {
  const h = harness();
  h.add(mob(7, "skeleton", { x: 32, y: 64, z: 0 }));
  h.add(mob(8, "spider", { x: 22, y: 64, z: 0 }));
  h.hooks.travel = (to) => (to.x === 32 ? { status: "timed_out" } : { status: "arrived" });

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.equal(h.attacked[0], "spider");
  assert.equal(result.data?.kills, 1);
  assert.equal(result.data?.retreated, true, "then ran from the archer it could not reach");
});

test("the approach breaks off when another hostile closes to melee range", async () => {
  const h = harness();
  const skeleton = h.add(mob(7, "skeleton", { x: 32, y: 64, z: 0 }));
  const spider = h.add(mob(8, "spider", { x: 40, y: 64, z: 0 }));
  h.hooks.travel = (to, options) => {
    if (distance(to, skeleton.position) >= 1) return { status: "arrived" };
    // The spider jumps the bot on the way to the skeleton.
    spider.position = { x: 21, y: 64, z: 0 };
    if (options.shouldAbort?.() === true) return { status: "aborted" };
    return { status: "arrived" };
  };
  h.hooks.attack = async (target) => {
    if (target.name === "spider") target.health = 0;
    else skeleton.health = 0;
  };

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.equal(h.attacked[0], "spider", "turned on the spider instead of finishing the walk");
  assert.equal(result.data?.kills, 2);
});

test("the fight stops when a different mob starts landing hits", async () => {
  const h = harness();
  const zombie = h.add(mob(7, "zombie", { x: 23, y: 64, z: 0 }));
  const spider = h.add(mob(8, "spider", { x: 40, y: 64, z: 0 }));
  let round = 0;
  h.hooks.attack = (target) => {
    round += 1;
    if (round === 1) {
      // The zombie backs off out of reach; the spider closes in. Only the
      // fight watcher's stop can end this attack.
      zombie.position = { x: 25, y: 64, z: 0 };
      spider.position = { x: 21, y: 64, z: 0 };
      return new Promise<void>(() => undefined);
    }
    target.health = 0;
    if (target.name === "spider") zombie.health = 0;
    return Promise.resolve();
  };

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked.slice(0, 2), ["zombie", "spider"]);
  assert.equal(result.data?.kills, 1);
});

test("a hurt reflex runs from a mob that is not yet in melee range", async () => {
  const h = harness({ health: 5 });
  h.add(mob(7, "zombie", { x: 28, y: 64, z: 0 }));

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, []);
  assert.equal(result.data?.retreated, true);
  assert.match(result.message ?? "", /retreat threshold/);
});

test("a hurt reflex still fights a mob already in melee range", async () => {
  const h = harness({ health: 5 });
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, ["zombie"]);
  assert.equal(result.data?.kills, 1);
});

test("an owner-ordered defense at low health is still refused", async () => {
  const h = harness({ health: 5 });
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));

  const result = await h.runner.defendSelf({ radius: 24 });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "DANGER_TOO_HIGH");
});

test("a creeper is still evaded, never meleed", async () => {
  const h = harness();
  h.add(mob(7, "creeper", { x: 23, y: 64, z: 0 }));

  await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, []);
  assert.ok(h.travels.at(-1)!.to.x < 20, "backed away from the creeper");
});

test("a creeper that keeps following is fought hit-and-back after a few evasions", async () => {
  // 2026-10-06 06:00-06:15: a creeper by a field was backed away from 66
  // times and never fought; the field run restarted every 15 seconds.
  const h = harness();
  const creeper = h.add(mob(7, "creeper", { x: 23, y: 64, z: 0 }));
  const hits: string[] = [];
  let swings = 0;
  (h.runner as unknown as { actions: DefenseActions }).actions.hit = (_bot, target) => {
    hits.push(target.name ?? "?");
    if (++swings >= 2) (target as unknown as Mob).health = 0;
  };
  h.hooks.travel = (to) => { if (distance(to, creeper.position) < 3) h.self.position = { x: 21, y: 64, z: 0 }; return { status: "arrived" }; };
  for (let i = 0; i < 3; i++) await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.deepEqual(hits, [], "the first evasions only back away");
  await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.deepEqual(hits, ["creeper", "creeper"], "then it is hit until it dies");
  assert.deepEqual(h.attacked, [], "never a sustained melee");
});

test("a creeper too close to outrun is blocked with the shield, not run from", async () => {
  // Death 23 (03:47, 2026-10-23): blown up in iron armor while path-planning
  // out of a stone cut, with a shield in the off hand.
  const h = harness();
  (h.bot as unknown as { inventory: { slots: unknown[] } }).inventory.slots = Object.assign([], { 45: { name: "shield" } });
  h.add(mob(7, "creeper", { x: 22, y: 64, z: 0 }));
  const blocked: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shieldBlock = async (_bot, threat) => { blocked.push(threat.name ?? "?"); (threat as unknown as Mob).health = 0; };

  await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(blocked, ["creeper"]);
  assert.deepEqual(h.travels, [], "no back-away trip the fuse would beat");
  assert.deepEqual(h.attacked, []);
});

test("a back-away that leaves the creeper in blast range ends behind the shield", async () => {
  const h = harness();
  (h.bot as unknown as { inventory: { slots: unknown[] } }).inventory.slots = Object.assign([], { 45: { name: "shield" } });
  const creeper = h.add(mob(7, "creeper", { x: 25, y: 64, z: 0 }));
  const blocked: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shieldBlock = async (_bot, threat) => { blocked.push(threat.name ?? "?"); };
  // Boxed in: the trip goes nowhere and the creeper closes in.
  h.hooks.travel = () => { creeper.position = { x: 22, y: 64, z: 0 }; return { status: "timed_out" }; };

  await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.equal(h.travels.length, 1, "tried to back away first");
  assert.deepEqual(blocked, ["creeper"]);
});

test("without a shield a close creeper is still backed away from", async () => {
  const h = harness();
  h.add(mob(7, "creeper", { x: 22, y: 64, z: 0 }));
  const blocked: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shieldBlock = async (_bot, threat) => { blocked.push(threat.name ?? "?"); };

  await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(blocked, []);
  assert.ok(h.travels.at(-1)!.to.x < 20);
});

test("retreatTarget runs away from the threats and bends toward home", () => {
  const self = { x: 20, y: 64, z: 0 };
  const straight = retreatTarget(self, [{ x: 20, y: 64, z: 10 }], null);
  assert.ok(Math.abs(straight.x - 20) < 1e-9 && straight.z < -15, "directly away from the threat");

  const homeward = retreatTarget(self, [{ x: 20, y: 64, z: 10 }], HOME);
  assert.ok(homeward.z < 0, "still away from the threat");
  assert.ok(homeward.x < 20, "leaning toward home");

  const homeBehindThreat = retreatTarget(self, [{ x: 10, y: 64, z: 0 }], HOME);
  assert.ok(homeBehindThreat.x > 20, "never runs through the threat to reach home");

  const noThreats = retreatTarget(self, [], HOME);
  assert.ok(noThreats.x < 20, "with nothing to run from, heads home");
});

test("deathSiteDanger flags an archer covering the site or a hurt bot", () => {
  const site = { x: 0, y: 64, z: 0 };
  assert.equal(deathSiteDanger(20, site, []), null);
  assert.equal(deathSiteDanger(20, site, [{ type: "hostile", name: "zombie", position: { x: 2, y: 64, z: 0 } }]), null, "melee mobs are the site scan's job");
  assert.match(deathSiteDanger(20, site, [{ type: "hostile", name: "skeleton", position: { x: 10, y: 70, z: 0 } }]) ?? "", /skeleton/);
  assert.equal(deathSiteDanger(20, site, [{ type: "hostile", name: "skeleton", position: { x: 40, y: 64, z: 0 } }]), null, "too far to cover the site");
  assert.match(deathSiteDanger(5, site, []) ?? "", /health 5/);
});

test("deathSiteDanger flags the kind of mob that killed the bot still at the site (2026-12-01)", () => {
  const site = { x: 35, y: 10, z: -1 };
  const zombie = { type: "hostile", name: "zombie", position: { x: 37, y: 9, z: 2 } };
  assert.equal(deathSiteDanger(20, site, [zombie]), null, "an unknown killer leaves a lone zombie to the site scan");
  assert.match(deathSiteDanger(20, site, [zombie], "zombie") ?? "", /zombie that killed the bot/);
  assert.equal(deathSiteDanger(20, site, [zombie], "skeleton"), null);
  assert.equal(deathSiteDanger(20, site, [{ ...zombie, position: { x: 35, y: 10, z: 30 } }], "zombie"), null, "a far zombie is not the killer");
});

test("deathSiteDanger flags a pack of melee mobs or a creeper at the site", () => {
  const site = { x: 0, y: 64, z: 0 };
  const zombie = (x: number) => ({ type: "hostile", name: "zombie", position: { x, y: 64, z: 0 } });
  assert.equal(deathSiteDanger(20, site, [zombie(2), zombie(5)]), null);
  assert.match(deathSiteDanger(20, site, [zombie(2), zombie(5), { type: "hostile", name: "zombie_villager", position: { x: 8, y: 64, z: 0 } }]) ?? "", /3 hostiles/);
  assert.equal(deathSiteDanger(20, site, [zombie(2), zombie(5), zombie(30)]), null, "a far zombie is not part of the nest");
  assert.match(deathSiteDanger(20, site, [{ type: "hostile", name: "creeper", position: { x: 6, y: 64, z: 0 } }]) ?? "", /creeper/);
  assert.match(deathSiteDanger(20, site, [{ type: "hostile", name: "drowned", position: { x: 9, y: 62, z: 0 } }]) ?? "", /drowned/, "tridents reach the site");
});

test("attacked while swimming, the reflex makes for the bank instead of fighting a drowned", async () => {
  const h = harness();
  (h.self as { isInWater?: boolean }).isInWater = true;
  h.add(mob(7, "drowned", { x: 21, y: 63, z: 0 }));
  const shored: Point[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shore = async (_bot, toward) => {
    shored.push({ x: toward.x, y: 0, z: toward.z });
    (h.self as { isInWater?: boolean }).isInWater = false;
    return true;
  };

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, [], "no melee from the water");
  assert.equal(result.data?.retreated, true);
  assert.match(result.message ?? "", /attacked in the water/);
  assert.equal(shored.length, 1, "swam for the bank before the retreat trip");
});

test("a stale in-water flag on dry ground (just respawned) does not count as swimming", async () => {
  const h = harness();
  (h.self as { isInWater?: boolean }).isInWater = true;
  (h.self.position as unknown as { floored: () => unknown }).floored = () => h.self.position;
  (h.bot as unknown as { blockAt: () => { name: string } }).blockAt = () => ({ name: "grass_block" });
  h.add(mob(8, "zombie", { x: 22, y: 64, z: 0 }));

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, ["zombie"], "fought on land as usual");
  assert.doesNotMatch(result.message ?? "", /attacked in the water/);
});

test("outnumbered by three hostiles, the reflex runs instead of fighting", async () => {
  const h = harness();
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));
  h.add(mob(8, "zombie", { x: 24, y: 64, z: 2 }));
  h.add(mob(9, "spider", { x: 25, y: 64, z: -2 }));

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, []);
  assert.equal(result.data?.retreated, true);
  assert.match(result.message ?? "", /outnumbered by 3/);
  assert.ok(h.travels.at(-1)!.to.x < h.self.position.x, "ran away from the pack");
});

test("a crowd that gathers mid-fight makes the reflex run", async () => {
  // Death 74 (23:55): one zombie became a skeleton and three zombies while
  // the bot fought, 16 -> 0 health, with no retreat until health 0.
  const h = harness();
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));
  h.hooks.attack = () => {
    h.add(mob(8, "zombie", { x: 26, y: 64, z: 3 }));
    h.add(mob(9, "zombie", { x: 15, y: 64, z: -4 }));
    h.add(mob(10, "skeleton", { x: 24, y: 64, z: 6 }));
    return new Promise<void>(() => undefined);
  };

  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(h.attacked, ["zombie"]);
  assert.match(result.message ?? "", /outnumbered by 4 hostiles while fighting the zombie/);
  assert.ok(h.travels.length >= 1, "ran for it");
});

test("a creeper close by is evaded before the zombie in reach is fought", async () => {
  // Death 80 (18:54, 2026-10-05): fighting a zombie while a creeper beside
  // it went off, from full health.
  const h = harness();
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));
  h.add(mob(8, "creeper", { x: 24, y: 64, z: 2 }));
  await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.ok(!h.attacked.includes("zombie") || h.travels.length > 0, "backed away from the creeper");
  assert.ok(h.travels.length >= 1, "an evasion trip");
  assert.notEqual(h.attacked[0], "zombie", "did not open on the zombie");
});

test("a death site near another recent death is a trap, not a recovery trip", async () => {
  // Deaths 85 and 86 (20:36, 20:40, 2026-10-05): recovery trips back into
  // the caves at 9,48,6 where death 83 had happened an hour before.
  const { recentDeathNearby } = await import("./death-recovery.js");
  const now = Date.parse("2026-10-06T03:36:00Z");
  const deaths = [
    { id: 84, x: 2, y: 52, z: 8, createdAt: "2026-10-06T03:30:51Z" },
    { id: 83, x: 9, y: 48, z: 6, createdAt: "2026-10-06T02:27:29Z" },
    { id: 70, x: 9, y: 48, z: 6, createdAt: "2026-10-05T20:00:00Z" },
  ];
  assert.deepEqual(recentDeathNearby(deaths, { deathId: 84, x: 2, y: 52, z: 8 }, now), { id: 83 });
  assert.equal(recentDeathNearby(deaths, { deathId: 84, x: 200, y: 64, z: 8 }, now), null, "far away");
  assert.equal(recentDeathNearby(deaths.slice(0, 1).concat(deaths.slice(2)), { deathId: 84, x: 2, y: 52, z: 8 }, now), null, "too long ago");
});

test("on the surface only a death in the same fight makes a trap", async () => {
  // Death 677 (13:15, 2026-12-15): 19 blocks from home in the morning with
  // an iron kit and shield, written off for death 676 by the door at 11:45.
  const { recentDeathNearby } = await import("./death-recovery.js");
  const now = Date.parse("2026-12-15T21:15:36Z");
  const site = { deathId: 677, x: 480, y: 72, z: 346 };
  const earlier = [{ id: 676, x: 497, y: 69, z: 342, createdAt: "2026-12-15T19:45:01Z" }];
  assert.equal(recentDeathNearby(earlier, site, now, false), null, "an old surface death is no trap");
  assert.deepEqual(recentDeathNearby(earlier, site, now, true), { id: 676 }, "under cover it still is");
  const sameFight = [{ id: 676, x: 497, y: 69, z: 342, createdAt: "2026-12-15T21:14:40Z" }];
  assert.deepEqual(recentDeathNearby(sameFight, site, now, false), { id: 676 });
});

test("a death site sees the sky through air and leaves, not through rock", async () => {
  const { underCover } = await import("./death-recovery.js");
  const site = { x: 0.5, y: 64, z: 0.5 };
  const open = (_x: number, y: number, _z: number) => ({ name: y === 70 ? "oak_leaves" : "air", boundingBox: y === 70 ? "block" : "empty" });
  assert.equal(underCover(open, site), false);
  assert.equal(underCover((x, y, z) => (y === 80 ? { name: "stone", boundingBox: "block" } : open(x, y, z)), site), true);
  assert.equal(underCover((x, y, z) => (y === 90 ? null : open(x, y, z)), site), true, "unloaded counts as covered");
  // Death 681: under the base's plank roof, with the bot's own cobblestone below it.
  const base = (x: number, y: number, z: number) => (y === 73 ? { name: "oak_planks", boundingBox: "block" } : y === 72 ? { name: "cobblestone", boundingBox: "block" } : open(x, y, z));
  assert.equal(underCover(base, { x: 500, y: 70, z: 338 }), false, "a built roof is no cave");
});

test("a nearby target with no observed combat progress releases the fight early", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const h = harness();
  h.add(mob(7, "skeleton", { x: 22, y: 64, z: 0 }));
  h.hooks.attack = () => new Promise<void>(() => undefined);
  const run = h.runner.defendSelf({ reflex: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(8_000);
  const result = await run;
  assert.equal(result.data?.retreated, true);
  assert.match(result.message ?? "", /no combat progress/);
  assert.equal(h.bot.listenerCount("entityHurt"), 0);
});

test("observed target damage extends the combat progress budget", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const h = harness();
  const target = h.add(mob(7, "skeleton", { x: 22, y: 64, z: 0 }));
  h.hooks.attack = () => new Promise<void>(() => undefined);
  const run = h.runner.defendSelf({ reflex: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(7_000);
  (h.bot as unknown as EventEmitter).emit("entityHurt", target);
  t.mock.timers.tick(7_000);
  assert.equal(h.travels.length, 0, "a fight landing hits remains active");
  t.mock.timers.tick(1_000);
  const result = await run;
  assert.equal(result.data?.retreated, true);
});

test("a zombie crowd is fought from a two-block perch instead of fled", async () => {
  const h = harness();
  (h.self as unknown as { onGround: boolean }).onGround = true;
  (h.bot as unknown as { inventory: object }).inventory = { items: () => [{ name: "cobblestone", count: 20 }] };
  const towered: number[] = [];
  const hits: string[] = [];
  const runner = new DefenseRunner({
    ...(h.runner as unknown as { opts: ConstructorParameters<typeof DefenseRunner>[0] }).opts,
    actions: {
      ...(h.runner as unknown as { actions: DefenseActions }).actions,
      tower: async (_bot, steps) => { towered.push(steps); h.self.position.y += steps; return steps; },
      hit: (_bot, target) => { hits.push(target.name ?? "?"); (target as unknown as Mob).health = 0; delete h.entities[target.id]; },
    },
  });
  h.add(mob(7, "zombie", { x: 21, y: 64, z: 0 }));
  h.add(mob(8, "zombie", { x: 20, y: 64, z: 1 }));
  h.add(mob(9, "husk", { x: 19, y: 64, z: 0 }));

  const result = await runner.defendSelf({ reflex: true, radius: 24 });

  assert.deepEqual(towered, [2]);
  assert.equal(h.travels.length, 0, "did not run");
  assert.equal(hits.length, 3);
  assert.equal(result.ok, true);
  assert.equal(result.data?.kills, 3);
});

test("a perch is only trusted against mobs that cannot climb, shoot, or explode", () => {
  assert.equal(perchHolds(["zombie", "zombie", "husk"], 10), true);
  assert.equal(perchHolds(["zombie", "spider"], 10), false);
  assert.equal(perchHolds(["zombie", "skeleton"], 10), false);
  assert.equal(perchHolds(["zombie", "creeper"], 10), false);
  assert.equal(perchHolds(["zombie"], 1), false, "needs two blocks");
  assert.equal(perchHolds([], 10), false);
});

test("a creeper only guards the death site when it is near the drops", () => {
  // 2026-10-28 18:40: a creeper 12 blocks off ended the recovery at once and the iron kit despawned.
  const site = { x: 0, y: 16, z: 0 };
  assert.equal(deathSiteDanger(20, site, [{ type: "hostile", name: "creeper", position: { x: 12, y: 16, z: 0 } }]), null);
  assert.match(deathSiteDanger(20, site, [{ type: "hostile", name: "creeper", position: { x: 5, y: 16, z: 0 } }]) ?? "", /creeper/);
});

test("a guarded death site is waited out until the drops are due to despawn", async () => {
  let clock = 0;
  const pause = async (ms: number) => { clock += ms; };
  const now = () => clock;
  // The skeleton wanders off after ten seconds.
  assert.equal(await waitForClearSite(() => (clock < 10_000 ? "skeleton" : null), 60_000, () => true, pause, now), "clear");
  // It never leaves: give up at the deadline, not before.
  clock = 0;
  assert.equal(await waitForClearSite(() => "skeleton", 60_000, () => true, pause, now), "expired");
  assert.ok(clock >= 60_000);
  // A pause (self-defense preempting) ends the wait as an interruption.
  assert.equal(await waitForClearSite(() => "skeleton", 60_000, () => false, pause, now), "interrupted");
  // Deaths 536, 537: zombies drifting in and out of the radius. A two-second
  // gap is not clear; the site must stay clear for a stretch.
  clock = 0;
  const drifting = () => (clock % 10_000 < 8_000 ? "3 hostiles" : null);
  assert.equal(await waitForClearSite(drifting, 60_000, () => true, pause, now), "expired");
  clock = 0;
  assert.equal(await waitForClearSite(() => (clock < 10_000 ? "zombie" : null), 60_000, () => true, pause, now), "clear");
  assert.ok(clock >= 30_000, "clear only after holding clear");
});

test("outnumbered underground, the reflex walls in instead of running into rock", async () => {
  // 2026-12-09 12:56: in a cave of zombies, a witch and endermen the run
  // failed at 7 health and the bot died with its whole iron kit.
  const h = harness({ self: { x: 20, y: 40, z: 0 } });
  (h.runner as unknown as { opts: { state: { home: Point } } }).opts.state.home = HOME;
  (h.bot as unknown as { blockAt: (p: Point) => { name: string; boundingBox: string } }).blockAt = (p) => p.y >= 42 ? { name: "stone", boundingBox: "block" } : { name: "air", boundingBox: "empty" };
  let walled = 0;
  (h.runner as unknown as { actions: DefenseActions }).actions.wallIn = async () => { walled += 1; return true; };
  h.add(mob(7, "zombie", { x: 22, y: 40, z: 0 }));
  h.add(mob(8, "zombie", { x: 24, y: 40, z: 2 }));
  h.add(mob(9, "witch", { x: 25, y: 40, z: -2 }));
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(walled, 1);
  assert.equal(result.ok, true);
  assert.match(result.message ?? "", /walled in/);
  assert.equal(h.travels.length, 0, "no run into the rock");
});

test("with no armor the bot breaks off at 12 health, not 8, shield or not", async () => {
  // 2026-12-09 14:23: two skeletons, 20 -> 6.8 in 11 s, dead in the retreat.
  // Death 565 (2026-12-12): a shield but no armor, 20 -> 6 in 11 s against a zombie.
  const bare = { inventory: { slots: [] } } as unknown as Bot;
  const shielded = { inventory: { slots: Object.assign([], { 45: { name: "shield" } }) } } as unknown as Bot;
  const armored = { inventory: { slots: Object.assign([], { 6: { name: "iron_chestplate" } }) } } as unknown as Bot;
  assert.equal(unprotected(bare), true);
  assert.equal(unprotected(shielded), true, "a shield alone is no armor");
  assert.equal(unprotected(armored), false);
  const h = harness();
  (h.bot as unknown as { inventory: { items: () => []; slots: [] } }).inventory = { items: () => [], slots: [] };
  // Two archers out of melee range, as at 14:23.
  const skeleton = h.add(mob(7, "skeleton", { x: 24.5, y: 64, z: 0 }));
  h.add(mob(8, "skeleton", { x: 24, y: 64, z: 3 }));
  h.hooks.attack = async () => { h.bot.health = 11; await new Promise((resolve) => setTimeout(resolve, 600)); skeleton.health = 0; };
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(result.data?.retreated, true, result.message);
});

test("a wall-in lays the missing floor under an open side before the wall", () => {
  // 2026-12-10 00:23: uneven cave floor, an open side with nothing under it.
  // Bot at 0,40,0 on stone; east side open with a hole below it; roof of stone.
  const world = (x: number, y: number, z: number): string => {
    if (x === 0 && z === 0 && (y === 40 || y === 41)) return "air";
    if (x === 1 && z === 0 && y >= 38 && y <= 41) return "air"; // the open side and the hole under it
    return "stone";
  };
  const plan = wallInPlacements(world, { x: 0, y: 40, z: 0 });
  assert.ok(plan !== null);
  assert.deepEqual(plan.map((p) => `${p.cell.x},${p.cell.y},${p.cell.z}<-${p.reference.x},${p.reference.y},${p.reference.z}`), [
    "1,39,0<-0,39,0", // floor against the side of the bot's own floor
    "1,40,0<-1,39,0", // wall on that floor
    "1,41,0<-1,40,0", // head wall on the wall
  ]);
  // Water beside the bot cannot be walled.
  assert.equal(wallInPlacements((x, y, z) => (x === 1 && z === 0 && y === 40 ? "water" : world(x, y, z)), { x: 0, y: 40, z: 0 }), null);
});

test("a wall-in gap with a mob standing in it is named, not placed into", () => {
  // 2026-12-11 04:26, 04:29: two tunnel wall-ins holding cobblestone were
  // refused; the server will not put a block inside a body.
  const self = { type: "player", name: "CobbleBob", position: { x: 0.5, y: 40, z: 0.5 }, width: 0.6, height: 1.8 };
  const zombie = { type: "hostile", name: "zombie", position: { x: 1.4, y: 40, z: 0.5 }, width: 0.6, height: 1.95 };
  const item = { type: "object", name: "item", position: { x: -0.5, y: 40, z: 0.5 } };
  const bot = { entity: self, entities: { 1: self, 2: zombie, 3: item } } as any;
  assert.equal(occupantOf(bot, { x: 1, y: 40, z: 0 }), "zombie", "feet cell");
  assert.equal(occupantOf(bot, { x: 1, y: 41, z: 0 }), "zombie", "head cell");
  assert.equal(occupantOf(bot, { x: 0, y: 42, z: 0 }), null, "the roof is clear");
  assert.equal(occupantOf(bot, { x: 0, y: 40, z: 0 }), null, "the bot itself does not count");
  assert.equal(occupantOf(bot, { x: -1, y: 40, z: 0 }), null, "a dropped item does not block a block");
});

test("on open ground, a failed retreat walls in where the bot stands", async () => {
  // Death 549 (2026-12-11): three zombies and an enderman in a forest at
  // midday; the run failed at 6.7 health with the new iron kit on.
  const h = harness();
  let walled = 0;
  (h.runner as unknown as { actions: DefenseActions }).actions.wallIn = async () => { walled += 1; return true; };
  h.hooks.travel = () => ({ status: "failed", error: "no path" } as never);
  h.add(mob(7, "zombie", { x: 22, y: 64, z: 0 }));
  h.add(mob(8, "zombie", { x: 24, y: 64, z: 2 }));
  h.add(mob(9, "enderman", { x: 25, y: 64, z: -2 }));
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(walled, 1);
  assert.equal(result.ok, true, result.message);
  assert.match(result.message ?? "", /walled in after a failed retreat/);
});

test("a creeper closing in on a retreat is blocked with the shield, then the run goes on", async () => {
  // Death 550 (2026-12-11): retreating from three hostiles in full iron with
  // a shield, the bot ran on while a creeper closed in and blew it up.
  const h = harness();
  (h.bot as unknown as { inventory: { slots: unknown[] } }).inventory.slots = Object.assign([], { 45: { name: "shield" } });
  const blocked: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shieldBlock = async (_bot, threat) => { blocked.push(threat.name ?? "?"); (threat as unknown as Mob).health = 0; };
  h.add(mob(7, "zombie", { x: 26, y: 64, z: 0 }));
  h.add(mob(8, "zombie", { x: 26, y: 64, z: 2 }));
  h.add(mob(9, "skeleton", { x: 27, y: 64, z: -2 }));
  let runs = 0;
  h.hooks.travel = (_to, options) => {
    runs += 1;
    // On the first run a creeper steps out right beside the bot.
    if (runs === 1) {
      h.add(mob(10, "creeper", { x: 22, y: 64, z: 0 }));
      if (options.shouldAbort?.() === true) return { status: "aborted" } as never;
    }
    return { status: "arrived" };
  };
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.deepEqual(blocked, ["creeper"]);
  assert.ok(runs >= 2, "the run resumes after the block");
  assert.equal(result.ok, true, result.message);
});

test("a cave bat in a wall-in gap is named; the bot's own off-centre body is caught too", () => {
  // Death 552 (2026-12-11 14:41): a refused gap at 59,47,-68 with no occupant
  // named; bats are "ambient", which the check skipped.
  const self = { type: "player", name: "CobbleBob", position: { x: 58.5, y: 47, z: -67.5 }, width: 0.6, height: 1.8 };
  const bat = { type: "ambient", name: "bat", position: { x: 59.5, y: 47.3, z: -67.5 }, width: 0.5, height: 0.9 };
  const arrow = { type: "projectile", name: "arrow", position: { x: 57.5, y: 47.2, z: -67.5 }, width: 0.5, height: 0.5 };
  const bot = { entity: self, entities: { 1: self, 2: bat, 3: arrow } } as any;
  assert.equal(occupantOf(bot, { x: 59, y: 47, z: -68 }), "bat");
  assert.equal(occupantOf(bot, { x: 57, y: 47, z: -68 }), null, "an arrow does not block a block");
  assert.equal(bodyOverlaps({ x: 58.5, y: 47, z: -67.5 }, { x: 59, y: 47, z: -68 }), false, "centred: clear of the side cell");
  assert.equal(bodyOverlaps({ x: 58.85, y: 47, z: -67.5 }, { x: 59, y: 47, z: -68 }), true, "knocked toward it");
  assert.equal(bodyOverlaps({ x: 58.5, y: 47, z: -67.5 }, { x: 58, y: 49, z: -68 }), false, "the roof is above the head");
});

test("at the retreat floor with one zombie in melee and a skeleton shooting, the bot breaks off", async () => {
  // Death 554 (2026-12-11): in iron armor it fought one zombie for 29 s to
  // the end while a skeleton shot it; the zombie was the only mob in melee.
  const h = harness();
  (h.bot as unknown as { inventory: { items: () => []; slots: unknown[] } }).inventory = { items: () => [], slots: Object.assign([], { 45: { name: "shield" } }) };
  const zombie = h.add(mob(7, "zombie", { x: 21.5, y: 64, z: 0 }));
  h.add(mob(8, "skeleton", { x: 30, y: 64, z: 0 }));
  // The zombie never dies: only a break-off ends the fight (stop resolves it).
  h.hooks.attack = () => { h.bot.health = 6; return new Promise<void>(() => undefined); };
  const started = Date.now();
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(result.data?.retreated, true, result.message);
  assert.ok(Date.now() - started < 5_000, "broke off in the fight, not at the kill timeout");
  assert.ok(zombie.health !== 0);
});

test("a creeper within blocking range is shielded before a crowd sends the bot to wall in", async () => {
  // Death 556 (2026-12-11): the crowd rule walled the bot in, and a creeper
  // beside the cell blew it up through the wall.
  const h = harness();
  (h.bot as unknown as { inventory: { slots: unknown[] } }).inventory.slots = Object.assign([], { 45: { name: "shield" } });
  const order: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.shieldBlock = async (_bot, threat) => { order.push(`shield:${threat.name}`); (threat as unknown as Mob).health = 0; };
  (h.runner as unknown as { actions: DefenseActions }).actions.wallIn = async () => { order.push("wallIn"); return true; };
  h.hooks.travel = () => ({ status: "failed", error: "no path" } as never);
  h.add(mob(7, "creeper", { x: 22, y: 64, z: 0 }));
  h.add(mob(8, "zombie", { x: 25, y: 64, z: 2 }));
  h.add(mob(9, "zombie", { x: 26, y: 64, z: -2 }));
  h.add(mob(10, "zombie", { x: 27, y: 64, z: 0 }));
  await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(order[0], "shield:creeper", order.join(" "));
});

test("a wall-in also closes the four corners at feet and head height", () => {
  // Death 563 (2026-12-12): walled in, the bot was hit to death by zombies
  // reaching across the corners from the diagonal cells.
  const cells = diagonalCells({ x: 5, y: 60, z: 5 });
  assert.equal(cells.length, 8);
  assert.ok(cells.every((c) => Math.abs(c.x - 5) === 1 && Math.abs(c.z - 5) === 1 && (c.y === 60 || c.y === 61)));
});

test("a pillager patrol in the open is walled out before the bot tries to run", async () => {
  // 2026-12-13: patrols of three or more pillagers killed the bot six times,
  // each time breaking off "outnumbered" and running across the plains
  // through crossbow fire.
  const h = harness();
  const order: string[] = [];
  (h.runner as unknown as { actions: DefenseActions }).actions.wallIn = async () => { order.push("wallIn"); return true; };
  h.hooks.travel = () => { order.push("travel"); return { status: "failed", error: "no path" } as never; };
  h.add(mob(7, "pillager", { x: 26, y: 64, z: 0 }));
  h.add(mob(8, "pillager", { x: 27, y: 64, z: 3 }));
  h.add(mob(9, "pillager", { x: 27, y: 64, z: -3 }));
  const result = await h.runner.defendSelf({ reflex: true, radius: 24 });
  assert.equal(order.find((step) => step === "wallIn" || step === "travel"), "wallIn", order.join(" "));
  assert.equal(result.data?.retreated, true, result.message);
});

test("a recovery trip that ends at the site picks up whatever the trip reported", async () => {
  // Death 686 (2026-12-15 23:06): one block from the drops, the trip "failed".
  const { atDeathSite } = await import("./death-recovery.js");
  const site = { x: 497.5, y: 14, z: 311.5 };
  assert.equal(atDeathSite({ x: 497.5, y: 15, z: 311.5 }, site), true);
  assert.equal(atDeathSite({ x: 498.5, y: 71, z: 341.5 }, site), false);
  assert.equal(atDeathSite(null, site), false);
});

test("a deep death site is not dug down to with bare hands", async () => {
  // Deaths 687 (y=16) and 688 (y=-36), 2026-12-16, home at y=71.
  const { deepSiteWithoutPickaxe } = await import("./death-recovery.js");
  assert.equal(deepSiteWithoutPickaxe(-36, 71, []), true);
  assert.equal(deepSiteWithoutPickaxe(-36, 71, ["stone_pickaxe"]), false, "with a pickaxe it may go");
  assert.equal(deepSiteWithoutPickaxe(60, 71, []), false, "a shallow site is a walk");
  assert.equal(deepSiteWithoutPickaxe(-36, null, []), false);
});

test("deep death recovery plans a stone or wooden pickaxe from home chest stock", async () => {
  const { deepRecoveryPickaxePlan } = await import("./death-recovery.js");
  assert.deepEqual(deepRecoveryPickaxePlan({ cobblestone: 12, oak_log: 4 }), {
    withdraw: [{ item: "cobblestone", count: 3 }, { item: "oak_log", count: 1 }],
    craft: "stone_pickaxe",
  });
  assert.deepEqual(deepRecoveryPickaxePlan({ oak_log: 25, bread: 50 }), {
    withdraw: [{ item: "oak_log", count: 2 }],
    craft: "wooden_pickaxe",
  });
  assert.deepEqual(deepRecoveryPickaxePlan({ cobblestone: 3, stick: 2 }), {
    withdraw: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }],
    craft: "stone_pickaxe",
  });
  assert.deepEqual(deepRecoveryPickaxePlan({ bread: 50 }), {
    withdraw: [],
    craft: null,
  });
});

test("diamond gear at a trap site is worth the trip back", async () => {
  // Death 693 (2026-12-16): the portal's first diamond pickaxe despawned.
  const { carriesPreciousGear } = await import("./death-recovery.js");
  assert.equal(carriesPreciousGear({ diamond_pickaxe: 1, bucket: 1 }), true);
  assert.equal(carriesPreciousGear({ iron_pickaxe: 1, cobblestone: 64 }), false);
  assert.equal(carriesPreciousGear({ diamond: 2 }), true, "loose diamonds are the pickaxe to come");
});

test("retreatResult returns interrupted when aborted during wallIn without retreating", async () => {
  const { DefenseRunner } = await import("./defense.js");
  const { default: pino } = await import("pino");
  const { Vec3 } = await import("vec3");
  const controller = new AbortController();
  let retreatCalled = false;
  const bot = {
    entity: { position: new Vec3(0, 40, 0) },
    health: 8,
    entities: {},
    blockAt: (at: InstanceType<typeof Vec3>) => ({ name: at.y > 40 ? "stone" : "air", boundingBox: at.y > 40 ? "block" : "empty" }),
  } as any;
  const runner = new DefenseRunner({
    bot,
    bus: { emit: () => undefined } as any,
    state: { home: null, addEvent: () => undefined } as any,
    skills: { record: () => undefined } as any,
    config: {} as any,
    logger: pino({ level: "silent" }),
    actions: {
      wallIn: async () => {
        controller.abort(new Error("task paused"));
        return "aborted";
      },
      stop: async () => undefined,
    } as any,
  });
  const internal = runner as any;
  internal.signals = { signal: controller.signal, cancelled: false, checkpoint: () => !controller.signal.aborted };
  internal.retreat = async () => { retreatCalled = true; return false; };
  internal.perchFight = async () => null;
  internal.underground = () => true;
  const res = await internal.retreatResult({ kind: "self", kills: 0, blocked: 0, retreated: false, interruptions: 0 }, "health low");
  assert.equal(res.status, "interrupted");
  assert.equal(retreatCalled, false);
});

test("retreatResult stops immediately when health is already 0 without walling in or retreating", async () => {
  const { DefenseRunner } = await import("./defense.js");
  const { default: pino } = await import("pino");
  const { Vec3 } = await import("vec3");
  let wallInCalled = false;
  let retreatCalled = false;
  const bot = {
    entity: { position: new Vec3(0, 40, 0) },
    health: 0,
    entities: {},
    blockAt: () => ({ name: "stone", boundingBox: "block" }),
  } as any;
  const runner = new DefenseRunner({
    bot,
    bus: { emit: () => undefined } as any,
    state: { home: null, addEvent: () => undefined } as any,
    skills: { record: () => undefined } as any,
    config: {} as any,
    logger: pino({ level: "silent" }),
    actions: {
      wallIn: async () => { wallInCalled = true; return true; },
      stop: async () => undefined,
    } as any,
  });
  const internal = runner as any;
  internal.signals = { signal: new AbortController().signal, cancelled: false, checkpoint: () => true };
  internal.retreat = async () => { retreatCalled = true; return false; };
  const res = await internal.retreatResult({ kind: "self", kills: 0, blocked: 0, retreated: false, interruptions: 0 }, "zombie hit");
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "DANGER_TOO_HIGH");
  assert.equal(wallInCalled, false);
  assert.equal(retreatCalled, false);
});

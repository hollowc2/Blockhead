import assert from "node:assert/strict";
import { test } from "node:test";
import { developmentPlots, type FarmBlock, type FarmLookup } from "./farm.js";
import { nextPlotToDevelop, surveyPlot } from "./develop-land.js";

const HOME = { x: 0, y: 64, z: 0 };

/** Flat grass at y=63 everywhere, with per-position overrides. */
function world(overrides: Record<string, FarmBlock> = {}): FarmLookup {
  return (x, y, z) => {
    const hit = overrides[`${x},${y},${z}`];
    if (hit !== undefined) return hit;
    if (y < 63) return { name: "stone" };
    if (y === 63) return { name: "grass_block" };
    return { name: "air" };
  };
}

test("development plots run outward ring by ring, home plots first", () => {
  const plots = developmentPlots();
  assert.deepEqual(plots.slice(0, 3), [{ dx: -8, dz: 0 }, { dx: 8, dz: 0 }, { dx: 0, dz: -8 }]);
  const rings = plots.map((p) => Math.max(Math.abs(p.dx), Math.abs(p.dz)));
  assert.deepEqual([...rings].sort((a, b) => a - b), rings, "never an outer ring before an inner one");
  assert.ok(plots.length > 20, `${plots.length} plots`);
});

test("a tree on a plot is cleared at crop and walking height; the canopy is left", () => {
  const tree: Record<string, FarmBlock> = {};
  for (let y = 64; y <= 69; y++) tree[`16,${y},0`] = { name: "oak_log" };
  for (let y = 67; y <= 70; y++) tree[`17,${y},0`] = { name: "oak_leaves" };
  tree["15,64,1"] = { name: "short_grass" };
  const survey = surveyPlot(HOME, { dx: 16, dz: 0 }, world(tree));
  assert.equal(survey.groundColumns, 25);
  assert.deepEqual(survey.clear.map((c) => `${c.x},${c.y},${c.z}:${c.name}`).sort(), ["15,64,1:short_grass", "16,64,0:oak_log", "16,65,0:oak_log"]);
});

test("dirt buried in a hill taller than the search window is not field ground", () => {
  // 2026-11-02: plots in a hillside surveyed as flat ground at home+12.
  const hill: Record<string, FarmBlock> = {};
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = 64; y <= 90; y++) hill[`${24 + dx},${y},${dz}`] = { name: "dirt" };
  const survey = surveyPlot(HOME, { dx: 24, dz: 0 }, world(hill));
  assert.equal(survey.groundColumns, 0);
});

test("the next plot skips farmland, water and an owner's reserved build", () => {
  const overrides: Record<string, FarmBlock> = {};
  // The three home plots are already fields.
  for (const [cx, cz] of [[-8, 0], [8, 0], [0, -8]]) overrides[`${cx},63,${cz}`] = { name: "farmland" };
  // The nearest ring-2 plot (-16,0... by order) is a lake.
  const first = developmentPlots()[3]!;
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) overrides[`${first.dx + dx},63,${first.dz + dz}`] = { name: "water" };
  const second = developmentPlots()[4]!;
  const reserved = new Set([`${second.dx},64,${second.dz}`]);
  const next = nextPlotToDevelop(HOME, world(overrides), reserved);
  assert.ok(next !== null);
  assert.deepEqual(next.offset, developmentPlots()[5]);
});

test("a plot of growing wheat is a field already", () => {
  // 14:36 (2026-10-05): the west home plot, all wheat, was taken for an
  // undeveloped plot because a crop on top hid the farmland.
  const overrides: Record<string, FarmBlock> = {};
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    overrides[`${-8 + dx},63,${dz}`] = { name: "farmland" };
    overrides[`${-8 + dx},64,${dz}`] = { name: "wheat", age: 3 };
  }
  const survey = surveyPlot(HOME, { dx: -8, dz: 0 }, world(overrides));
  assert.equal(survey.farmland, 25);
  assert.notDeepEqual(nextPlotToDevelop(HOME, world(overrides))?.offset, { dx: -8, dz: 0 });
});

/** The three home plots as fields, plus `outer` outer plots as fields. */
function developed(outer: number): Record<string, FarmBlock> {
  const fields: Record<string, FarmBlock> = {};
  for (const p of developmentPlots().slice(0, 3 + outer)) fields[`${p.dx},63,${p.dz}`] = { name: "farmland" };
  return fields;
}

test("fields and buildings stay in balance: two outer fields per building", async () => {
  const { nextDevelopment, FIELDS_PER_BUILDING } = await import("./develop-land.js");
  assert.equal(FIELDS_PER_BUILDING, 2);
  // Building, field, field, building, ...: one building and one field
  // makes a field next.
  assert.equal(nextDevelopment(HOME, world(developed(1)), new Set(), { buildBusy: false, buildings: 1 })?.kind, "field");
  // One building and two fields: the second building is due, and it is a shed.
  const next = nextDevelopment(HOME, world(developed(2)), new Set(), { buildBusy: false, buildings: 1 });
  assert.equal(next?.kind, "building");
  assert.ok(next?.kind === "building" && next.building === "storage_shed");
  // While a building is going up, fields keep coming.
  assert.equal(nextDevelopment(HOME, world(developed(4)), new Set(), { buildBusy: true, buildings: 1 })?.kind, "field");
});

test("a building goes on the flattest nearby plot; steep ground is levelled, not skipped", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const outer = developmentPlots().slice(3);
  const land = developed(0);
  // The nearest open plot is a 3-block slope; the second is flat.
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    const x = outer[0]!.dx + dx; const z = outer[0]!.dz + dz;
    for (let y = 64; y <= 63 + Math.max(0, dx + 1); y++) land[`${x},${y},${z}`] = { name: "dirt" };
    land[`${x},${63 + Math.max(0, dx + 1)},${z}`] = { name: "grass_block" };
  }
  const flat = nextDevelopment(HOME, world(land), new Set(), { buildBusy: false, buildings: 0 });
  assert.ok(flat?.kind === "building");
  assert.deepEqual(flat.survey.offset, outer[1], "the flat plot wins");
  // With only the slope left nearby, it is still built on (levelled).
  const steepOnly = { ...land };
  for (const p of outer.slice(1)) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) steepOnly[`${p.dx + dx},63,${p.dz + dz}`] = { name: "water" };
  const slope = nextDevelopment(HOME, world(steepOnly), new Set(), { buildBusy: false, buildings: 0 });
  assert.ok(slope?.kind === "building");
  assert.deepEqual(slope.survey.offset, outer[0]);
});

test("levelling cuts ground above the pad and fills dips up to it", async () => {
  const { levelPlan } = await import("./develop-land.js");
  const land: Record<string, FarmBlock> = { "1,64,1": { name: "dirt" }, "1,65,1": { name: "grass_block" }, "2,63,2": { name: "air" } };
  const plan = levelPlan({ x: 0, z: 0 }, 63, 7, world(land));
  assert.deepEqual(plan.cut, [{ x: 1, y: 65, z: 1 }, { x: 1, y: 64, z: 1 }], "top down");
  assert.deepEqual(plan.fill, [{ x: 2, y: 63, z: 2 }]);
});

test("a built site is left alone", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const outer = developmentPlots().slice(3);
  const built = developed(0);
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) built[`${outer[0]!.dx + dx},68,${outer[0]!.dz + dz}`] = { name: "oak_planks" };
  const next = nextDevelopment(HOME, world(built), new Set(), { buildBusy: false, buildings: 0 });
  assert.notDeepEqual(next?.survey.offset, outer[0]);
});

test("away from home there may be work: the run walks home and judges there", async () => {
  // 16:31 (2026-10-05): restarted 46 blocks out, development said "no work"
  // from there and the bot stood idle.
  const { DevelopLandRunner } = await import("./develop-land.js");
  const bot = { entity: { position: { x: 76, y: 97, z: 6 } }, blockAt: () => null } as never;
  const runner = new DevelopLandRunner({ bot, state: { home: { x: 65, y: 96, z: 51, dimension: "overworld" } }, logger: {} } as never);
  assert.equal(runner.hasWork(), true);
});

test("development keeps going outward once the inner rings are done", () => {
  // 21:46 (2026-10-05): every plot within 24 blocks was developed and the
  // bot stood idle.
  const plots = developmentPlots();
  assert.ok(plots.some((p) => Math.max(Math.abs(p.dx), Math.abs(p.dz)) === 48), "plots out to 48 blocks");
  const all: Record<string, FarmBlock> = {};
  for (const p of plots) if (Math.max(Math.abs(p.dx), Math.abs(p.dz)) <= 24) all[`${p.dx},63,${p.dz}`] = { name: "farmland" };
  const next = nextPlotToDevelop(HOME, world(all));
  assert.ok(next !== null && Math.max(Math.abs(next.offset.dx), Math.abs(next.offset.dz)) === 32, JSON.stringify(next?.offset));
});

test("leftover trunk over a field is taken down before the land expands", async () => {
  // Owner, 2026-10-05: the cleared areas still had partial trees hanging
  // over them. Clearing cut a trunk at crop height and left the rest.
  const { nextDevelopment } = await import("./develop-land.js");
  const land = developed(1);
  const field = developmentPlots()[3]!;
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    land[`${field.dx + dx},63,${field.dz + dz}`] = { name: "farmland" };
    land[`${field.dx + dx},64,${field.dz + dz}`] = { name: "wheat", age: 4 };
  }
  for (let y = 67; y <= 70; y++) land[`${field.dx + 1},${y},${field.dz}`] = { name: "oak_log" };
  land[`${field.dx + 1},71,${field.dz}`] = { name: "oak_leaves" };
  const next = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0 });
  assert.equal(next?.kind, "tidy");
  assert.deepEqual(next?.survey.leftoverLogs.map((c) => c.y).sort(), [67, 68, 69, 70]);
  const infeasible = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, canTidyLog: () => false });
  assert.equal(infeasible?.kind, "field", "logs with no supported approach must not consume repeated cleanup tasks");
  const feasible = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, canTidyLog: log => log.y === 67 });
  assert.equal(feasible?.kind, "tidy", "one reachable log is enough for useful cleanup");
  const skipped = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, tidySkip: new Set([`${field.dx},${field.dz}`]) });
  assert.equal(skipped?.kind, "field", "an unreachable trunk does not hold development up");
});

test("a field run with no hoe and no wood on hand fetches wood first", async () => {
  // 2026-10-05 23:41, 23:46: "missing ingredients for 'wooden_hoe'" with 367
  // seeds held; the field at -24,0 failed twice without tilling a cell.
  const { hoeWoodShort } = await import("./farm.js");
  assert.equal(hoeWoodShort({ hoe: false, planks: 0, logs: 0, sticks: 0 }), true);
  assert.equal(hoeWoodShort({ hoe: false, planks: 3, logs: 0, sticks: 0 }), true, "three planks cannot make both the sticks and the head");
  // 04:16 (2026-10-06): the table at home was out of reach and four planks
  // could not also make a new one.
  assert.equal(hoeWoodShort({ hoe: false, planks: 4, logs: 0, sticks: 0 }), true, "a new table needs four more");
  assert.equal(hoeWoodShort({ hoe: false, planks: 0, logs: 2, sticks: 0 }), false, "two logs make the table, sticks and head");
  assert.equal(hoeWoodShort({ hoe: false, planks: 6, logs: 0, sticks: 2 }), false);
  assert.equal(hoeWoodShort({ hoe: true, planks: 0, logs: 0, sticks: 0 }), false);
});

test("a tree farm plot reads its sapling cells: planted, grown, or empty", async () => {
  // Owner, 2026-10-06: "start a tree farm if needed".
  const { surveyTreeFarm } = await import("./develop-land.js");
  const plot = developmentPlots()[3]!;
  const at = (dx: number, dz: number, y: number) => `${plot.dx + dx},${y},${plot.dz + dz}`;
  const farm = surveyTreeFarm(HOME, plot, world({
    [at(-2, -2, 64)]: { name: "birch_sapling" },
    [at(2, 2, 64)]: { name: "birch_log" },
    [at(2, -2, 64)]: { name: "short_grass" },
  }));
  assert.equal(farm.saplings, 1);
  assert.equal(farm.trees, 1);
  assert.equal(farm.empty.length, 3);
  assert.deepEqual(farm.empty.find((cell) => cell.x === plot.dx + 2 && cell.z === plot.dz - 2), { x: plot.dx + 2, y: 64, z: plot.dz - 2, cover: "short_grass" });
});

test("short of trees, an outer plot is set aside for a tree farm, then planted and kept off", async () => {
  const { nextDevelopment, TREE_FARM_PLOTS } = await import("./develop-land.js");
  const land = world(developed(0));
  // Home plots done, no trees around: the nearest outer plot becomes the farm.
  const first = nextDevelopment(HOME, land, new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [], wanted: true, canPlant: true } });
  assert.equal(first?.kind, "tree_farm");
  const farmPlot = first!.survey.offset;
  assert.deepEqual(farmPlot, developmentPlots()[3]);
  // Set aside and empty: it is planted next.
  const plant = nextDevelopment(HOME, land, new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [farmPlot], wanted: true, canPlant: true } });
  assert.equal(plant?.kind, "plant_trees");
  assert.ok(plant?.kind === "plant_trees" && plant.farm.empty.length === 5);
  // With no saplings and a hunt on cooldown, development goes on elsewhere
  // and never turns the farm into a field.
  const later = nextDevelopment(HOME, land, new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [farmPlot], wanted: false, canPlant: false } });
  assert.equal(later?.kind, "field");
  assert.notDeepEqual(later?.survey.offset, farmPlot);
  // Enough trees again: no more plots set aside.
  const plenty = nextDevelopment(HOME, land, new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [farmPlot], wanted: false, canPlant: false } });
  assert.notEqual(plenty?.kind, "tree_farm");
  assert.equal(TREE_FARM_PLOTS, 2);
});

test("field levelling uses crop-covered heights and cuts farmland and fills crops", async () => {
  const { levelPlan, modalGround } = await import("./develop-land.js");
  const land = developed(0);
  land["-9,63,0"] = { name: "wheat", age: 4 };
  land["-9,62,0"] = { name: "farmland" };
  land["-7,64,0"] = { name: "farmland" };
  land["-7,65,0"] = { name: "wheat", age: 7 };
  const survey = surveyPlot(HOME, { dx: -8, dz: 0 }, world(land));
  assert.equal(survey.minGround, 62);
  assert.equal(survey.maxGround, 64);
  assert.equal(modalGround(survey), 63);
  assert.equal(modalGround({ ...survey, groundYs: [64, 62] }), 62);
  const plan = levelPlan({ x: -10, z: -2 }, 63, 5, world(land));
  assert.deepEqual(plan.cut, [{ x: -7, y: 65, z: 0 }, { x: -7, y: 64, z: 0 }]);
  assert.deepEqual(plan.fill, [{ x: -9, y: 63, z: 0 }]);
});

test("steep field is skipped but remains available as a building site", async () => {
  const { nextDevelopment, FIELD_MAX_STEP } = await import("./develop-land.js");
  const land = developed(0);
  const p = developmentPlots()[3]!;
  for (let y = 64; y <= 63 + 4; y++) land[`${p.dx},${y},${p.dz}`] = { name: "dirt" };
  assert.equal(FIELD_MAX_STEP, 3);
  assert.notDeepEqual(nextDevelopment(HOME, world(land))?.survey.offset, p);
  // Exclude all other sites so the 4-block slope is the only choice.
  for (const other of developmentPlots().slice(4)) for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) land[`${other.dx + dx},63,${other.dz + dz}`] = { name: "water" };
  assert.equal(nextDevelopment(HOME, world(land), new Set(), { buildBusy: false, buildings: 0 })?.kind, "building");
});

test("uneven developed fields are repaired after tidy and before tree planting or expansion", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const land = developed(0);
  land["-9,64,0"] = { name: "farmland" };
  const state = { buildBusy: true, buildings: 0, treeFarm: { plots: [developmentPlots()[3]!], wanted: false, canPlant: true } };
  const next = nextDevelopment(HOME, world(land), new Set(), state);
  assert.equal(next?.kind, "level_field");
  assert.ok(next?.kind === "level_field" && next.padY === 63);
  assert.equal(nextDevelopment(HOME, world(developed(0)), new Set(), state)?.kind, "plant_trees");
  assert.equal(nextDevelopment(HOME, world(land), new Set(), { ...state, levelSkip: new Set(["-8,0"]) })?.kind, "plant_trees");
  assert.equal(nextDevelopment(HOME, world(land), new Set(["-10,95,0"]), state)?.kind, "plant_trees");
  assert.notEqual(nextDevelopment(HOME, world(land), new Set(), { ...state, treeFarm: { plots: [{ dx: -8, dz: 0 }], wanted: false, canPlant: false } })?.kind, "level_field");
  land["-12,67,0"] = { name: "birch_log" };
  assert.equal(nextDevelopment(HOME, world(land), new Set(), state)?.kind, "tidy");
});

test("gap tidy takes floating logs but leaves standing trunks, frames and protected columns", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const land = developed(0);
  land["-12,67,0"] = { name: "birch_log" };
  for (let y = 64; y <= 69; y++) land[`-12,${y},1`] = { name: "birch_log" };
  land["-11,67,-2"] = { name: "birch_log" };
  land["-11,67,-3"] = { name: "oak_planks" };
  land["-12,68,-4"] = { name: "birch_log" };
  land["-5,68,0"] = { name: "birch_log" };
  const state = { buildBusy: true, buildings: 0, treeFarm: { plots: [{ dx: -16, dz: 0 }], wanted: false, canPlant: false } };
  const next = nextDevelopment(HOME, world(land), new Set(["-12,90,-4"]), state);
  assert.equal(next?.kind, "tidy");
  assert.deepEqual(next?.survey.leftoverLogs, [{ x: -12, y: 67, z: 0, name: "birch_log" }, { x: -5, y: 68, z: 0, name: "birch_log" }]);
  const protectedFarm = nextDevelopment(HOME, world(land), new Set(["-12,90,-4"]), { ...state, treeFarm: { ...state.treeFarm, plots: [{ dx: -14, dz: 0 }] } });
  assert.deepEqual(protectedFarm?.survey.leftoverLogs, [{ x: -5, y: 68, z: 0, name: "birch_log" }]);
});

test("levelling never cuts through a crafted obstruction or cuts paths", async () => {
  const { levelPlan } = await import("./develop-land.js");
  const plan = levelPlan({ x: 0, z: 0 }, 63, 2, world({ "0,65,0": { name: "oak_planks" }, "0,64,0": { name: "dirt" }, "1,64,1": { name: "dirt_path" } }));
  assert.deepEqual(plan.cut, []);
  assert.deepEqual(plan.fill, []);
  assert.deepEqual(plan.blockers, ["protected oak_planks at 0,65,0", "protected dirt_path at 1,64,1"]);
});


test("existing fields with a lighting fixture still qualify for levelling", async () => {
  const { nextDevelopment, levelPlan } = await import("./develop-land.js");
  const land = developed(0);
  land["-8,64,0"] = { name: "torch" };
  land["-9,64,0"] = { name: "farmland" };
  const next = nextDevelopment(HOME, world(land));
  assert.equal(next?.kind, "level_field");
  assert.equal(next?.survey.groundColumns, 24);
  assert.ok(!levelPlan({ x: -10, z: -2 }, 63, 5, world(land)).cut.some(c => c.x === -8 && c.z === 0));
});

test("established fields qualify even with fewer natural columns than a new field needs", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const land = developed(0);
  for (let z = -2; z <= 2; z++) land[`-10,64,${z}`] = { name: "torch" };
  for (let z = -2; z <= 0; z++) land[`-9,64,${z}`] = { name: "torch" };
  land["-7,64,0"] = { name: "farmland" };
  const next = nextDevelopment(HOME, world(land));
  assert.equal(next?.kind, "level_field");
  assert.equal(next?.survey.groundColumns, 17);
});

test("path and partial-height farmland do not create a fictitious one-block field plane", async () => {
  const { levelPlan, modalGround } = await import("./develop-land.js");
  const land = developed(0);
  land["-7,64,0"] = { name: "dirt_path" };
  const survey = surveyPlot(HOME, { dx: -8, dz: 0 }, world(land));
  assert.equal(survey.minGround, 63);
  assert.equal(survey.maxGround, 63);
  assert.equal(survey.groundColumns, 24, "preserved paths are not field soil");
  assert.equal(modalGround(survey), 63, "farmland uses its block plane, independent of its 15/16 collision top");
  const plan = levelPlan({ x: -10, z: -2 }, 63, 5, world(land));
  assert.deepEqual(plan.cut, []);
  assert.deepEqual(plan.fill, []);
  assert.ok(plan.blockers.some(b => b.includes("dirt_path")));
});

test("recorded October18 failing plots have fill-only modal plans, not a fractional-height cut", async () => {
  const { readFileSync } = await import("node:fs");
  const { levelPlan, modalGround } = await import("./develop-land.js");
  const evidence = JSON.parse(readFileSync(new URL("../../docs/investigations/cobblebob-fields-2026-10-18.json", import.meta.url), "utf8")) as { plots: { center: { x: number; z: number }; columns: { x: number; z: number; blocks: { y: number; Name: string }[] }[] }[] };
  const expected = [[95, 94, 5], [93, 92, 4], [94, 93, 2]];
  evidence.plots.forEach((plot, index) => {
    const cells = new Map<string, string>();
    for (const column of plot.columns) for (const b of column.blocks) cells.set(`${column.x},${b.y},${column.z}`, b.Name.replace(/^minecraft:/, ""));
    const lookup: FarmLookup = (x, y, z) => ({ name: cells.get(`${x},${y},${z}`) ?? "air" });
    const home = { x: 65, y: 103, z: 51 };
    const offset = { dx: plot.center.x - home.x, dz: plot.center.z - home.z };
    const survey = surveyPlot(home, offset, lookup);
    const [padY, minY, fills] = expected[index]!;
    assert.equal(modalGround(survey), padY);
    assert.equal(survey.minGround, minY);
    const plan = levelPlan({ x: plot.center.x - 2, z: plot.center.z - 2 }, padY!, 5, lookup);
    assert.equal(plan.cut.length, 0);
    assert.equal(plan.fill.length, fills, "without dirt every intended mutation is unavailable");
    assert.equal(plan.blockers.length, index === 0 ? 2 : 0, "the two cobblestone columns are preserved");
  });
});

test("a field uneven only in a column it may not cut is not levelling work", async () => {
  // 2026-11-23 (Maia): 0,24, 48,24 and 24,-24 were picked as level_field
  // again and again; each run cut 0, filled 0 and failed on "protected
  // cobblestone"/"protected coal_ore" under the one proud column.
  const { nextDevelopment, fieldLevelPlan, hasLevelWork } = await import("./develop-land.js");
  const land = developed(0);
  land["-10,64,-2"] = { name: "cobblestone" };
  land["-10,65,-2"] = { name: "grass_block" };
  const survey = surveyPlot(HOME, { dx: -8, dz: 0 }, world(land));
  assert.equal(survey.maxGround - survey.minGround, 2, "the proud column still reads as uneven ground");
  const plan = fieldLevelPlan(HOME, { dx: -8, dz: 0 }, 63, world(land));
  assert.deepEqual(plan.blockers, ["protected cobblestone at -10,64,-2"]);
  assert.equal(hasLevelWork(plan), false);
  assert.notEqual(nextDevelopment(HOME, world(land))?.kind, "level_field");
  // A column it can cut makes the same field levelling work again.
  land["-9,64,0"] = { name: "dirt" };
  assert.equal(hasLevelWork(fieldLevelPlan(HOME, { dx: -8, dz: 0 }, 63, world(land))), true);
  const next = nextDevelopment(HOME, world(land));
  assert.equal(next?.kind, "level_field");
  assert.deepEqual(next?.survey.offset, { dx: -8, dz: 0 });
});

test("a field that cannot be levelled names the blocker's reason, not scheduler.not_ready", async () => {
  const { levelFailureReason } = await import("./develop-land.js");
  assert.deepEqual(levelFailureReason("protected coal_ore at 72,71,-15"), { reason: "target.protected" });
  assert.deepEqual(levelFailureReason("missing fill material: dirt required at 1,63,0"), { reason: "resource.insufficient" });
  assert.deepEqual(levelFailureReason("fill refused at 1,63,0: Error: x"), { reason: "world.placement_failed" });
  assert.deepEqual(levelFailureReason("planned ground cuts not verified"), {});
  assert.deepEqual(levelFailureReason(undefined), {});
});

test("a plot with a protected block in its footprint is no building site", async () => {
  // 2026-11-24 (Maia): windmill sites 16,8 ("protected torch") and -24,-8
  // ("protected cobblestone") were picked again and again; each run cut 0,
  // filled 0 and failed "building pad not verified level" (13 and 28 times).
  const { nextDevelopment, siteLevelPlan } = await import("./develop-land.js");
  const outer = developmentPlots().slice(3);
  for (const fixture of ["cobblestone", "torch"]) {
    const land = developed(0);
    const x = outer[0]!.dx + 2; const z = outer[0]!.dz - 3;
    land[`${x},64,${z}`] = { name: fixture };
    assert.deepEqual(siteLevelPlan(HOME, outer[0]!, 63, world(land)).blockers, [`protected ${fixture} at ${x},64,${z}`]);
    const next = nextDevelopment(HOME, world(land), new Set(), { buildBusy: false, buildings: 0 });
    assert.ok(next?.kind === "building", fixture);
    assert.deepEqual(next.survey.offset, outer[1], `${fixture}: the next flat plot is the site`);
  }
  // The footprint is what counts: the same block just outside it is no bar.
  const beside = developed(0);
  beside[`${outer[0]!.dx + 4},64,${outer[0]!.dz}`] = { name: "cobblestone" };
  const next = nextDevelopment(HOME, world(beside), new Set(), { buildBusy: false, buildings: 0 });
  assert.ok(next?.kind === "building");
  assert.deepEqual(next.survey.offset, outer[0]);
});

test("a tree farm plot that lost its ground is replaced by a fresh one", async () => {
  // 2026-12-11: both farm plots dug out to air and cobble; the bot carried
  // saplings for hours and planted nothing, short of wood.
  const { nextDevelopment, farmPlotAlive, TREE_FARM_CELLS } = await import("./develop-land.js");
  const land = developed(0);
  const dead = developmentPlots()[3]!;
  for (const [dx, dz] of TREE_FARM_CELLS) for (let y = 50; y <= 70; y++) land[`${HOME.x + dead.dx + dx},${y},${HOME.z + dead.dz + dz}`] = { name: "air" };
  assert.equal(farmPlotAlive(HOME, dead, world(land)), false);
  // A crop field (farmland under every cell) is alive: not a dead farm.
  const field = developmentPlots()[4]!;
  const crops: Record<string, FarmBlock> = {};
  for (const [dx, dz] of TREE_FARM_CELLS) { crops[`${HOME.x + field.dx + dx},63,${HOME.z + field.dz + dz}`] = { name: "farmland" }; crops[`${HOME.x + field.dx + dx},64,${HOME.z + field.dz + dz}`] = { name: "wheat" }; }
  assert.equal(farmPlotAlive(HOME, field, world(crops)), true, "farmland is ground");
  const next = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [dead, developmentPlots()[4]!], wanted: true, canPlant: true } });
  assert.ok(next !== null);
  // The live plot is planted first; the dead one is never chosen for planting.
  assert.ok(!(next.kind === "plant_trees" && next.survey.offset.dx === dead.dx && next.survey.offset.dz === dead.dz), `${next.kind}`);
  const onlyDead = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, treeFarm: { plots: [dead], wanted: true, canPlant: true } });
  assert.equal(onlyDead?.kind, "tree_farm", "a fresh plot is set aside");
});

test("without wheat seeds, flat cleared fields are skipped while plots needing clearing or levelling stay eligible", async () => {
  const { nextDevelopment } = await import("./develop-land.js");
  const plots = developmentPlots();
  const flatCleared = plots[0]!;
  const needsClearing = plots[1]!;
  const uneven = plots[2]!;
  const land: Record<string, FarmBlock> = {};
  // Everything is flat cleared grass by default; add cover on plot 1 and a bump on plot 2.
  land[`${HOME.x + needsClearing.dx},64,${HOME.z + needsClearing.dz}`] = { name: "short_grass" };
  land[`${HOME.x + uneven.dx},64,${HOME.z + uneven.dz}`] = { name: "dirt" };

  const diagnostics: { plots: Record<string, { reasons: string[] }>; rejected: Array<{ plot: string; kind: "tidy" | "level_field" | "tree_farm" | "plant_trees" | "field" | "building" }> } = { plots: {}, rejected: [] };
  const next = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, canSowSeeds: false, diagnostics });
  assert.equal(next?.kind, "field");
  assert.deepEqual(next?.survey.offset, needsClearing);
  assert.ok(diagnostics.plots[`${flatCleared.dx},${flatCleared.dz}`]?.reasons.includes("no_seeds"));

  // Remove cover from plot 1; now plot 2 (uneven) is still eligible.
  delete land[`${HOME.x + needsClearing.dx},64,${HOME.z + needsClearing.dz}`];
  const nextUneven = nextDevelopment(HOME, world(land), new Set(), { buildBusy: true, buildings: 0, canSowSeeds: false });
  assert.equal(nextUneven?.kind, "field");
  assert.deepEqual(nextUneven?.survey.offset, uneven);
});

test("DevelopLandRunner persists a seeds cooldown after a zero-progress field run with 0 seeds", async () => {
  const { DevelopLandRunner } = await import("./develop-land.js");
  const { default: pino } = await import("pino");
  const { Vec3 } = await import("vec3");
  const records = new Map<string, { action: string; failedAt: number; retryAt: number; reason: string }>();
  const failures = {
    loadAll: () => [...records.values()],
    upsert: (row: { action: string; failedAt: number; retryAt: number; reason: string }) => { records.set(row.action, row); },
    remove: (action: string) => { records.delete(action); },
  };
  let now = 1_000;
  let items: Array<{ name: string; count: number }> = [];
  const land = developed(0);
  const bot = {
    entity: { position: new Vec3(HOME.x, HOME.y, HOME.z), onGround: true },
    health: 20,
    food: 20,
    inventory: { items: () => items, emptySlotCount: () => 36 },
    findBlocks: () => [],
    blockAt: (at: { x: number; y: number; z: number }) => world(land)(Math.floor(at.x), Math.floor(at.y), Math.floor(at.z)),
  } as unknown as import("mineflayer").Bot;
  const runner = new DevelopLandRunner({
    bot,
    state: { home: HOME, worldId: "test-world" } as never,
    logger: pino({ level: "silent" }),
    failures: failures as never,
    now: () => now,
    actions: {
      home: async () => ({ status: "already_there" as const }),
    },
  });
  assert.equal(runner.nextWork()?.kind, "field");
  const result = await runner.run({ signals: { signal: new AbortController().signal, cancelled: false, checkpoint: () => true } });
  assert.equal(result.ok, false);
  assert.ok(records.has("development:test-world:seeds"), "seeds cooldown should be persisted");
  // Other flat cleared fields are skipped while cooldown is active.
  assert.equal(runner.nextWork(), null);
  // Acquiring seeds immediately lifts the cooldown.
  items = [{ name: "wheat_seeds", count: 4 }];
  assert.equal(runner.nextWork()?.kind, "field");
  assert.equal(records.has("development:test-world:seeds"), false);
  // Also verify persisted cooldown expires cleanly after 20 minutes.
  items = [];
  records.set("development:test-world:seeds", { action: "development:test-world:seeds", failedAt: now, retryAt: now + 20 * 60_000, reason: "no wheat seeds" });
  const reloaded = new DevelopLandRunner({
    bot,
    state: { home: HOME, worldId: "test-world" } as never,
    logger: pino({ level: "silent" }),
    failures: failures as never,
    now: () => now,
  });
  assert.equal(reloaded.nextWork(), null);
  now += 20 * 60_000;
  assert.equal(reloaded.nextWork()?.kind, "field");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import pino from "pino";
import type { Bot } from "mineflayer";
import type { AgentState } from "../agent/state.js";
import { developmentPlots, type FarmLookup } from "./farm.js";
import { DevelopLandRunner, developmentExclusions, nextDevelopment, type DevelopmentDiagnostics, type DevelopmentState } from "./develop-land.js";

const home = { x: 0, y: 64, z: 0 };
const grass: FarmLookup = (_x, y) => ({ name: y < 63 ? "stone" : y === 63 ? "grass_block" : "air" });
function evidence(): DevelopmentDiagnostics { return { plots: {}, rejected: [] }; }

test("diagnostics preserve the choice, lookup sequence and accepts calls", () => {
  const runs = [false, true].map(observe => {
    const reads: string[] = [], accepted: unknown[] = [];
    const diagnostics = evidence();
    const state: DevelopmentState = { buildBusy: false, buildings: 0, diagnostics: observe ? diagnostics : undefined,
      accepts: work => { accepted.push(work); return work.plot !== "-8,0"; } };
    const next = nextDevelopment(home, (x, y, z) => { reads.push(`${x},${y},${z}`); return grass(x, y, z); }, new Set(), state);
    return { next, reads, accepted, diagnostics };
  });
  assert.deepEqual(runs[0]!.next, runs[1]!.next);
  assert.deepEqual(runs[0]!.reads, runs[1]!.reads, "observation must not add block reads");
  assert.deepEqual(runs[0]!.accepted, runs[1]!.accepted, "eligibility is evaluated the same number of times");
  assert.deepEqual(runs[1]!.diagnostics.rejected, [{ kind: "field", plot: "-8,0" }]);
});

test("no-work pass reports every plot, deferred, reserved, tree farm and ground exclusions", () => {
  const diagnostics = evidence();
  const next = nextDevelopment(home, () => ({ name: "water" }), new Set(["0,0,-8"]), {
    diagnostics, buildBusy: false, buildings: 0, deferredPlots: new Set(["-8,0"]),
    treeFarm: { plots: [{ dx: 8, dz: 0 }], wanted: false, canPlant: false },
  });
  assert.equal(next, null);
  assert.equal(Object.keys(diagnostics.plots).length, developmentPlots().length);
  const grouped = developmentExclusions(diagnostics);
  assert.deepEqual(grouped.deferred, { count: 1, plots: ["-8,0"] });
  assert.deepEqual(grouped.tree_farm, { count: 1, plots: ["8,0"] });
  assert.deepEqual(grouped.reserved, { count: 1, plots: ["0,-8"] });
  assert.equal(grouped.field_ground!.count, 160);
});

test("protected site evidence and accepts vetoes name the actual plots", () => {
  const diagnostics = evidence();
  nextDevelopment(home, (x, y, z) => x === -16 && y === 64 && z === 0 ? { name: "torch" } : grass(x, y, z), new Set(), {
    diagnostics, buildBusy: false, buildings: 0, accepts: () => false,
  });
  assert.ok(diagnostics.plots["-16,0"]!.blockers?.includes("protected torch at -16,64,0"));
  assert.ok(developmentExclusions(diagnostics).site_protected!.plots.includes("-16,0"));
  assert.equal(developmentExclusions(diagnostics).accepts_rejected!.plots.length, 163);
});

test("memoized false retains its evidence; reading diagnostics adds no surveys", () => {
  let reads = 0, now = 1_000;
  const runner = new DevelopLandRunner({ bot: { entity: { position: home }, blockAt: () => { reads++; return { name: "water" }; } } as unknown as Bot,
    state: { home } as AgentState, logger: pino({ level: "silent" }), now: () => now });
  assert.equal(runner.hasWork(), false);
  const firstReads = reads, first = runner.workDiagnostics();
  assert.equal(Object.keys(first.plots).length, 163);
  assert.equal(runner.hasWork(), false);
  assert.strictEqual(runner.workDiagnostics(), first);
  assert.equal(reads, firstReads);
  now += 60_000;
  runner.hasWork();
  assert.ok(reads > firstReads);
});


test("unloaded land is named separately from a surveyed lack of soil", () => {
  const diagnostics = evidence();
  assert.equal(nextDevelopment(home, () => null, new Set(), { diagnostics, buildBusy: false, buildings: 0 }), null);
  assert.equal(developmentExclusions(diagnostics).unloaded!.count, 163);
});

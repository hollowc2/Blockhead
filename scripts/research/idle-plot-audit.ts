/** Offline replay only. Input directory holds scp'ed MCA files plus DB query JSON, never a live DB.
 * npx tsx scripts/research/idle-plot-audit.ts /tmp/blockhead-idle-plot-audit
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import prismarineBlock from "prismarine-block";
import path from "node:path";
import zlib from "node:zlib";
import nbt from "prismarine-nbt";
import mcData from "minecraft-data";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { isReachableFromGround } from "../../src/minecraft/world.js";
import { nextDevelopment, surveyPlot, fieldLevelPlan, modalGround, hasLevelWork, type DevelopmentDiagnostics, type DevelopmentState } from "../../src/skills/develop-land.js";
import { developmentPlots, type FarmLookup } from "../../src/skills/farm.js";

const dir = process.argv[2];
if (!dir) throw new Error("Supply a directory of copied regions, db.json and state.json");
const home = { x: 22, y: 63, z: -40 };
const db = JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8"));
const saved = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const now = Date.parse("2026-11-25T18:54:00Z");
const Block = prismarineBlock("1.21.4");
const blocks = new Map<string, string>();
const blockStates = new Map<string, number>();
const chunks = new Set<string>();
const chunkTimes: Record<string, number> = {};
const containers: unknown[] = [];
// Modern Anvil block-state longs are padded: entries never straddle a long.
for (const file of fs.readdirSync(dir).filter(f => /^r\.-?\d+\.-?\d+\.mca$/.test(f))) {
  const region = fs.readFileSync(path.join(dir, file));
  const [, rx, rz] = /^r\.(-?\d+)\.(-?\d+)\.mca$/.exec(file)!;
  for (let slot = 0; slot < 1024; slot++) {
    const cx = Number(rx) * 32 + slot % 32, cz = Number(rz) * 32 + Math.floor(slot / 32);
    if (cx < -3 || cx > 5 || cz < -6 || cz > 1) continue;
    const start = region.readUIntBE(slot * 4, 3) * 4096;
    if (!start) continue;
    const length = region.readUInt32BE(start), compression = region[start + 4];
    const payload = region.subarray(start + 5, start + 4 + length);
    const raw = compression === 2 ? zlib.inflateSync(payload) : compression === 1 ? zlib.gunzipSync(payload) : compression === 3 ? payload : null;
    if (!raw) throw new Error(`Unsupported compression ${compression}`);
    const data = nbt.simplify((await nbt.parse(raw)).parsed) as any;
    if (data.xPos !== cx || data.zPos !== cz) throw new Error("Chunk address mismatch");
    for (const entity of data.block_entities ?? []) if (entity.x === 24 && entity.y === 59 && entity.z === -42) {
      containers.push({ x: entity.x, y: entity.y, z: entity.z, id: entity.id, items: entity.Items });
    }
    chunks.add(`${cx},${cz}`); chunkTimes[`${cx},${cz}`] = region.readUInt32BE(4096 + slot * 4);
    for (const section of data.sections) {
      if (section.Y < 2 || section.Y > 5) continue;
      const states = section.block_states;
      if (!states?.palette) continue;
      const palette = states.palette.map((p: any) => p.Name.replace(/^minecraft:/, ""));
      const stateIds = states.palette.map((p: any) => Block.fromProperties(p.Name.replace(/^minecraft:/, ""), p.Properties ?? {}, 0).stateId);
      const bits = Math.max(4, Math.ceil(Math.log2(palette.length))), perLong = Math.floor(64 / bits), mask = (1n << BigInt(bits)) - 1n;
      const longs = states.data?.map(([hi, lo]: [number, number]) => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0));
      for (let i = 0; i < 4096; i++) {
        const index = palette.length === 1 ? 0 : Number((longs[Math.floor(i / perLong)] >> BigInt((i % perLong) * bits)) & mask);
        if (!palette[index]) throw new Error("Palette index out of bounds");
        if (palette[index] !== "air") {
          const key = `${cx * 16 + i % 16},${section.Y * 16 + Math.floor(i / 256)},${cz * 16 + Math.floor(i / 16) % 16}`;
          blocks.set(key, palette[index]); blockStates.set(key, stateIds[index]);
        }
      }
    }
  }
}
const lookup: FarmLookup = (x, y, z) => chunks.has(`${Math.floor(x / 16)},${Math.floor(z / 16)}`) ? { name: blocks.get(`${x},${y},${z}`) ?? "air" } : null;
const registry = mcData("1.21.4");
const bot = { blockAt(at: Vec3) {
  const block = lookup(Math.floor(at.x), Math.floor(at.y), Math.floor(at.z));
  if (block === null) return null;
  const definition = registry.blocksByName[block.name];
  if (!definition) throw new Error(`Unknown block ${block.name}`);
  const full = Block.fromStateId(blockStates.get(`${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)}`) ?? registry.blocksByName.air!.minStateId, 0);
  full.position = at.floored();
  return full;
} } as unknown as Bot;
const projects = saved.build_projects.filter((p: any) => p.structure_type?.startsWith("village:") && (p.status !== "cancelled" || JSON.parse(p.verification_state_json).verifiedOperations > 0));
// Match originsByStructurePrefix, including cancelled projects with verified work.
const reserved = new Set<string>();
for (const p of projects) {
  const origin = JSON.parse(p.origin_json);
  for (let dx = 0; dx < 7; dx++) for (let dz = 0; dz < 7; dz++) reserved.add(`${origin.x + dx},${origin.y},${origin.z + dz}`);
  if (!["completed", "cancelled"].includes(p.status)) throw new Error("Unfinished build needs blueprint operation reservations too");
}
const farms = db.locations.filter((l: any) => l.name.startsWith("tree_farm_")).map((l: any) => ({ dx: l.x - home.x, dz: l.z - home.z }));
const deferrals = db.background_failures.filter((r: any) => /^development:1:-?\d+,-?\d+$/.test(r.action)).map((r: any) => ({ plot: r.action.replace("development:1:", ""), retryAt: r.retry_at, ...JSON.parse(r.reason) }));
for (const record of deferrals) {
  const [dx, dz] = record.plot.split(",").map(Number);
  const hash = createHash("sha256");
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = -12; y <= 12; y++) {
    const block = lookup(home.x + dx + x, home.y + y, home.z + dz + z);
    if (block === null) throw new Error("Missing deferral fingerprint block");
    hash.update(block.name); hash.update(";");
  }
  record.currentFingerprint = hash.digest("hex");
  record.matches = record.currentFingerprint === record.fingerprint;
}
const diagnostics: DevelopmentDiagnostics = { plots: {}, rejected: [] };
const state: DevelopmentState = { canTidyLog: log => isReachableFromGround(bot, new Vec3(log.x, log.y, log.z)), buildBusy: false, buildings: projects.length, treeFarm: { plots: farms, wanted: true, canPlant: true }, deferredPlots: new Set(deferrals.filter((r: any) => r.retryAt > now && r.matches).map((r: any) => r.plot)), diagnostics };
const next = nextDevelopment(home, lookup, reserved, state);
const withoutDeferralsDiagnostics: DevelopmentDiagnostics = { plots: {}, rejected: [] };
const withoutDeferrals = nextDevelopment(home, lookup, reserved, { ...state, diagnostics: withoutDeferralsDiagnostics, deferredPlots: new Set() });
const rows = developmentPlots().map(offset => {
  const plot = `${offset.dx},${offset.dz}`;
  const field = surveyPlot(home, offset, lookup);
  const maintenance = field.farmland > 0 && field.maxGround > field.minGround && field.maxGround - field.minGround <= 3 ? fieldLevelPlan(home, offset, modalGround(field), lookup) : null;
  return { plot, ...diagnostics.plots[plot], field: { ground: field.groundColumns, farmland: field.farmland, step: field.groundColumns ? field.maxGround - field.minGround : null, leftoverLogs: surveyPlot(home, offset, lookup, 4).leftoverLogs.length, levelWork: maintenance ? hasLevelWork(maintenance) : false, blockers: maintenance?.blockers }, deferral: deferrals.find((r: any) => r.plot === plot) ?? null };
});
const primary: Record<string, number> = {};
for (const row of rows) primary[row.reasons![0] ?? "candidate"] = (primary[row.reasons![0] ?? "candidate"] ?? 0) + 1;
const level = nbt.simplify((await nbt.parse(fs.readFileSync(path.join(dir, "level.dat")))).parsed) as any;
const hashes = Object.fromEntries(fs.readdirSync(dir).filter(f => /\.mca$/.test(f)).map(f => [f, createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex")]));
const result = { hashes, containers, level: { time: level.Data.Time, dayTime: level.Data.DayTime, gameRules: level.Data.GameRules }, observedAt: new Date(now).toISOString(), home, chunks: chunks.size, chunkTimes, projects: projects.map((p: any) => ({ id: p.id, status: p.status, structureType: p.structure_type, origin: JSON.parse(p.origin_json) })), next, withoutDeferrals, withoutDeferralsDiagnostics, primary, diagnostics, rows };
fs.writeFileSync(path.join(dir, "audit.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ chunks: chunks.size, plots: rows.length, primary, next, withoutDeferrals, buildBusy: diagnostics.buildBusy, buildingDue: diagnostics.buildingDue }));

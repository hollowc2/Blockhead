import type { PredicateResult } from "../harness/domain.js";
import { parseItemCount, parsePosition, parseScore, parseTest } from "./rcon.js";
import type { Predicate, RelVec } from "./spec.js";

/**
 * Server-truth predicates. Everything is asked of the server over RCON
 * (positions, inventory, blocks, the death scoreboard); the agent's own
 * record supplies optional `task_completed` and `final_reason_in` checks;
 * neither can replace all server-truth success predicates.
 */

export interface PredicateContext {
  command(text: string): Promise<string>;
  player: string;
  origin: RelVec;
  deathsObjective: string;
  /** The agent's final reason code for the goal task (for `final_reason_in`). */
  finalReason: string | null;
  /** Persisted goal task status; omitted by legacy callers. */
  finalTaskStatus?: string | null;
  /** Where `blocks_unchanged` regions were copied at setup, by region key. */
  snapshots: Map<string, RelVec>;
}

/** Most cells a `blocks_count` probe may touch (one RCON round trip each). */
export const MAX_COUNT_CELLS = 8192;
const NOT_SOLID = ["air", "cave_air", "void_air", "water", "lava"];

export function regionKey(from: RelVec, to: RelVec): string {
  return `${from.x},${from.y},${from.z}:${to.x},${to.y},${to.z}`;
}

export async function evaluate(predicate: Predicate, ctx: PredicateContext): Promise<PredicateResult> {
  const abs = (v: RelVec): RelVec => ({ x: ctx.origin.x + v.x, y: ctx.origin.y + v.y, z: ctx.origin.z + v.z });
  const at = (v: RelVec): string => { const a = abs(v); return `${a.x} ${a.y} ${a.z}`; };

  if ("task_completed" in predicate) return { name: "task_completed", ok: ctx.finalTaskStatus === "completed", observed: ctx.finalTaskStatus ?? "none" };

  if ("any_of" in predicate) {
    const parts = [];
    for (const inner of predicate.any_of) {
      const result = await evaluate(inner, ctx);
      parts.push(result);
      if (result.ok) break;
    }
    return { name: `any_of(${parts.map((part) => part.name).join(" | ")})`, ok: parts.some((part) => part.ok), observed: parts.map((part) => `${part.name}: ${part.observed ?? (part.ok ? "ok" : "no")}`).join("; ") };
  }
  if ("player_within" in predicate) {
    const p = predicate.player_within;
    const name = `player_within(${p.x},${p.y},${p.z} r${p.radius}${p.horizontal ? " xz" : ""})`;
    const pos = parsePosition(await ctx.command(`data get entity ${ctx.player} Pos`));
    if (pos === null) return { name, ok: false, observed: "player not online" };
    const target = abs(p);
    const dx = pos.x - (target.x + 0.5), dy = pos.y - target.y, dz = pos.z - (target.z + 0.5);
    const distance = Math.sqrt(dx * dx + dz * dz + (p.horizontal ? 0 : dy * dy));
    const rel = `${(pos.x - ctx.origin.x).toFixed(1)},${(pos.y - ctx.origin.y).toFixed(1)},${(pos.z - ctx.origin.z).toFixed(1)}`;
    return { name, ok: distance <= p.radius, observed: `at ${rel}, ${distance.toFixed(1)} away` };
  }
  if ("inventory_has" in predicate) {
    const { item, min } = predicate.inventory_has;
    const count = parseItemCount(await ctx.command(`clear ${ctx.player} minecraft:${item} 0`));
    return { name: `inventory_has(${item} >= ${min})`, ok: count !== null && count >= min, observed: count === null ? "player not online" : `${count}` };
  }
  if ("inventory_lacks" in predicate) {
    const { item } = predicate.inventory_lacks;
    const count = parseItemCount(await ctx.command(`clear ${ctx.player} minecraft:${item} 0`));
    return { name: `inventory_lacks(${item})`, ok: count === 0, observed: count === null ? "player not online" : `${count}` };
  }
  if ("block_is" in predicate) {
    const b = predicate.block_is;
    const result = parseTest(await ctx.command(`execute if block ${at(b)} minecraft:${b.block}`));
    return { name: `block_is(${b.x},${b.y},${b.z} ${b.block})`, ok: result === true };
  }
  if ("blocks_count" in predicate) {
    const c = predicate.blocks_count;
    const name = `blocks_count(${c.block}${c.min === undefined ? "" : ` >= ${c.min}`}${c.max === undefined ? "" : ` <= ${c.max}`})`;
    const count = await countBlocks(ctx, abs(c.from), abs(c.to), c.block);
    if (count === null) return { name, ok: false, observed: `region larger than ${MAX_COUNT_CELLS} cells` };
    return { name, ok: (c.min === undefined || count >= c.min) && (c.max === undefined || count <= c.max), observed: `${count}` };
  }
  if ("deaths_at_most" in predicate) {
    const deaths = parseScore(await ctx.command(`scoreboard players get ${ctx.player} ${ctx.deathsObjective}`)) ?? 0;
    return { name: `deaths_at_most(${predicate.deaths_at_most})`, ok: deaths <= predicate.deaths_at_most, observed: `${deaths}` };
  }
  if ("blocks_unchanged" in predicate) {
    const { from, to } = predicate.blocks_unchanged;
    const name = `blocks_unchanged(${regionKey(from, to)})`;
    const copy = ctx.snapshots.get(regionKey(from, to));
    if (copy === undefined) return { name, ok: false, observed: "no snapshot taken" };
    const a = abs(from), b = abs(to);
    const result = parseTest(await ctx.command(`execute if blocks ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${copy.x} ${copy.y} ${copy.z} all`));
    return { name, ok: result === true };
  }
  if ("sheltered" in predicate) {
    const name = "sheltered";
    const pos = parsePosition(await ctx.command(`data get entity ${ctx.player} Pos`));
    if (pos === null) return { name, ok: false, observed: "player not online" };
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    const cells: Array<[number, number, number]> = [[x + 1, y, z], [x - 1, y, z], [x, y, z + 1], [x, y, z - 1], [x + 1, y + 1, z], [x - 1, y + 1, z], [x, y + 1, z + 1], [x, y + 1, z - 1], [x, y + 2, z]];
    const open: string[] = [];
    for (const [cx, cy, cz] of cells) {
      for (const block of NOT_SOLID) {
        if (parseTest(await ctx.command(`execute if block ${cx} ${cy} ${cz} minecraft:${block}`)) === true) { open.push(`${cx - ctx.origin.x},${cy - ctx.origin.y},${cz - ctx.origin.z}=${block}`); break; }
      }
    }
    return { name, ok: open.length === 0, observed: open.length === 0 ? "enclosed" : `open: ${open.join(" ")}` };
  }
  if ("final_reason_in" in predicate) {
    const prefixes = predicate.final_reason_in;
    return { name: `final_reason_in(${prefixes.join(",")})`, ok: ctx.finalReason !== null && prefixes.some((prefix) => ctx.finalReason!.startsWith(prefix)), observed: ctx.finalReason ?? "none" };
  }
  const never: never = predicate;
  throw new Error(`unknown predicate ${JSON.stringify(never)}`);
}

async function countBlocks(ctx: PredicateContext, a: RelVec, b: RelVec, block: string): Promise<number | null> {
  const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
  const [y0, y1] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
  const [z0, z1] = [Math.min(a.z, b.z), Math.max(a.z, b.z)];
  if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > MAX_COUNT_CELLS) return null;
  let count = 0;
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
    if (parseTest(await ctx.command(`execute if block ${x} ${y} ${z} minecraft:${block}`)) === true) count++;
  }
  return count;
}

/** Every `blocks_unchanged` region in a predicate list (snapshots are taken for these at setup). */
export function unchangedRegions(predicates: readonly Predicate[]): Array<{ from: RelVec; to: RelVec }> {
  const regions: Array<{ from: RelVec; to: RelVec }> = [];
  const walk = (predicate: Predicate): void => {
    if ("any_of" in predicate) predicate.any_of.forEach(walk);
    else if ("blocks_unchanged" in predicate) regions.push(predicate.blocks_unchanged);
  };
  predicates.forEach(walk);
  return regions;
}

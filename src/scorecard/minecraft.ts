import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type Database from "better-sqlite3";
import { hasTable, type ScoreWindow } from "./core.js";

/**
 * Minecraft section of the scorecard: deaths. `death_events` has where and
 * when, and what happened to the dropped items, but not the cause; the
 * server log has the exact death message ("CobbleBob was shot by
 * Skeleton"), so causes are read from it when a log directory is given.
 */

export interface DeathSection {
  total: number;
  perDay: Record<string, number>;
  recovered: number;
  /** recovery_failed_reason / recovery_skipped_reason counts ("items_despawned", "nothing_carried", ...). */
  recoveryOutcomes: Record<string, number>;
  /** Normalized death messages from the server log; null when no log directory was read. */
  causes: Record<string, number> | null;
  causeSource: string;
}

export function deathSection(sql: Database.Database, window: ScoreWindow, logs?: { dir: string; player: string }): DeathSection {
  const rows = hasTable(sql, "death_events")
    ? sql.prepare(`SELECT created_at, recovered, recovery_failed_reason, recovery_skipped_reason FROM death_events
        WHERE created_at >= ? AND created_at < ? ORDER BY created_at`).all(window.since, window.until) as Array<{
        created_at: string; recovered: number; recovery_failed_reason: string | null; recovery_skipped_reason: string | null;
      }>
    : [];
  const perDay: Record<string, number> = {};
  const recoveryOutcomes: Record<string, number> = {};
  let recovered = 0;
  for (const row of rows) {
    const day = row.created_at.slice(0, 10);
    perDay[day] = (perDay[day] ?? 0) + 1;
    if (row.recovered === 1) recovered++;
    const outcome = row.recovered === 1 ? "recovered" : row.recovery_failed_reason ?? row.recovery_skipped_reason ?? "not recovered";
    recoveryOutcomes[outcome] = (recoveryOutcomes[outcome] ?? 0) + 1;
  }
  let causes: Record<string, number> | null = null;
  let causeSource = "not recorded in death_events; pass --server-logs to read the server log";
  if (logs !== undefined) {
    try {
      causes = {};
      for (const death of readServerDeaths(logs.dir, logs.player)) {
        if (death.at < window.since || death.at >= window.until) continue;
        causes[death.cause] = (causes[death.cause] ?? 0) + 1;
      }
      causeSource = `server log ${logs.dir}`;
    } catch (error) {
      causes = null;
      causeSource = `server log unreadable: ${String(error).slice(0, 200)}`;
    }
  }
  return { total: rows.length, perDay, recovered, recoveryOutcomes, causes, causeSource };
}

/**
 * Vanilla death messages begin with one of these after the player name
 * (`[05:49:29] [Server thread/INFO]: CobbleBob was blown up by Creeper`).
 * Warnings like "moved wrongly!" and join/leave lines don't match.
 */
const DEATH_VERBS = /^(was |drowned|died|fell |hit the ground|burned|went up in flames|went off with a bang|walked into|tried to swim|suffocated|starved|blew up|froze|experienced kinetic|withered|discovered the floor|didn't want to live|left the confines|was killed)/;

export interface ServerDeath { at: string; cause: string }

/**
 * Death lines for `player` from a vanilla server log directory: rolled
 * `YYYY-MM-DD-N.log.gz` files are dated by name, `latest.log` by its
 * modification day. Log times are the server's local time, read here in
 * this process's local zone (the scorecard runs on the server host).
 */
export function readServerDeaths(dir: string, player: string): ServerDeath[] {
  const deaths: ServerDeath[] = [];
  for (const name of readdirSync(dir).sort()) {
    const dated = /^(\d{4}-\d{2}-\d{2})-\d+\.log(\.gz)?$/.exec(name);
    let day: string;
    if (dated !== null) day = dated[1]!;
    else if (name === "latest.log") day = localDay(statSync(join(dir, name)).mtimeMs);
    else continue;
    const raw = readFileSync(join(dir, name));
    const text = name.endsWith(".gz") ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
    deaths.push(...parseDeathLines(text, day, player));
  }
  return deaths.sort((a, b) => a.at.localeCompare(b.at));
}

export function parseDeathLines(text: string, day: string, player: string): ServerDeath[] {
  const out: ServerDeath[] = [];
  const prefix = `]: ${player} `;
  for (const line of text.split("\n")) {
    const time = /^\[(\d{2}:\d{2}:\d{2})\] \[Server thread\/INFO\]/.exec(line);
    if (time === null) continue;
    const at = line.indexOf(prefix);
    if (at < 0) continue;
    const message = line.slice(at + prefix.length).trim();
    if (!DEATH_VERBS.test(message)) continue;
    out.push({ at: new Date(`${day}T${time[1]}`).toISOString(), cause: normalizeCause(message) });
  }
  return out;
}

/** "was slain by Zombie using [Iron Sword]" → "was slain by Zombie". */
function normalizeCause(message: string): string {
  return message.replace(/ (using|whilst|while) .*$/, "");
}

function localDay(msSinceEpoch: number): string {
  const d = new Date(msSinceEpoch);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** One headline bullet for the rendered scorecard. */
export function deathSummary(deaths: DeathSection): string {
  const causes = deaths.causes === null
    ? "causes not read"
    : Object.entries(deaths.causes).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ×${n}`).join(", ") || "none in the server log";
  return `**Deaths:** ${deaths.total} (${deaths.recovered} items recovered); ${causes}`;
}

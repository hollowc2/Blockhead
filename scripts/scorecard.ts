/**
 * Daily scorecard CLI (research sandbox P2).
 *
 *   npm run scorecard -- --db data/blockhead.db --out data/scorecards \
 *     [--since <iso> --until <iso>] [--snapshot-dir /tmp | --no-snapshot] \
 *     [--server-logs ~/mc-server/logs --player CobbleBob]
 *
 * Opens the database read-only. A live WAL database is first copied with the
 * SQLite online backup API into `--snapshot-dir` (default: the OS temp dir)
 * and the copy is deleted afterwards; `--no-snapshot` scores an
 * already-copied file in place. The default window is the previous UTC day.
 * Writes `scorecard-<since-date>.json` and `.md` into `--out`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import { computeScorecard, previousUtcDay, type ScoreWindow } from "../src/scorecard/core.js";
import { deathSection, deathSummary } from "../src/scorecard/minecraft.js";
import { renderScorecard } from "../src/scorecard/render.js";
import { snapshotDatabase } from "../src/scorecard/snapshot.js";

const { values } = parseArgs({
  options: {
    db: { type: "string", default: "data/blockhead.db" },
    out: { type: "string", default: "data/scorecards" },
    since: { type: "string" },
    until: { type: "string" },
    "snapshot-dir": { type: "string" },
    "no-snapshot": { type: "boolean", default: false },
    "server-logs": { type: "string" },
    player: { type: "string", default: "CobbleBob" },
    name: { type: "string" },
  },
});

function windowFromArgs(): ScoreWindow {
  if (values.since === undefined && values.until === undefined) return previousUtcDay(Date.now());
  if (values.since === undefined || values.until === undefined) throw new Error("--since and --until go together");
  const since = new Date(values.since), until = new Date(values.until);
  if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime()) || until <= since) throw new Error("--since/--until must be ISO instants with since < until");
  return { since: since.toISOString(), until: until.toISOString() };
}

const window = windowFromArgs();
const snapshot = values["no-snapshot"] ? null : await snapshotDatabase(resolve(values.db), values["snapshot-dir"] ?? tmpdir());
try {
  const sql = new Database(snapshot?.path ?? resolve(values.db), { readonly: true, fileMustExist: true });
  try {
    const card = computeScorecard(sql, window);
    const deaths = deathSection(sql, window, values["server-logs"] === undefined ? undefined : { dir: values["server-logs"], player: values.player });
    card.sections.deaths = deaths;
    mkdirSync(values.out, { recursive: true });
    const base = join(values.out, values.name ?? `scorecard-${window.since.slice(0, 10)}`);
    writeFileSync(`${base}.json`, `${JSON.stringify(card, null, 2)}\n`);
    writeFileSync(`${base}.md`, renderScorecard(card, { summary: [deathSummary(deaths)] }));
    console.log(`scorecard ${window.since} – ${window.until}: ${card.totals.settled} tasks, success ${card.totals.successRate === null ? "–" : (card.totals.successRate * 100).toFixed(1) + "%"}, ${deaths.total} deaths → ${base}.{json,md}`);
  } finally {
    sql.close();
  }
} finally {
  snapshot?.remove();
}

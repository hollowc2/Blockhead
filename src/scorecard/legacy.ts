/**
 * Legacy failure clustering: tasks settled before reason codes (migration
 * v21) only carry free-text `last_error`. Normalizing the variable parts
 * (coordinates, counts, ids, durations) turns those messages into stable
 * cluster keys, so the weeks before tracing still give a usable baseline:
 *
 *   "could not clear or plant the field at 48,-24"
 *     → "could not clear or plant the field at <xz>"
 *   "only 0/10 iron ores found nearby" → "only <n>/<n> iron ores found nearby"
 */

const MAX_KEY_CHARS = 120;
const NUM = String.raw`-?\d+(?:\.\d+)?`;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const XYZ = new RegExp(String.raw`(?<![\w.])${NUM}\s*,\s*${NUM}\s*,\s*${NUM}(?![\w.])`, "g");
const XZ = new RegExp(String.raw`(?<![\w.])${NUM}\s*,\s*${NUM}(?![\w.])`, "g");
const NUMBER = new RegExp(String.raw`(?<![A-Za-z_\d.])${NUM}`, "g");

export function legacyCluster(message: string | null | undefined): string {
  const text = (message ?? "").trim();
  if (text === "") return "(no message)";
  const key = text
    .replace(UUID, "<id>")
    .replace(XYZ, "<xyz>")
    .replace(XZ, "<xz>")
    .replace(NUMBER, "<n>")
    .replace(/\s+/g, " ");
  return key.length <= MAX_KEY_CHARS ? key : `${key.slice(0, MAX_KEY_CHARS - 1)}…`;
}

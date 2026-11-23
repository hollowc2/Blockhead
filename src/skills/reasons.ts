import type { Reason, ReasonCode } from "../trace/reasons.js";
import { travelReason, type TravelWaitResult } from "../minecraft/movement.js";
import type { SkillErrorCode, SkillResult } from "./skill-library.js";

/**
 * Skill error vocabulary → closed reason codes (src/trace/reasons.ts).
 *
 * `SkillErrorCode` stays the skills' own contract; this table is the one
 * place it meets the trace layer. Typed as a total Record, so a new
 * SkillErrorCode does not compile until it is mapped.
 */
export const SKILL_ERROR_REASONS: Record<SkillErrorCode, ReasonCode> = {
  RESOURCE_NOT_FOUND: "target.not_found",
  PATH_UNREACHABLE: "path.unreachable",
  TOOL_REQUIRED: "resource.tool_required",
  INVENTORY_FULL: "inventory.full",
  DANGER_TOO_HIGH: "hazard.too_dangerous",
  PROTECTED_REGION: "target.protected",
  NOT_READY: "scheduler.not_ready",
  ALREADY_RUNNING: "scheduler.already_running",
  INVALID_RESOURCE: "target.invalid",
  STORAGE_NOT_FOUND: "storage.not_found",
  STORAGE_UNREACHABLE: "storage.unreachable",
  WRONG_DIMENSION: "path.wrong_dimension",
  INSUFFICIENT_MATERIALS: "resource.insufficient",
  PVP_FORBIDDEN: "policy.pvp_forbidden",
  DIMENSION_FORBIDDEN: "policy.dimension_forbidden",
  EXPEDITION_BLOCKED: "policy.expedition",
  TIMEOUT: "task.timeout",
  ITEMS_DESPAWNED: "target.items_despawned",
  LOW_HEALTH: "health.low",
  REGEN_TIMEOUT: "health.regen_timeout",
  LAVA_HAZARD: "hazard.lava",
  WATER_HAZARD: "hazard.water",
  FALLING_BLOCKS_UNSTABLE: "hazard.falling_blocks",
  UNBREAKABLE_BLOCK: "world.unbreakable",
  UNREACHABLE_BLOCK: "target.unreachable",
  PROTECTED_FIXTURE: "target.protected",
  CAVE_OPENING: "hazard.cave_opening",
  UNSAFE_GEOMETRY: "world.unsafe_geometry",
  WORLD_NOT_OBSERVED: "world.not_observed",
  RETURN_ROUTE_LOST: "world.return_route_lost",
};

/**
 * Codes skills return that are outside the `SkillErrorCode` union (the
 * field is a plain string). reasons.test.ts scans the source for every
 * `errorCode` literal and fails if one is in neither table.
 */
export const EXTRA_ERROR_REASONS: Readonly<Record<string, ReasonCode>> = {
  DEVELOPMENT_PLAN_STALE: "scheduler.stale_plan",
  UNSUPPORTED_OPERATION: "policy.unsupported",
  INVALID_DESIGN: "policy.unsupported",
  PROJECT_WORLD_CHANGED: "world.changed",
  PLACEMENT_FAILED: "world.placement_failed",
  OBSTRUCTION: "world.obstructed",
  BLOCKED: "unclassified",
  ANCHOR_TOO_FAR: "path.unreachable",
};

export function reasonForErrorCode(errorCode: string | undefined): ReasonCode | null {
  if (errorCode === undefined || errorCode === "") return null;
  return (SKILL_ERROR_REASONS as Record<string, ReasonCode>)[errorCode] ?? EXTRA_ERROR_REASONS[errorCode] ?? null;
}

/**
 * The reason a settled skill result carries: its explicit `reason`, else
 * its `errorCode` mapped, else `unclassified`. Null for a completed run.
 */
export function reasonForResult(result: SkillResult): Reason | null {
  if (result.status === "completed") return null;
  const code = result.reason ?? reasonForErrorCode(result.errorCode) ?? "unclassified";
  const detail: Record<string, unknown> = { ...(result.detail ?? {}) };
  if (result.errorCode !== undefined) detail.errorCode = result.errorCode;
  return Object.keys(detail).length === 0 ? { code } : { code, detail };
}

/**
 * Attach the movement cause to a result built from a failed trip, so
 * "could not return home: failed" also says which way the trip failed.
 * The message and errorCode stay as they were.
 */
export function withTravel<T extends object>(result: T, travel: TravelWaitResult): T {
  const reason = travelReason(travel);
  if (reason === null) return result;
  const prior = (result as { detail?: Record<string, unknown> }).detail;
  return { ...result, reason: reason.code, detail: { ...(prior ?? {}), travelStatus: travel.status, ...(reason.detail ?? {}) } };
}

/**
 * Best-effort code for a failure that only has prose (bootstrap stage
 * outcomes). Deliberately coarse; anything it cannot place is
 * `unclassified`, which the scorecard counts.
 */
export function classifyFailureText(text: string): ReasonCode {
  if (/NoPath|no path|no route|unreachable|could not (reach|return|travel)/i.test(text)) return "path.unreachable";
  if (/timed? ?out|timeout/i.test(text)) return "task.timeout";
  if (/lava/i.test(text)) return "hazard.lava";
  if (/danger|hostile|creeper|zombie|skeleton/i.test(text)) return "hazard.too_dangerous";
  if (/inventory (is )?full|no free (inventory )?slot/i.test(text)) return "inventory.full";
  if (/need|missing|not enough|insufficient|only \d+\/\d+/i.test(text)) return "resource.insufficient";
  if (/not found|no .* (nearby|found|in range)|could not find/i.test(text)) return "target.not_found";
  if (/no safe ground/i.test(text)) return "world.no_safe_ground";
  return "unclassified";
}

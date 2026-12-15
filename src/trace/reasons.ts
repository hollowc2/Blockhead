/**
 * Closed reason-code catalog for settled work (research sandbox P1).
 *
 * Every failed, blocked or stalled task carries one dotted code from this
 * list plus a free-form detail blob, so failures can be grouped and trended
 * instead of read out of free text ("could not return home: failed" hid a
 * dozen different causes). The list is closed on purpose: a new failure
 * mode gets a new entry here, never an ad-hoc string. `unclassified` exists
 * so callers can always settle, and is counted so it can be driven down.
 *
 * Generic by design: this module must not import mineflayer, Minecraft
 * modules or skills (see trace.test.ts). Domain codes are plain data here;
 * the domain maps its own error vocabulary onto them.
 */

export type ReasonCategory =
  | "path" | "target" | "hazard" | "resource" | "inventory" | "storage"
  | "policy" | "health" | "world" | "llm" | "scheduler" | "internal";

export interface ReasonInfo {
  description: string;
  /** Whether a later retry of the same action can plausibly succeed by itself. */
  retryable: boolean;
  category: ReasonCategory;
}

export const REASON_CODES = {
  "scheduler.idle_no_work": { description: "idle planner has exhausted eligible work", retryable: false, category: "scheduler" },
  "scheduler.idle_locked_out": { description: "idle work declined by a gate, cooldown or prerequisite", retryable: true, category: "scheduler" },
  "path.no_route": { description: "the pathfinder found no route to the goal", retryable: true, category: "path" },
  "path.stalled": { description: "the pathfinder had a goal but stopped making progress", retryable: true, category: "path" },
  "path.no_progress": { description: "the route made no net progress toward the goal", retryable: true, category: "path" },
  "path.false_arrival": { description: "the pathfinder reported arrival short of the goal", retryable: true, category: "path" },
  "path.arrival_precondition": { description: "arrived, but the arrival check (reach, footing) failed", retryable: true, category: "path" },
  "path.entrance_blocked": { description: "no supported route into home; the entrance needs repair", retryable: true, category: "path" },
  "path.water_blocked": { description: "the route was blocked by water", retryable: true, category: "path" },
  "path.timeout": { description: "the trip ran out of its wall-clock budget", retryable: true, category: "path" },
  "path.perch_stranded": { description: "stranded on a perch or pillar with no safe way down", retryable: true, category: "path" },
  "path.goal_changed": { description: "another movement replaced this trip's goal", retryable: true, category: "path" },
  "path.not_ready": { description: "movement could not start (no entity, registry or chunks yet)", retryable: true, category: "path" },
  "path.wrong_dimension": { description: "the destination is in another dimension", retryable: false, category: "path" },
  "path.pathfinder_error": { description: "the pathfinder rejected the trip with an unrecognised error", retryable: true, category: "path" },
  "path.unreachable": { description: "the destination could not be reached (cause not reported)", retryable: true, category: "path" },
  "target.not_found": { description: "no matching block, entity or resource was found", retryable: true, category: "target" },
  "target.unreachable": { description: "the target block or entity is out of reach", retryable: true, category: "target" },
  "target.protected": { description: "the target is protected (home region or a fixture)", retryable: false, category: "target" },
  "target.invalid": { description: "the request named an invalid target or parameters", retryable: false, category: "target" },
  "target.items_despawned": { description: "the items to pick up were gone", retryable: false, category: "target" },
  "hazard.too_dangerous": { description: "the danger level was too high to proceed", retryable: true, category: "hazard" },
  "hazard.lava": { description: "lava on or next to the work", retryable: false, category: "hazard" },
  "hazard.water": { description: "water on or next to the work", retryable: false, category: "hazard" },
  "hazard.falling_blocks": { description: "sand/gravel above the work would fall", retryable: false, category: "hazard" },
  "hazard.cave_opening": { description: "the work would open into a cave", retryable: false, category: "hazard" },
  "hazard.hostile": { description: "a hostile mob prevented the work", retryable: true, category: "hazard" },
  "resource.insufficient": { description: "not enough materials for the plan", retryable: true, category: "resource" },
  "resource.tool_required": { description: "a required tool is missing", retryable: true, category: "resource" },
  "inventory.full": { description: "no free inventory space", retryable: true, category: "inventory" },
  "storage.not_found": { description: "no suitable storage container is known", retryable: true, category: "storage" },
  "storage.unreachable": { description: "the storage container could not be reached", retryable: true, category: "storage" },
  "container.timeout": { description: "a container window did not open in time", retryable: true, category: "storage" },
  "world.not_observed": { description: "the needed area was not loaded or observed", retryable: true, category: "world" },
  "world.unsafe_geometry": { description: "the terrain shape is unsafe for the operation", retryable: false, category: "world" },
  "world.unbreakable": { description: "an unbreakable block is in the way", retryable: false, category: "world" },
  "world.no_safe_ground": { description: "no safe ground for the operation nearby", retryable: true, category: "world" },
  "world.return_route_lost": { description: "the route back home was lost", retryable: true, category: "world" },
  "world.obstructed": { description: "something occupies the cells the work needs", retryable: true, category: "world" },
  "world.placement_failed": { description: "a block placement did not take effect", retryable: true, category: "world" },
  "world.dig_failed": { description: "a dig did not break the block", retryable: true, category: "world" },
  "world.changed": { description: "the world no longer matches the frozen plan", retryable: false, category: "world" },
  "policy.pvp_forbidden": { description: "combat policy refused a player target", retryable: false, category: "policy" },
  "policy.dimension_forbidden": { description: "an unapproved dimension entry was refused", retryable: false, category: "policy" },
  "policy.expedition": { description: "the supply check refused a long trip", retryable: true, category: "policy" },
  "policy.unsupported": { description: "the operation or design is not supported", retryable: false, category: "policy" },
  "health.low": { description: "health too low to work and cannot recover alone", retryable: true, category: "health" },
  "health.regen_timeout": { description: "waited for regeneration and health never recovered", retryable: true, category: "health" },
  "llm.invalid_decision": { description: "the model's output failed parsing or validation", retryable: true, category: "llm" },
  "llm.unavailable": { description: "the model endpoint was unreachable or errored", retryable: true, category: "llm" },
  "llm.timeout": { description: "the model call timed out", retryable: true, category: "llm" },
  "watchdog.blocked": { description: "the anti-loop watchdog is holding this action", retryable: true, category: "scheduler" },
  "scheduler.no_progress": { description: "requeued work came back repeatedly with no new progress", retryable: true, category: "scheduler" },
  "scheduler.not_ready": { description: "a precondition for the work was not met yet", retryable: true, category: "scheduler" },
  "scheduler.already_running": { description: "the same work is already in progress", retryable: true, category: "scheduler" },
  "scheduler.stale_plan": { description: "the planned action went stale before it ran", retryable: true, category: "scheduler" },
  "interrupt.abandoned": { description: "autonomous work abandoned after repeated interruptions", retryable: true, category: "scheduler" },
  "interrupt.aborted": { description: "the run was aborted by a restart, reconnect or teardown", retryable: true, category: "scheduler" },
  "task.timeout": { description: "the skill exceeded its execution budget", retryable: true, category: "scheduler" },
  "task.stalled": { description: "the skill stopped publishing checkpoints", retryable: true, category: "scheduler" },
  "internal.exception": { description: "the run threw an unexpected error", retryable: true, category: "internal" },
  "unclassified": { description: "a failure that no code describes yet (drive this down)", retryable: true, category: "internal" },
} as const satisfies Record<string, ReasonInfo>;

export type ReasonCode = keyof typeof REASON_CODES;

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === "string" && Object.hasOwn(REASON_CODES, value);
}

/** A reason code plus whatever context explains it (errors, distances, positions). */
export interface Reason {
  code: ReasonCode;
  detail?: Record<string, unknown>;
}

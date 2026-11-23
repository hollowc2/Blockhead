import type { GoalStatus, GoalSource, SuccessCriterion } from "../agent/goal.js";
import type { StockpileKind } from "../agent/maintenance.js";
import type { StoryEntry } from "./story.js";
import type { WorldStatsSummary } from "./world-stats.js";
import type { TaskPriority, TaskSource, TaskStatus } from "../agent/task.js";
import type { BuildProjectStatus, BuildPhaseStatus, BuildMaterialShortage } from "../memory/build-projects.js";
import type { WorldProjectKind, WorldProjectStatus, WorldProjectPhaseStatus } from "../memory/world-projects.js";
import type { JobsSummary } from "./jobs.js";
import type { GearDetail } from "./gear.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface BotConnectionInfo { connected: boolean; player: string | null; server: string | null }
export interface Position { x: number; y: number; z: number }
export interface SelfSummary {
  health: number | null; hunger: number | null; position: Position | null; dimension: string | null; timePhase: "day" | "night" | null;
  /** World clock, whole ticks into the day (0 = sunrise, 13000 = dusk, 0-23999); null while disconnected. */
  timeOfDay?: number | null;
}
export interface GoalCriterionSummary { kind: SuccessCriterion["kind"]; stockpile: StockpileKind | null; item: string | null; min: number; label: string }
export interface GoalResultSummary { action: string; outcome: string; message: string | null; at: string }
export interface GoalSummary { id: string; description: string; source: GoalSource; status: GoalStatus; createdAt: string; currentStep: string | null; successCriteria: readonly GoalCriterionSummary[]; recentResults: readonly GoalResultSummary[]; note: string | null; endedAt: string | null }
export interface TaskSummary { projectId?: string; id: string; type: string; priority: TaskPriority; source: TaskSource; objective: string; status: TaskStatus; createdAt: string; startedAt: string | null; completedAt: string | null; phase: string | null; attempts: number | null; lastError: string | null }
export interface BuildProjectSummary {
  id: string;
  source?: "user" | "goal";
  userGoal?: string;
  origin?: Position;
  structureType: string;
  status: BuildProjectStatus;
  phase: { id: string; label: string; status: BuildPhaseStatus; verifiedOperations: number; totalOperations: number } | null;
  verifiedOperations: number;
  totalOperations: number;
  currentShortage: BuildMaterialShortage | null;
  lastBlockingReason: string | null;
  /** What the build needs and lacks, with the next step ("Need 18 glass; missing 18 sand. I can gather it."). */
  blocker?: string | null;
  blueprintHash: string;
}
export interface WorldProjectSummary {
  id: string;
  kind: WorldProjectKind;
  status: WorldProjectStatus;
  world: string;
  dimension: string;
  geometryHash: string;
  bounds: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number } | null;
  phase: { id: string; label: string; status: WorldProjectPhaseStatus; progress: Record<string, unknown>; attempts: number } | null;
  resumeState: Record<string, unknown>;
  verificationState: Record<string, unknown>;
  authorization: Record<string, unknown> | null;
  blocker: string | null;
}
export interface ActionLabel { label: string; taskId: string | null }
export interface BackgroundActivity { label: string; taskId: string | null }
export interface StockpileLine { kind: StockpileKind; level: number | null; target: number | null; deficit: number | null; crisis: boolean | null }
export interface StockpileSummary { levels: Record<StockpileKind, number>; targets: Record<StockpileKind, number>; deficits: readonly StockpileLine[] }
export interface InventoryItemSummary { name: string; count: number }
export interface InventorySummary { items: readonly InventoryItemSummary[]; totalItems: number }
export const EQUIPMENT_SLOTS = ["hand", "off-hand", "head", "torso", "legs", "feet"] as const;
export type EquipmentSummary = Record<typeof EQUIPMENT_SLOTS[number], InventoryItemSummary | null>;
export interface LlmLastCallSummary { at: string | null; latencyMs: number | null; tool: string | null; rationale: string | null }
/** `plan` / `recovery` are planner-mode decisions about an owner instruction: as private as `owner_instruction`. */
export type LlmDecisionType = "owner_instruction" | "background_director" | "goal_decision" | "plan" | "recovery";

/** Decisions that answer the owner: their reasoning never goes public. */
export function isOwnerDecision(callType: LlmDecisionType | null | undefined): boolean {
  return callType === "owner_instruction" || callType === "plan" || callType === "recovery";
}
export type LlmActivityState = "thinking" | "working" | "idle" | "not_called" | "disconnected";
export interface LlmFailureSummary { at: string; kind: string; error: string }
export interface LlmActivity {
  state: LlmActivityState;
  thinking: boolean;
  decisionType: LlmDecisionType | null;
  thinkingStartedAt: string | null;
  thinkingDurationMs: number | null;
  model: string | null;
  endpoint: string | null;
  lastAction: string | null;
  lastRationale: string | null;
  lastLatencyMs: number | null;
  lastFailure: LlmFailureSummary | null;
}
/** One minute's vitals; null while disconnected. */
export interface VitalsSample { at: string; health: number | null; hunger: number | null }
/** `spectator` is the model's optional viewer-facing line; raw model text like the rationale. */
export interface LlmDecisionSummary { at: string; latencyMs: number; tool: string; callType: LlmDecisionType; rationale: string | null; spectator?: string | null }
/**
 * Private inputs for the broadcast fields of the public state. They hold
 * player names and raw model text, so toPublicViewerState may read them only
 * through its filters and never copies them.
 */
export interface BroadcastInputs {
  /** Up to the last hour, oldest first, one sample a minute. */
  vitals: readonly VitalsSample[];
  decisionsLastHour: number;
  /** The latest successful model decision; failed calls never replace it. */
  lastDecision: LlmDecisionSummary | null;
  /**
   * Names and hosts public text must never contain: owner, bot, server
   * players (whitelist, ops, usercache), the tab list, chat senders and the
   * configured hosts. Matched case-insensitively by the public filters.
   */
  privateTerms: readonly string[];
  /** Fixed display name of the model from config; never the endpoint. */
  modelLabel: string | null;
}
export interface PathSummary { status: string; destination: Position | null; distance: number | null }
export interface RecentEvent { at: string; kind: string; message: string }
export interface RecentFailure { at: string; kind: string; message: string }
export interface RecentChatEntry { at: string; sender: string; message: string }
export interface DangerSummary { score: number; nearestHostile: { type: string; distance: number } | null; hostileCount: number }
export type ViewerStatus = "enabled" | "starting" | "running" | "stopped" | "failed";
export interface ViewerSummary { enabled: boolean; status: ViewerStatus; port: number; distance: number; failure: string | null }

export interface DashboardSnapshot {
  schema: 1;
  process: { startedAt: string; uptimeSeconds: number };
  connection: BotConnectionInfo;
  viewer: ViewerSummary;
  self: SelfSummary;
  goal: GoalSummary | null;
  task: TaskSummary | null;
  buildProject: BuildProjectSummary | null;
  /** Generic world-project projection; buildProject remains for frontend compatibility. */
  worldProject?: WorldProjectSummary | null;
  action: ActionLabel;
  background: BackgroundActivity;
  stockpiles: StockpileSummary | null;
  inventory: InventorySummary | null;
  equipment?: EquipmentSummary | null;
  danger: DangerSummary | null;
  llmLastCall: LlmLastCallSummary;
  llmActivity: LlmActivity;
  path: PathSummary | null;
  recentEvents: readonly RecentEvent[];
  recentFailures: readonly RecentFailure[];
  recentChat: readonly RecentChatEntry[];
  /** Plain-language, coordinate-free story of what CobbleBob did; safe for the public viewer. */
  story?: readonly StoryEntry[];
  /** Lifetime stats and milestones (server stats file + SQLite counts); safe for the public viewer. */
  world?: WorldStatsSummary | null;
  /** Live tasks and goals with owner controls, and tracked owner commands. Private. */
  jobs?: JobsSummary;
  /** Durability, enchantments, free slots and carried-versus-stored supplies. Private. */
  gear?: GearDetail | null;
  /** Private inputs the public broadcast fields are filtered from. */
  broadcast?: BroadcastInputs;
}

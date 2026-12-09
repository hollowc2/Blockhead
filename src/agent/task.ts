/**
 * Task model (spec section 5). Pure types — no runtime dependencies — so the
 * scheduler, persistence layer, and event payloads can share it.
 */

export enum TaskStatus {
  QUEUED = "queued",
  ACTIVE = "active",
  PAUSED = "paused",
  BLOCKED = "blocked",
  COMPLETED = "completed",
  FAILED = "failed",
  CANCELLED = "cancelled",
}

export enum TaskPriority {
  /** Fighting off an attacker: outranks even death recovery. */
  REFLEX = 110,
  EMERGENCY = 100,
  INTERRUPT = 90,
  MAINTENANCE = 80,
  FOREGROUND = 70,
  BACKGROUND = 40,
  OPTIONAL = 20,
}

export type TaskSource = "user" | "system" | "maintenance" | "background" | "director" | "goal";
export type TaskExecutionPolicy = "terminal" | "resumable";

export interface Task {
  id: string;
  type: string;
  priority: TaskPriority;
  source: TaskSource;
  objective: string;
  parameters: Record<string, unknown>;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Monotonic scheduler sequence assigned when this task is paused. */
  pauseSequence?: number;
  parentTaskId?: string;
  interruptedTaskId?: string;
  projectId?: string;
  projectPhaseId?: string;
  executionPolicy?: TaskExecutionPolicy;
  resumeState?: object;
  lastError?: string;
  /** Closed-list code for the last failure/block (src/trace/reasons.ts); cleared on success. */
  reasonCode?: string;
  /** Context explaining `reasonCode` (underlying error, distances, positions). */
  reasonDetail?: Record<string, unknown>;
  workKey?: string;
  phase?: string;
  progressFingerprint?: string;
  lastProgressAt?: string;
  attempts?: number;
  /** Set while the owner has paused this task; arbitration never resumes it on its own. */
  heldAt?: string;
}

/** Work that keeps the bot alive; it runs at any hour and preempts errands by design. */
export const SURVIVAL_TASK_TYPES: ReadonlySet<string> = new Set(["defend_self", "defend_player", "go_home", "sleep", "night_shelter", "eat", "gather_food", "death_recovery", "world_project_return"]);

/** Task inputs before the system assigns identity and lifecycle fields. */
export type NewTask = Omit<Task, "id" | "status" | "createdAt">;

/** Statuses that mean the task is still live and should survive a restart. */
export const UNFINISHED_STATUSES: readonly TaskStatus[] = [
  TaskStatus.QUEUED,
  TaskStatus.ACTIVE,
  TaskStatus.PAUSED,
  TaskStatus.BLOCKED,
];

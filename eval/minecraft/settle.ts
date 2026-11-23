/**
 * When a chat-goal attempt is over (research sandbox P6). A chat line can
 * become one owner task (rails), a goal the background driver works through
 * (rails `start_goal`), or a plan of several owner tasks with model
 * recoveries between them (planner mode). The latest owner task being
 * terminal only means the attempt is over in the first case: mid-plan, the
 * failed step is terminal while the model chooses its recovery.
 */

export const TERMINAL_TASK = new Set(["completed", "failed", "cancelled", "blocked"]);
export const TERMINAL_GOAL = new Set(["completed", "blocked", "cancelled"]);

/** How long a lone owner task must stay terminal with nothing newer before the attempt ends. */
export const CHAT_QUIET_MS = 3000;

export interface ChatProgress {
  task: { status: string } | null;
  goal: { status: string } | null;
  plan: { started: boolean; finished: boolean };
  /** How long the latest owner task has been terminal and unchanged (0 when it is not). */
  terminalForMs: number;
}

export function chatSettled(progress: ChatProgress): boolean {
  if (progress.plan.started) return progress.plan.finished;
  if (progress.goal !== null) return TERMINAL_GOAL.has(progress.goal.status);
  return progress.task !== null && TERMINAL_TASK.has(progress.task.status) && progress.terminalForMs >= CHAT_QUIET_MS;
}

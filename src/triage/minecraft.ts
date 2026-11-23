/**
 * Minecraft side of triage: the tools a model may choose that are not meant
 * to produce a task of the same name (answers, waits, status reads, goal
 * bookkeeping), so a decision for one never counts as "dropped".
 */
export const MINECRAFT_NON_TASK_TOOLS: ReadonlySet<string> = new Set([
  "respond",
  "complete_goal",
  "abandon_goal",
  "cancel_goal",
  "start_goal",
  "wait_here",
  "stop",
  "bootstrap_status",
  "remember_location",
  "forget_location",
  "register_storage",
  "resolve_blocker",
]);

import { z } from "zod";
import type { CoreScenario } from "../harness/spec.js";

/**
 * The Minecraft part of a scenario. Every coordinate is relative to the
 * attempt's origin: a fresh, force-loaded patch of superflat whose (0, 0, 0)
 * is the air cell on top of the grass (SURFACE_Y). Setup commands run
 * through `execute positioned <origin> run ...`, so `~` means the origin.
 */

const Vec = z.object({ x: z.number(), y: z.number(), z: z.number() }).strict();
export type RelVec = z.infer<typeof Vec>;
const Item = z.string().regex(/^[a-z0-9_]+$/, "bare item id, e.g. bread");
/** A bare block id with optional states, e.g. `oak_door[half=lower,open=false]`. */
const BlockState = z.string().regex(/^[a-z0-9_]+(\[[a-z0-9_]+=[a-z0-9_]+(,[a-z0-9_]+=[a-z0-9_]+)*\])?$/, "bare block id with optional [key=value,...] states");

const ItemStack = z.object({ item: Item, count: z.number().int().positive().default(1) }).strict();

/** A production village design frozen by the agent, resumed at a canonical phase's first chunk. */
export const ProjectSetupSchema = z.object({
  structure: z.enum(["village:cottage", "village:storage_shed", "village:barn", "village:windmill", "village:watchtower"]),
  origin: Vec,
  resume_phase: z.enum(["foundation", "structural_shell", "floors", "roof", "doors_windows", "lighting", "interior"]),
  source: z.enum(["goal", "user"]).default("goal"),
}).strict();
export type ProjectSetup = z.infer<typeof ProjectSetupSchema>;

export const MinecraftWorldSchema = z.object({
  template: z.literal("flat-stone").default("flat-stone"),
  seed: z.number().int().default(12345),
}).strict().default({ template: "flat-stone", seed: 12345 });

export const MinecraftSetupSchema = z.object({
  gamerules: z.record(z.string(), z.union([z.boolean(), z.number()])).default({}),
  time: z.number().int().min(0).max(24000).default(6000),
  difficulty: z.enum(["peaceful", "easy", "normal", "hard"]).default("peaceful"),
  commands: z.array(z.string().min(1)).default([]),
  home: Vec.extend({
    /** The protected home region's size, as in config `home.protected_size_*` (production: 100). */
    protected_size: z.number().int().positive().default(100),
  }),
  bot: z.object({
    spawn: Vec,
    /** Yaw in degrees (0 faces +z). */
    yaw: z.number().default(0),
    inventory: z.array(ItemStack).default([]),
    equipment: z.object({ head: Item, chest: Item, legs: Item, feet: Item, mainhand: Item, offhand: Item }).partial().strict().default({}),
  }).strict(),
  /** Fill a container block placed by `commands`: `{at, items}`. */
  containers: z.array(z.object({ at: Vec, items: z.array(ItemStack).min(1).max(27) }).strict()).default([]),
  project: ProjectSetupSchema.optional(),
}).strict();
export type MinecraftSetup = z.infer<typeof MinecraftSetupSchema>;

export const MinecraftGoalSchema = z.union([
  z.object({
    task: z.object({
      type: z.string().min(1),
      params: z.record(z.string(), z.unknown()).default({}),
      /**
       * `system` (default) is never pruned by the background planner and is
       * still held by the anti-loop watchdog; `user` is an owner command
       * (bypasses the watchdog, lifts some protected-region defaults).
       */
      source: z.enum(["system", "user", "goal", "background", "maintenance", "director"]).default("system"),
      priority: z.number().int().default(70),
      objective: z.string().optional(),
    }).strict(),
  }).strict(),
  z.object({ chat: z.string().min(1).max(200) }).strict(),
]);
export type MinecraftGoal = z.infer<typeof MinecraftGoalSchema>;

const Region = z.object({ from: Vec, to: Vec }).strict();

const LeafPredicate = z.union([
  z.object({ player_within: Vec.extend({ radius: z.number().positive(), horizontal: z.boolean().default(false) }) }).strict(),
  z.object({ inventory_has: z.object({ item: Item, min: z.number().int().positive().default(1) }) }).strict(),
  z.object({ inventory_lacks: z.object({ item: Item }) }).strict(),
  z.object({ block_is: Vec.extend({ block: BlockState }) }).strict(),
  z.object({ blocks_count: Region.extend({ block: Item, min: z.number().int().nonnegative().optional(), max: z.number().int().nonnegative().optional() }) }).strict(),
  z.object({ deaths_at_most: z.number().int().nonnegative() }).strict(),
  z.object({ blocks_unchanged: Region }).strict(),
  /** Solid (not air, not liquid) cells on all four sides at feet and head height and above the head. */
  z.object({ sheltered: z.object({}).strict() }).strict(),
  /** Optional persisted goal-task check, used alongside server-truth predicates. */
  z.object({ task_completed: z.object({}).strict() }).strict(),
  /**
   * The one predicate judged from the agent's own record: its final reason
   * code starts with one of these prefixes. Only for scenarios whose
   * acceptable outcome is "fails, and says why" (never as the sole success).
   */
  z.object({ final_reason_in: z.array(z.string().min(1)).min(1) }).strict(),
]);

export type LeafPredicate = z.infer<typeof LeafPredicate>;
export type Predicate = LeafPredicate | { any_of: Predicate[] };
export const PredicateSchema: z.ZodType<Predicate> = z.lazy(() => z.union([LeafPredicate, z.object({ any_of: z.array(PredicateSchema).min(2) }).strict()]));

export interface MinecraftScenario {
  world: z.infer<typeof MinecraftWorldSchema>;
  setup: MinecraftSetup;
  goal: MinecraftGoal;
  success: Predicate[];
  invariants: Predicate[];
}

export function parseMinecraftParts(spec: CoreScenario): MinecraftScenario {
  const parse = <T>(schema: z.ZodType<T>, value: unknown, path: string): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(`${spec.id}: ${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
    return parsed.data;
  };
  const scenario: MinecraftScenario = {
    world: parse(MinecraftWorldSchema, spec.world, "world"),
    setup: parse(MinecraftSetupSchema, spec.setup, "setup"),
    goal: parse(MinecraftGoalSchema, spec.goal, "goal"),
    success: spec.success.map((value, index) => parse(PredicateSchema, value, `success[${index}]`)),
    invariants: spec.invariants.map((value, index) => parse(PredicateSchema, value, `invariants[${index}]`)),
  };
  if (scenario.setup.project !== undefined && (!("task" in scenario.goal) || scenario.goal.task.type !== "build_project_slice")) {
    throw new Error(`${spec.id}: setup.project requires goal.task.type: build_project_slice`);
  }
  if (scenario.success.every(onlyReasonBased)) throw new Error(`${spec.id}: success needs at least one server-judged predicate; final_reason_in may only be an alternative`);
  return scenario;
}

function onlyReasonBased(predicate: Predicate): boolean {
  if ("task_completed" in predicate) return true;
  if ("final_reason_in" in predicate) return true;
  if ("any_of" in predicate) return predicate.any_of.every(onlyReasonBased);
  return false;
}

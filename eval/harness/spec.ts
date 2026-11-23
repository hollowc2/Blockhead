import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Domain-neutral scenario spec (eval/README.md).
 *
 * The harness core owns identity, budgets, repeats, the LLM mode and what a
 * self-check scenario is expected to do. Everything that describes the world
 * (`world`, `setup`, `goal`, the predicate lists) is opaque here and parsed by
 * the domain adapter, so a second domain can reuse the runner, report and
 * regression rule unchanged.
 */

export const LlmModeSchema = z.union([
  z.literal("off"),
  z.literal("live"),
  z.string().regex(/^scripted:[a-z0-9][a-z0-9-]*$/, "scripted:<fixture-name>"),
]);
export type LlmMode = z.infer<typeof LlmModeSchema>;

export const CoreScenarioSchema = z.object({
  id: z.string().regex(/^_?[a-z0-9][a-z0-9-]*$/, "lower-case id; a leading underscore marks a harness self-check"),
  /** Where the scenario came from: a production failure cluster, a fix commit, a self-check. */
  origin: z.string().min(1),
  description: z.string().optional(),
  tags: z.array(z.string()).default([]),
  domain: z.string().default("minecraft"),
  llm: LlmModeSchema.default("off"),
  /**
   * How the agent uses its model (research sandbox P6): `rails` is the
   * production single-decision path, `planner` lets the model plan owner
   * instructions and recover failed steps.
   */
  llm_mode: z.enum(["rails", "planner"]).default("rails"),
  budgets: z.object({
    wall_seconds: z.number().positive().max(3600),
    deaths: z.number().int().nonnegative().default(0),
  }),
  repeat: z.number().int().positive().max(50).default(5),
  /**
   * Self-checks only: what the scenario must do for the suite to count as
   * valid. `pass` must pass every attempt; `fail` must fail every attempt,
   * and with `expect_reason` its final reason code must start with that prefix.
   */
  expect: z.enum(["pass", "fail"]).optional(),
  expect_reason: z.string().optional(),
  world: z.unknown().optional(),
  setup: z.unknown().optional(),
  goal: z.unknown(),
  success: z.array(z.unknown()).min(1),
  invariants: z.array(z.unknown()).default([]),
}).refine((spec) => spec.expect_reason === undefined || spec.expect === "fail", { message: "expect_reason requires expect: fail" });

export type CoreScenario = z.infer<typeof CoreScenarioSchema>;

/** A scenario is a harness self-check when its id starts with an underscore. */
export function isSelfCheck(spec: Pick<CoreScenario, "id">): boolean {
  return spec.id.startsWith("_");
}

export function parseScenario(text: string, source = "<inline>"): CoreScenario {
  let raw: unknown;
  try { raw = parseYaml(text); } catch (error) { throw new Error(`${source}: invalid YAML: ${String(error)}`); }
  const parsed = CoreScenarioSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${source}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`).join("; ")}`);
  const file = basename(source).replace(/\.ya?ml$/, "");
  if (source !== "<inline>" && file !== parsed.data.id) throw new Error(`${source}: id '${parsed.data.id}' must match the file name '${file}'`);
  return parsed.data;
}

/** Every scenario under `dir`, self-checks first, then by id. */
export function loadScenarios(dir: string): CoreScenario[] {
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort();
  const specs = files.map((name) => parseScenario(readFileSync(join(dir, name), "utf8"), join(dir, name)));
  const ids = new Set<string>();
  for (const spec of specs) {
    if (ids.has(spec.id)) throw new Error(`duplicate scenario id ${spec.id}`);
    ids.add(spec.id);
  }
  return specs.sort((a, b) => Number(isSelfCheck(b)) - Number(isSelfCheck(a)) || a.id.localeCompare(b.id));
}

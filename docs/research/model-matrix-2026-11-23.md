# Model matrix, 2026-11-23

The first comparison of language models on the CobbleBob eval harness
(research sandbox P6, see
[`10-agent-research-sandbox.md`](../implementation-prompts/10-agent-research-sandbox.md)).
Each model ran the same agent and harness, unchanged (commit `8d6470f`), on
zeus. The server was the local vanilla 1.21.4 one, and each model was served
by llama.cpp (Vulkan, RX 7700 XT), one at a time.

## Why a planner mode

Until now the model barely drove the bot. In the 14-day baseline
([`baseline-2026-11.md`](baseline-2026-11.md)) the model chose 0.4% of
tasks, so swapping models could not change any outcome. Planner mode
(`llm.mode: planner`, default `rails`, off in production) gives the model a
real job:

- **Decomposition:** an owner instruction becomes an ordered plan of
  validated tool steps.
- **Recovery:** when a step fails, the model gets the step's reason code and
  picks a recovery.

The model still never emits code, commands or coordinates. The rails
(single-tool decisions, watchdog, requeue) remain the fallback whenever the
model is down or answers invalidly.

## Scenarios

Each scenario gives the owner's chat line to a bot in a prepared world and
judges the outcome by server truth.

| scenario | owner says | tests |
| --- | --- | --- |
| `plan-two-tools` | "craft me a wooden pickaxe and a wooden sword" | decomposition |
| `plan-tool-then-home` | "craft a wooden axe and then come back home" | ordered decomposition |
| `plan-recover-log-species` | "get me three birch logs, or oak logs if there is no birch around" (there is no birch) | recovery after a failed step |

## Results (repeat 3 per scenario)

| configuration | recover-log-species | tool-then-home | two-tools | total | invalid decisions | p50 / p90 latency | tokens per attempt (in+out) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| no model, planner | 0/3 | 0/3 | 0/3 | **0/9** | – | – | – |
| scripted oracle, planner | 3/3 | 3/3 | 3/3 | **9/9** | 0% | 0 / 0 s | – |
| Qwen3.5-9B Q5_K_M (production model), **rails** | 0/3 | 3/3 | 0/3 | **3/9** | 0% | 2.3 / 10.8 s | 6674+49 |
| Qwen3.5-9B Q5_K_M, planner | 2/3 | 3/3 | 3/3 | **8/9** | 8% (repaired) | 4.0 / 6.3 s | 1775+158 |
| Qwen2.5-Coder-7B Q6_K, planner | 3/3 | 3/3 | 3/3 | **9/9** | 0% | 2.1 / 4.8 s | 1235+116 |
| DeepSeek-Coder-V2-Lite Q4_K_M, planner | 1/3 | 3/3 | 3/3 | **7/9** | 0% | 6.9 / 10.5 s | 2362+192 |
| Qwen2.5-Coder-14B Q5_K_M, planner | 2/3 | 3/3 | 3/3 | **8/9** | 0% | 20.2 / 30.0 s | 1022+89 |

## What this shows, and what it doesn't

- **Planner mode lets a model do work the rails can't.**
  - The production model scored 3/9 on the rails. They map one chat line to
    one tool, so the second half of a two-part request is dropped and there
    is no recovery.
  - The same model scored 8/9 in planner mode.
  - With no model at all, planner mode scored 0/9. So the gain comes from
    the model, not from the new code paths.
- **The infrastructure is model-independent, by the claim rule.** Four real
  models ran the same committed agent and harness with no per-model changes.
  All four scored 7–9 of 9 in planner mode, against the 9/9 oracle and the
  0/9 no-model floor.
- **The models are not ranked.** With 9 attempts each, 7/9 versus 9/9 is
  within noise. Every miss is on the recovery scenario, so recovery is the
  hard part, but more recovery scenarios and repeats are needed before any
  model can be called better.
- **Cost differs more than quality.**
  - Qwen2.5-Coder-14B was about 5–10× slower per decision than the 7B, for
    no measurable gain.
  - Planner prompts are about 4× smaller than the rails prompt (1–2k input
    tokens against 6.7k).
- **The scenarios are short and easy:** three tasks, at most two steps each.
  Long-horizon planning (a multi-step goal over minutes, with interruptions)
  is untested.

## Next

- Add recovery scenarios that use more reason codes (`path.*`,
  `resource.insufficient`, `world.no_safe_ground`), and use repeat 5.
- Run planner mode on the live bot only after it beats rails on the full
  suite, not just these three scenarios. Then compare scorecards before and
  after.
- Reproduce: `npm run matrix -- --models <a.gguf,b.gguf,...>` (see `eval/README.md`).
  Raw reports land in `eval/reports/matrix-<stamp>*` (gitignored).

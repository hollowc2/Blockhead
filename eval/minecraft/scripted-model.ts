import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

/**
 * `llm: scripted:<fixture>`: a loopback OpenAI-compatible endpoint that
 * replays `eval/fixtures/<fixture>.json` (`{ "responses": ["...", ...] }`)
 * in order, repeating the last one. It makes model-driven scenarios
 * reproducible and doubles as the oracle reference in model comparisons.
 */

export interface ScriptedModel {
  baseUrl: string;
  /** How many completions were served. */
  served(): number;
  close(): Promise<void>;
}

export async function startScriptedModel(root: string, fixture: string): Promise<ScriptedModel> {
  const { responses } = JSON.parse(readFileSync(join(root, "eval", "fixtures", `${fixture}.json`), "utf8")) as { responses: string[] };
  if (!Array.isArray(responses) || responses.length === 0) throw new Error(`fixture ${fixture} has no responses`);
  let served = 0;
  const server: Server = createServer((req, res) => {
    const reply = (status: number, body: unknown): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/v1/models") return reply(200, { object: "list", data: [{ id: `scripted-${fixture}`, object: "model" }] });
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      req.resume();
      req.on("end", () => {
        const content = responses[Math.min(served, responses.length - 1)]!;
        served += 1;
        reply(200, { id: `scripted-${served}`, object: "chat.completion", model: `scripted-${fixture}`, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] });
      });
      return;
    }
    reply(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("scripted model did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    served: () => served,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

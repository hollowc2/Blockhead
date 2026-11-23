import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

/**
 * `llm: scripted:<fixture>`: a loopback OpenAI-compatible endpoint that
 * replays `eval/fixtures/<fixture>.json`. It makes model-driven scenarios
 * reproducible and doubles as the oracle reference in model comparisons.
 *
 * Two fixture shapes:
 *  - `{ "responses": ["...", ...] }` — every call gets the next response, the
 *    last one repeating;
 *  - `{ "routes": [{ "when": "<text>", "responses": [...] }], "fallback": "..." }`
 *    — a call whose system prompt contains `when` gets that route's next
 *    response (each route keeps its own position, the last repeating); any
 *    other call (the background director, say) gets `fallback`. Routing is
 *    what lets a planner oracle coexist with an agent that also asks the
 *    model about other things.
 */

export interface ScriptedModel {
  baseUrl: string;
  /** How many completions were served. */
  served(): number;
  close(): Promise<void>;
}

interface Route { when: string; responses: string[] }
interface Fixture { responses?: string[]; routes?: Route[]; fallback?: string }

/** The reply for one request, advancing the per-route positions in `served`. */
export function scriptedReply(fixture: Fixture, systemPrompt: string, served: Map<string, number>): string {
  for (const route of fixture.routes ?? []) {
    if (!systemPrompt.includes(route.when)) continue;
    const index = served.get(route.when) ?? 0;
    served.set(route.when, index + 1);
    return route.responses[Math.min(index, route.responses.length - 1)]!;
  }
  if (fixture.responses !== undefined && fixture.responses.length > 0) {
    const index = served.get("") ?? 0;
    served.set("", index + 1);
    return fixture.responses[Math.min(index, fixture.responses.length - 1)]!;
  }
  if (fixture.fallback !== undefined) return fixture.fallback;
  throw new Error("no scripted response matches this request");
}

export function loadFixture(root: string, name: string): Fixture {
  const fixture = JSON.parse(readFileSync(join(root, "eval", "fixtures", `${name}.json`), "utf8")) as Fixture;
  const routes = fixture.routes ?? [];
  if ((fixture.responses ?? []).length === 0 && routes.length === 0) throw new Error(`fixture ${name} has no responses`);
  if (routes.some((route) => typeof route.when !== "string" || route.when === "" || !Array.isArray(route.responses) || route.responses.length === 0)) throw new Error(`fixture ${name} has an empty route`);
  return fixture;
}

export async function startScriptedModel(root: string, name: string): Promise<ScriptedModel> {
  const fixture = loadFixture(root, name);
  const positions = new Map<string, number>();
  let served = 0;
  const server: Server = createServer((req, res) => {
    const reply = (status: number, body: unknown): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/v1/models") return reply(200, { object: "list", data: [{ id: `scripted-${name}`, object: "model" }] });
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let system = "";
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string; content?: string }> };
          system = body.messages?.find((message) => message.role === "system")?.content ?? "";
        } catch { /* an unreadable request gets the unrouted reply */ }
        let content: string;
        try { content = scriptedReply(fixture, system, positions); } catch (error) { return reply(500, { error: { code: "no_script", message: String(error) } }); }
        served += 1;
        reply(200, { id: `scripted-${served}`, object: "chat.completion", model: `scripted-${name}`, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] });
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

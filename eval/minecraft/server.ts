import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { Rcon } from "./rcon.js";

/**
 * A disposable vanilla server for one suite run: a fresh world directory,
 * offline mode, RCON on, peaceful and without natural spawns. The harness
 * owns the java process and kills it on every exit path, including Ctrl-C.
 *
 * The world is a deep superflat (30 stone under the grass) so pits and
 * shafts can be dug; standing height is SURFACE_Y.
 */

/**
 * Game and RCON ports. `EVAL_PORT` moves both (RCON is one below) so two
 * suites, e.g. a baseline and a candidate checkout, can run side by side.
 */
export const SERVER_PORT = evalPort(process.env.EVAL_PORT);
export const RCON_PORT = SERVER_PORT - 1;

export function evalPort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 25599;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1025 || port > 65535) throw new Error(`EVAL_PORT must be an integer port in 1025-65535, got '${raw}'`);
  return port;
}
/** Feet height on top of the generated grass. */
export const SURFACE_Y = -30;

const FLAT_LAYERS = JSON.stringify({
  layers: [
    { block: "minecraft:bedrock", height: 1 },
    { block: "minecraft:stone", height: 30 },
    { block: "minecraft:dirt", height: 2 },
    { block: "minecraft:grass_block", height: 1 },
  ],
  biome: "minecraft:plains",
  structure_overrides: [],
});

export interface ServerOptions {
  dir: string;
  jar: string;
  /** Shared, cached extraction of the bundled server libraries. */
  bundlerDir: string;
  seed: number;
  log: (line: string) => void;
}

const live = new Set<ChildProcess>();
let exitHooksInstalled = false;

function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const killAll = (): void => { for (const child of live) { try { child.kill("SIGKILL"); } catch { /* already gone */ } } };
  process.on("exit", killAll);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => { killAll(); process.exit(130); });
  }
}

/** Kill a child on process exit too (the agent processes use this). */
export function trackChild(child: ChildProcess): void {
  installExitHooks();
  live.add(child);
  child.once("exit", () => live.delete(child));
}

export function portInUse(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    socket.setTimeout(1000);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
    socket.connect(port, host);
  });
}

export class EvalServer {
  readonly rconPassword = `eval-${Math.random().toString(36).slice(2, 12)}`;
  rcon: Rcon | null = null;
  private child: ChildProcess | null = null;

  constructor(private readonly opts: ServerOptions) {}

  async start(): Promise<void> {
    for (const port of [SERVER_PORT, RCON_PORT]) {
      if (await portInUse(port)) throw new Error(`port ${port} is already in use; stop the other server first`);
    }
    if (!existsSync(this.opts.jar)) throw new Error(`server jar missing: ${this.opts.jar} (scp maia:mc-server/server.jar there)`);
    mkdirSync(this.opts.dir, { recursive: true });
    mkdirSync(this.opts.bundlerDir, { recursive: true });
    writeFileSync(join(this.opts.dir, "eula.txt"), "eula=true\n");
    writeFileSync(join(this.opts.dir, "server.properties"), propertiesFile({
      "server-port": SERVER_PORT, "server-ip": "127.0.0.1", "online-mode": false, "enable-rcon": true, "rcon.port": RCON_PORT, "rcon.password": this.rconPassword,
      "broadcast-rcon-to-ops": false, "level-name": "world", "level-seed": this.opts.seed, "level-type": "minecraft:flat", "generator-settings": FLAT_LAYERS,
      "generate-structures": false, difficulty: "peaceful", "spawn-monsters": false, "spawn-animals": false, "spawn-npcs": false, "spawn-protection": 0,
      "view-distance": 6, "simulation-distance": 6, "max-players": 4, motd: "blockhead eval", "sync-chunk-writes": false, "enable-command-block": false,
      "allow-flight": true, "max-world-size": 29999984, "white-list": false, "enforce-secure-profile": false, "log-ips": false,
    }));
    const out = createWriteStream(join(this.opts.dir, "server.out"));
    const child = spawn("java", ["-Xms1G", "-Xmx2G", `-DbundlerRepoDir=${this.opts.bundlerDir}`, "-jar", this.opts.jar, "--nogui"], { cwd: this.opts.dir, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    trackChild(child);
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    const ready = new Promise<void>((resolve, reject) => {
      let text = "";
      const onData = (chunk: Buffer): void => {
        text = (text + chunk.toString()).slice(-4000);
        // RCON starts listening just after "Done (...)!".
        if (/RCON running on/.test(text)) { child.stdout?.off("data", onData); resolve(); }
      };
      child.stdout?.on("data", onData);
      child.once("exit", (code) => reject(new Error(`server exited during startup (code ${code}); see ${join(this.opts.dir, "server.out")}`)));
    });
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("server did not start within 180s")), 180_000).unref());
    const startedAt = Date.now();
    await Promise.race([ready, timeout]);
    this.opts.log(`server up in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    const rcon = new Rcon("127.0.0.1", RCON_PORT, this.rconPassword);
    await rcon.connect();
    this.rcon = rcon;
  }

  async command(text: string): Promise<string> {
    if (this.rcon === null) throw new Error("server not started");
    return this.rcon.command(text);
  }

  /** The server's own log so far (for diagnostics). */
  tail(lines = 40): string {
    try { return readFileSync(join(this.opts.dir, "server.out"), "utf8").split("\n").slice(-lines).join("\n"); } catch { return ""; }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (child === null) return;
    const exited = new Promise<void>((resolve) => { if (child.exitCode !== null) resolve(); else child.once("exit", () => resolve()); });
    try { await this.rcon?.command("stop"); } catch { /* connection drops as it stops */ }
    this.rcon?.close();
    this.rcon = null;
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    await exited;
    clearTimeout(timer);
    this.child = null;
  }
}

function propertiesFile(values: Record<string, string | number | boolean>): string {
  // Java properties: escape ':' and '=' and backslashes in values.
  const escape = (value: string): string => value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/=/g, "\\=");
  return `${Object.entries(values).map(([key, value]) => `${key}=${escape(String(value))}`).join("\n")}\n`;
}

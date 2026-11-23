import { Socket } from "node:net";

/**
 * Minimal Source RCON client (the protocol vanilla `enable-rcon` speaks).
 * A packet is: int32 length, int32 request id, int32 type, ASCII body, two
 * NULs. Type 3 authenticates, type 2 runs a command; replies reuse the id.
 * Commands are serialized: one in flight at a time, which is all the
 * harness needs and keeps reply matching trivial.
 */

const AUTH = 3;
const EXEC = 2;

export function encodePacket(id: number, type: number, body: string): Buffer {
  const payload = Buffer.from(body, "utf8");
  const packet = Buffer.alloc(14 + payload.length);
  packet.writeInt32LE(10 + payload.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  payload.copy(packet, 12);
  return packet;
}

/** Split complete packets off the front of `buffer`; returns them and the unconsumed rest. */
export function decodePackets(buffer: Buffer): { packets: Array<{ id: number; type: number; body: string }>; rest: Buffer } {
  const packets: Array<{ id: number; type: number; body: string }> = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readInt32LE(offset);
    if (buffer.length - offset - 4 < length) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const body = buffer.toString("utf8", offset + 12, offset + 4 + length - 2);
    packets.push({ id, type, body });
    offset += 4 + length;
  }
  return { packets, rest: buffer.subarray(offset) };
}

export class Rcon {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending: { id: number; auth: boolean; resolve: (body: string) => void; reject: (error: Error) => void } | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: string, private readonly port: number, private readonly password: string, private readonly timeoutMs = 15_000) {}

  async connect(): Promise<void> {
    const socket = new Socket();
    this.socket = socket;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("rcon connection closed")));
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
      socket.connect(this.port, this.host);
    });
    const accepted = await this.request(this.nextId++, AUTH, this.password, true);
    if (accepted !== "ok") throw new Error("rcon authentication failed");
  }

  /** Run one console command and return its reply text. */
  command(text: string): Promise<string> {
    const run = this.chain.then(() => this.request(this.nextId++, EXEC, text, false));
    this.chain = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
  }

  private request(id: number, type: number, body: string, auth: boolean): Promise<string> {
    const socket = this.socket;
    if (socket === null) return Promise.reject(new Error("rcon not connected"));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending = null; reject(new Error(`rcon timed out: ${body.slice(0, 80)}`)); }, this.timeoutMs);
      this.pending = {
        id,
        auth,
        resolve: (reply) => { clearTimeout(timer); resolve(reply); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      socket.write(encodePacket(id, type, body));
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const { packets, rest } = decodePackets(this.buffer);
    this.buffer = rest;
    for (const packet of packets) {
      const pending = this.pending;
      if (pending === null) continue;
      if (pending.auth) {
        // The auth reply is type 2 carrying the request id, or id -1 on a
        // bad password; an empty type-0 packet may precede it.
        if (packet.type !== EXEC) continue;
        this.pending = null;
        pending.resolve(packet.id === pending.id ? "ok" : "denied");
        continue;
      }
      if (packet.id !== pending.id) continue;
      this.pending = null;
      pending.resolve(packet.body);
    }
  }

  private fail(error: Error): void {
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }
}

// --- reply parsers (recorded vanilla 1.21.4 replies; see rcon.test.ts) ---

/** `CobbleBob has the following entity data: [12.5d, -30.0d, 3.25d]` */
export function parsePosition(reply: string): { x: number; y: number; z: number } | null {
  const match = /entity data: \[(-?[\d.E-]+)d, (-?[\d.E-]+)d, (-?[\d.E-]+)d\]/.exec(reply);
  if (match === null) return null;
  return { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };
}

/**
 * `clear <player> <item> 0` counts without clearing:
 * `Found 5 matching item(s) on player CobbleBob` / `No items were found on player CobbleBob`.
 */
export function parseItemCount(reply: string): number | null {
  if (/^No items were found/.test(reply)) return 0;
  const match = /^Found (\d+) matching item/.exec(reply);
  return match === null ? null : Number(match[1]);
}

/** `execute if ...` replies `Test passed` (optionally `, count: N`) or `Test failed`. */
export function parseTest(reply: string): boolean | null {
  if (/^Test passed/.test(reply)) return true;
  if (/^Test failed/.test(reply)) return false;
  return null;
}

/** `scoreboard players get CobbleBob evalDeaths` -> `CobbleBob has 2 [evalDeaths]`; unset -> `Can't get value ...`. */
export function parseScore(reply: string): number | null {
  const match = /has (-?\d+) \[/.exec(reply);
  if (match !== null) return Number(match[1]);
  return /Can't get value|none is set/.test(reply) ? 0 : null;
}

/** Vanilla error replies all share these shapes; a setup command answering one fails the attempt. */
export function isErrorReply(reply: string): boolean {
  return /<--\[HERE\]|^Unknown |^Incorrect argument|^Invalid |^Could not |^That position is not loaded|^No (entity|player) was found|^Expected |^Unknown or incomplete|out of the world|^Too many /.test(reply);
}

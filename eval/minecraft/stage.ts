import mineflayer from "mineflayer";
import { isErrorReply, parsePosition } from "./rcon.js";
import type { RelVec } from "./spec.js";

/**
 * Put the bot's player where the scenario wants it before the agent logs
 * in. A throwaway client logs in as the bot's name, the server teleports it
 * and sets its inventory, health, hunger and respawn point, and the client
 * quits; the server saves that player data, so the real agent then logs in
 * already standing at the spawn with the kit. (Teleporting the agent after
 * it logged in would race the goal task, which starts on spawn.)
 */

export interface StageOptions {
  host: string;
  port: number;
  username: string;
  spawn: RelVec;
  yaw: number;
  inventory: Array<{ item: string; count: number }>;
  equipment: Partial<Record<"head" | "chest" | "legs" | "feet" | "mainhand" | "offhand", string>>;
  command(text: string): Promise<string>;
}

const SLOT: Record<string, string> = { head: "armor.head", chest: "armor.chest", legs: "armor.legs", feet: "armor.feet", mainhand: "weapon.mainhand", offhand: "weapon.offhand" };

export async function stagePlayer(options: StageOptions): Promise<void> {
  const bot = mineflayer.createBot({ host: options.host, port: options.port, username: options.username, auth: "offline", version: "1.21.4", hideErrors: true });
  const ended = new Promise<void>((resolve) => bot.once("end", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("staging client did not spawn within 30s")), 30_000);
      bot.once("spawn", () => { clearTimeout(timer); resolve(); });
      bot.once("kicked", (reason) => { clearTimeout(timer); reject(new Error(`staging client kicked: ${String(reason)}`)); });
      bot.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    const name = options.username;
    const { x, y, z } = options.spawn;
    const run = async (text: string): Promise<void> => {
      const reply = await options.command(text);
      if (isErrorReply(reply)) throw new Error(`staging command failed: ${text} -> ${reply}`);
    };
    await run(`gamemode survival ${name}`);
    await run(`clear ${name}`);
    await run(`effect clear ${name}`).catch(() => undefined); // "No effect to remove" is fine
    await run(`tp ${name} ${x + 0.5} ${y} ${z + 0.5} ${options.yaw} 0`);
    await run(`spawnpoint ${name} ${x} ${y} ${z}`);
    for (const stack of options.inventory) await run(`give ${name} minecraft:${stack.item} ${stack.count}`);
    for (const [slot, item] of Object.entries(options.equipment)) if (item !== undefined) await run(`item replace entity ${name} ${SLOT[slot]} with minecraft:${item}`);
    await run(`effect give ${name} minecraft:instant_health 1 10 true`);
    await run(`effect give ${name} minecraft:saturation 1 20 true`);
    // Wait until the server has the player at the spawn (the teleport is applied on the next tick).
    const deadline = Date.now() + 10_000;
    for (;;) {
      const pos = parsePosition(await options.command(`data get entity ${name} Pos`));
      if (pos !== null && Math.abs(pos.x - (x + 0.5)) < 0.6 && Math.abs(pos.z - (z + 0.5)) < 0.6 && Math.abs(pos.y - y) < 1.5) break;
      if (Date.now() > deadline) throw new Error(`staging teleport did not land (at ${JSON.stringify(pos)})`);
      await sleep(200);
    }
    await sleep(500);
  } finally {
    try { bot.quit("staged"); } catch { /* already gone */ }
    await Promise.race([ended, sleep(5_000)]);
  }
  // The player file is written as the player leaves; wait until the server lists them gone.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const list = await options.command("list");
    if (!new RegExp(`\\b${options.username}\\b`).test(list.split(":").slice(1).join(":"))) break;
    await sleep(200);
  }
  await sleep(500);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

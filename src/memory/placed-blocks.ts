import type { AppDatabase } from "./database.js";

export interface BlockCell { x: number; y: number; z: number }

/**
 * The bot's own blocks: every cell it placed a block in through the
 * placement primitive, until it breaks that block again. Inside the
 * protected home region the policy lets the bot dig a block recorded here
 * (owner decision 2026-12-08), so the protection keeps the owner's
 * structures safe without walling the bot in with its own.
 */
export class PlacedBlocksRepository {
  constructor(private readonly db: AppDatabase) {}

  record(worldId: number, dimension: string, cell: BlockCell, blockName: string, at = new Date()): void {
    this.db.sql.prepare(
      `INSERT INTO placed_blocks (world_id, dimension, x, y, z, block_name, placed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(world_id, dimension, x, y, z) DO UPDATE SET block_name = excluded.block_name, placed_at = excluded.placed_at`,
    ).run(worldId, dimension, cell.x, cell.y, cell.z, blockName, at.toISOString());
  }

  forget(worldId: number, dimension: string, cell: BlockCell): void {
    this.db.sql.prepare("DELETE FROM placed_blocks WHERE world_id = ? AND dimension = ? AND x = ? AND y = ? AND z = ?")
      .run(worldId, dimension, cell.x, cell.y, cell.z);
  }

  /** True when the bot placed the block now standing at `cell` (`blockName`). */
  placedHere(worldId: number, dimension: string, cell: BlockCell, blockName: string): boolean {
    const row = this.db.sql.prepare("SELECT block_name FROM placed_blocks WHERE world_id = ? AND dimension = ? AND x = ? AND y = ? AND z = ?")
      .get(worldId, dimension, cell.x, cell.y, cell.z) as { block_name: string } | undefined;
    return row !== undefined && sameBlock(row.block_name, blockName);
  }
}

/**
 * The placed item's name against the block standing there now: a torch
 * placed on a wall becomes a wall_torch. Any other block in the cell means
 * the bot's block is gone and something else took its place.
 */
export function sameBlock(placed: string, current: string): boolean {
  const a = placed.replace(/^minecraft:/, "");
  const b = current.replace(/^minecraft:/, "");
  return a === b || b === a.replace(/torch$/, "wall_torch");
}

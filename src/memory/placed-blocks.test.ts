import assert from "node:assert/strict";
import { test } from "node:test";
import { AppDatabase } from "./database.js";
import { MIGRATIONS } from "./migrations.js";
import { PlacedBlocksRepository, sameBlock } from "./placed-blocks.js";

test("the ledger remembers the bot's blocks per cell until they are broken", () => {
  const db = new AppDatabase(":memory:");
  try {
    db.runMigrations(MIGRATIONS);
    const worldId = Number(db.sql.prepare("INSERT INTO worlds (server_key, world_key, created_at) VALUES ('s', 'w', '2026-12-08')").run().lastInsertRowid);
    const ledger = new PlacedBlocksRepository(db);
    const cell = { x: 22, y: 66, z: -43 };
    ledger.record(worldId, "overworld", cell, "cobblestone");
    assert.equal(ledger.placedHere(worldId, "overworld", cell, "cobblestone"), true);
    assert.equal(ledger.placedHere(worldId, "overworld", cell, "oak_planks"), false, "another block took its place");
    assert.equal(ledger.placedHere(worldId, "the_nether", cell, "cobblestone"), false);
    ledger.record(worldId, "overworld", cell, "oak_planks");
    assert.equal(ledger.placedHere(worldId, "overworld", cell, "oak_planks"), true, "a later placement replaces the record");
    ledger.forget(worldId, "overworld", cell);
    assert.equal(ledger.placedHere(worldId, "overworld", cell, "oak_planks"), false);
  } finally { db.close(); }
});

test("a torch placed on a wall is the same block as the wall torch standing there", () => {
  assert.equal(sameBlock("torch", "wall_torch"), true);
  assert.equal(sameBlock("minecraft:cobblestone", "cobblestone"), true);
  assert.equal(sameBlock("cobblestone", "stone"), false);
});

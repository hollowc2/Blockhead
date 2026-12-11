import assert from "node:assert/strict";
import { test } from "node:test";
import { atGuardedSite } from "./death-recovery.js";

test("a guarded death site is left when the bot is already in it, waited out from afar", () => {
  // Deaths 533, 534 (2026-12-10): a resumed recovery waited in the cave at
  // -35,3,-88 among skeletons and a creeper.
  const site = { x: -35.5, y: 3, z: -88.3 };
  assert.equal(atGuardedSite({ x: -34, y: 3, z: -91 }, site), true);
  assert.equal(atGuardedSite({ x: 24, y: 66, z: -43 }, site), false, "from home it waits");
  assert.equal(atGuardedSite({ x: -35, y: 40, z: -88 }, site), false, "far above it waits");
  assert.equal(atGuardedSite(null, site), false);
});

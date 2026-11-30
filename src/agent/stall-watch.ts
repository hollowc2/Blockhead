/**
 * Stall watch: a bot that has not moved for a long time while connected is
 * stuck, usually on a stale client world. 2026-11-29 14:00 to 11-30 08:00
 * CobbleBob stood 2 blocks from home failing every trip home and every night
 * shelter, 27 times an hour; a timeout reconnect at 08:00 refreshed the
 * chunks and the same position counted as home at once. Reconnecting is the
 * resync: mineflayer cannot ask the server to resend chunks.
 */

/** Long enough that a night in a shelter (about 7 minutes) never counts. */
const STALL_WINDOW_MS = 45 * 60_000;
/** Moving less than this from the anchor is standing still. */
const STALL_RADIUS = 4;
/** At most one resync this often, so a bot stuck for real is not kicked forever. */
const MIN_RESYNC_INTERVAL_MS = 2 * 60 * 60_000;

export interface StallPoint {
  x: number;
  y: number;
  z: number;
}

export class StallWatch {
  private anchor: (StallPoint & { at: number }) | null = null;
  private lastResyncAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly windowMs = STALL_WINDOW_MS,
    private readonly radius = STALL_RADIUS,
    private readonly minIntervalMs = MIN_RESYNC_INTERVAL_MS,
  ) {}

  /** Forget the anchor (a fresh session, or a reason to ignore the stillness). */
  reset(): void {
    this.anchor = null;
  }

  /**
   * Record the bot's position at `now`; true when it has stayed within the
   * radius for the whole window and a resync is due. Null (not spawned)
   * resets the anchor.
   */
  check(now: number, position: StallPoint | null): boolean {
    if (position === null) {
      this.anchor = null;
      return false;
    }
    const anchor = this.anchor;
    if (anchor === null || Math.hypot(position.x - anchor.x, position.y - anchor.y, position.z - anchor.z) > this.radius) {
      this.anchor = { x: position.x, y: position.y, z: position.z, at: now };
      return false;
    }
    if (now - anchor.at < this.windowMs || now - this.lastResyncAt < this.minIntervalMs) return false;
    this.lastResyncAt = now;
    this.anchor = null;
    return true;
  }
}

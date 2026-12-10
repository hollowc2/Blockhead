/**
 * Places the bot recently died or was overrun, avoided for a while. After
 * losing its iron kit on 2026-12-09 the bot died ten times in three hours,
 * most of them by walking errands back into the same few places: a cave of
 * zombies, a witch and endermen under 40-46,45-52,0-7, a pillager patrol at
 * 39,69,1, skeletons in the shade at 53,58,-75. Routes pay extra to cross a
 * zone, and errands skip targets inside one.
 */

export interface DangerZone {
  x: number;
  y: number;
  z: number;
  radius: number;
  /** Epoch ms after which the zone lapses. */
  until: number;
  reason: string;
}

/**
 * A death marks its site this long. An hour was too short: the caves east
 * of home stayed full of skeletons, zombies and endermen, and the dusk trip
 * home crossed them two hours after the deaths there had lapsed
 * (2026-12-09 18:30).
 */
export const DEATH_ZONE_MS = 3 * 60 * 60_000;
export const DEATH_ZONE_RADIUS = 16;
/** Being overrun marks the spot for a shorter while. */
export const CROWD_ZONE_MS = 60 * 60_000;
export const CROWD_ZONE_RADIUS = 16;
/** Extra path cost per step inside a zone: a detour of this many blocks is preferred. */
const STEP_PENALTY = 20;
const MAX_ZONES = 32;

export class DangerZones {
  private zones: DangerZone[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  add(point: { x: number; y: number; z: number }, reason: string, ttlMs: number, radius: number): void {
    const now = this.now();
    this.zones = this.zones.filter((zone) => zone.until > now);
    this.zones.push({ x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z), radius, until: now + ttlMs, reason });
    if (this.zones.length > MAX_ZONES) this.zones.shift();
  }

  active(): readonly DangerZone[] {
    const now = this.now();
    return this.zones.filter((zone) => zone.until > now);
  }

  /** The zone containing `point`, or null. Horizontal distance; a cave below counts. */
  at(point: { x: number; y: number; z: number }): DangerZone | null {
    const now = this.now();
    for (const zone of this.zones) {
      if (zone.until > now && Math.hypot(point.x - zone.x, point.z - zone.z) <= zone.radius) return zone;
    }
    return null;
  }

  /** Path cost added for stepping onto `point`. */
  stepPenalty(point: { x: number; y: number; z: number }): number {
    return this.zones.length > 0 && this.at(point) !== null ? STEP_PENALTY : 0;
  }

  clear(): void {
    this.zones = [];
  }
}

/** The bot's zones (one bot per process). */
export const dangerZones = new DangerZones();

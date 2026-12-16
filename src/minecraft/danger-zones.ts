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
/**
 * A death to an archer or a patrol marks a wider circle: pillagers shoot
 * from 16 blocks and their patrol wanders. Respawned and sent 40 blocks
 * east for logs, the bot walked back into the patrol that had shot it four
 * minutes earlier, 22 blocks from that death (deaths 682, 683, 2026-12-15);
 * pillagers have killed it 47 times in five days.
 */
export const RANGED_DEATH_ZONE_RADIUS = 32;
const RANGED_KILLERS: ReadonlySet<string> = new Set(["pillager", "vindicator", "evoker", "ravager", "skeleton", "stray", "bogged", "witch"]);

/** Home stays this far outside a widened zone: errands skip targets in one. */
const HOME_ZONE_MARGIN = 8;

/**
 * The danger-zone radius a death to `killer` at `at` marks. A widened circle
 * stops short of home, never below the plain radius: one over home would
 * have closed the farm and every tree around it for three hours.
 */
export function deathZoneRadius(killer: string | null | undefined, at?: { x: number; z: number }, home?: { x: number; z: number } | null): number {
  if (killer == null || !RANGED_KILLERS.has(killer)) return DEATH_ZONE_RADIUS;
  if (at === undefined || home == null) return RANGED_DEATH_ZONE_RADIUS;
  const fromHome = Math.hypot(at.x - home.x, at.z - home.z);
  return Math.max(DEATH_ZONE_RADIUS, Math.min(RANGED_DEATH_ZONE_RADIUS, Math.floor(fromHome - HOME_ZONE_MARGIN)));
}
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
      if (zone.until > now && inZone(zone, point)) return zone;
    }
    return null;
  }

  /**
   * Path cost added for stepping onto `point`. A zone holding either end of
   * the route (`ends`) costs nothing: with home inside one, every step home
   * paid the penalty, the search ran out of time 6 blocks from the door, and
   * the bot was locked out for hours ("entrance needs repair", 78 times on
   * 2026-12-10 after a death in a cave under home). Zones are for crossing.
   */
  stepPenalty(point: { x: number; y: number; z: number }, ends: readonly { x: number; z: number }[] = []): number {
    if (this.zones.length === 0) return 0;
    const now = this.now();
    for (const zone of this.zones) {
      if (zone.until <= now || !inZone(zone, point)) continue;
      if (ends.some((end) => inZone(zone, end))) continue;
      return STEP_PENALTY;
    }
    return 0;
  }

  clear(): void {
    this.zones = [];
  }
}

function inZone(zone: DangerZone, point: { x: number; z: number } | null | undefined): boolean {
  if (point === null || point === undefined || typeof point.x !== "number" || typeof point.z !== "number") return false;
  return Math.hypot(point.x - zone.x, point.z - zone.z) <= zone.radius;
}

/** The bot's zones (one bot per process). */
export const dangerZones = new DangerZones();

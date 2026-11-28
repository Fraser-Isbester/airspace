/**
 * Where each aircraft has been since the traffic layer was switched on. The feed only gives current positions
 * (the community networks keep their flight-history hosts for people using their own maps), so the trail is what this page has seen.
 */
import type { JoinedFeature } from '../types';

export interface TrailPoint {
  lon: number;
  lat: number;
  altFt: number;
  tMs: number;
}

/** About an hour at one position every 10 seconds. */
export const TRAIL_MAX_POINTS = 360;
/** An aircraft not seen for this long is forgotten. */
export const TRAIL_FORGET_MS = 10 * 60_000;

export const hexOf = (f: { properties: { attrs?: Record<string, string | number> } }): string | undefined => {
  const h = f.properties.attrs?.hex;
  return h === undefined ? undefined : String(h);
};

export interface TrailStore {
  /** Adds the current position of every aircraft; a position that has not moved is not repeated. */
  record(features: readonly JoinedFeature[], nowMs: number): void;
  get(hex: string): readonly TrailPoint[];
  size(): number;
}

export function createTrailStore(): TrailStore {
  const trails = new Map<string, TrailPoint[]>();
  return {
    record(features, nowMs) {
      for (const f of features) {
        const hex = hexOf(f);
        if (!hex || f.geometry?.type !== 'Point') continue;
        const [lon, lat] = f.geometry.coordinates;
        const altFt = Number(f.properties.attrs?.altFt ?? 0);
        let t = trails.get(hex);
        if (!t) trails.set(hex, (t = []));
        const last = t[t.length - 1];
        if (last && last.lon === lon && last.lat === lat && last.altFt === altFt) {
          last.tMs = nowMs;
          continue;
        }
        t.push({ lon, lat, altFt, tMs: nowMs });
        if (t.length > TRAIL_MAX_POINTS) t.splice(0, t.length - TRAIL_MAX_POINTS);
      }
      for (const [hex, t] of trails) if (nowMs - t[t.length - 1].tMs > TRAIL_FORGET_MS) trails.delete(hex);
    },
    get: (hex) => trails.get(hex) ?? [],
    size: () => trails.size,
  };
}

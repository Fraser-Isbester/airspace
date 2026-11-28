/**
 * Web Mercator math used by the scene, the renderers and tests. Complete (W0).
 * W6's scene/projection.ts re-exports and extends this; renderers (W7, W8) and
 * tests import it directly so they never wait for W6.
 *
 * - Mercator metres are EPSG:3857 (x east, y north), but longitude is NOT wrapped:
 *   D9 unwrapped longitudes (Guam about -216) continue past -WORLD_HALF.
 * - The world frame is Mercator metres minus an origin, to keep float32 precision.
 * - Tile (z, x, y) is the XYZ scheme (y = 0 at the north). x may be outside
 *   [0, 2^z) for the unwrapped range; use `wrapTileX` for the URL.
 */
import { unwrapLon } from './geo';

export const EARTH_RADIUS_M = 6378137;
export const WORLD_HALF_M = Math.PI * EARTH_RADIUS_M;
export const FT_TO_M = 0.3048;
export const MAX_MERCATOR_LAT = 85.0511287798;

export function lonLatToMercator(lon: number, lat: number): [number, number] {
  const l = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const x = (EARTH_RADIUS_M * unwrapLon(lon) * Math.PI) / 180;
  const y = EARTH_RADIUS_M * Math.log(Math.tan(Math.PI / 4 + (l * Math.PI) / 360));
  return [x, y];
}

export function mercatorToLonLat(x: number, y: number): [number, number] {
  const lon = (x / EARTH_RADIUS_M) * (180 / Math.PI);
  const lat = (2 * Math.atan(Math.exp(y / EARTH_RADIUS_M)) - Math.PI / 2) * (180 / Math.PI);
  return [lon, lat];
}

/** Scene origin; near 39N 98W per PLAN section 6. */
export const DEFAULT_ORIGIN = { lon: -98, lat: 39 } as const;

export interface WorldFrame {
  originX: number;
  originY: number;
}

export function createFrame(origin: { lon: number; lat: number } = DEFAULT_ORIGIN): WorldFrame {
  const [originX, originY] = lonLatToMercator(origin.lon, origin.lat);
  return { originX, originY };
}

export function toWorld(frame: WorldFrame, lon: number, lat: number): [number, number] {
  const [x, y] = lonLatToMercator(lon, lat);
  return [x - frame.originX, y - frame.originY];
}

export function fromWorld(frame: WorldFrame, x: number, y: number): [number, number] {
  return mercatorToLonLat(x + frame.originX, y + frame.originY);
}

/**
 * Feet above the reference to world z (PLAN section 6): metres times the user's
 * exaggeration, times 1/cos(lat) so a volume keeps its true proportions despite
 * Mercator's horizontal stretch. `lat` is the feature centroid's latitude.
 */
export function altitudeToZ(ft: number, lat: number, exaggeration: number): number {
  return (ft * FT_TO_M * exaggeration) / Math.cos((Math.min(Math.abs(lat), MAX_MERCATOR_LAT) * Math.PI) / 180);
}

export interface MercatorBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** EPSG:3857 bounds of tile (z, x, y); drives the WMS `{bbox}` template and tile placement. */
export function tileBoundsMercator(z: number, x: number, y: number): MercatorBounds {
  const size = (2 * WORLD_HALF_M) / 2 ** z;
  const minX = -WORLD_HALF_M + x * size;
  const maxY = WORLD_HALF_M - y * size;
  return { minX, maxX: minX + size, minY: maxY - size, maxY };
}

/** Tile x for the service URL: folds the unwrapped range back into [0, 2^z). */
export function wrapTileX(z: number, x: number): number {
  const n = 2 ** z;
  return ((x % n) + n) % n;
}

/** Fractional tile coordinates of a lon/lat (x unwrapped, may be negative). */
export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
  const [mx, my] = lonLatToMercator(lon, lat);
  const n = 2 ** z;
  return { x: ((mx + WORLD_HALF_M) / (2 * WORLD_HALF_M)) * n, y: ((WORLD_HALF_M - my) / (2 * WORLD_HALF_M)) * n };
}

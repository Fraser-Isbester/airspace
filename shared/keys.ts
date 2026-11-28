/** Join keys that two packages must compute identically. Complete (W0). */

/**
 * Normalizes a special-use airspace name so ArcGIS and the SUA schedule feed agree.
 *   ArcGIS "R-5303A"  / schedule type R name "5303A"  -> "R5303A"
 *   ArcGIS "W-72A"    / schedule type W name "72A"     -> "W72A"
 *   ArcGIS "P-67"     / schedule type P name "P67"     -> "P67"
 *   "KINGSVILLE 1 MOA" (both)                          -> "KINGSVILLE 1 MOA"
 * `scheduleType` is the schedule feed's `airspace_type` (R, W, P, M, A, N, O ...); pass it only for schedule rows.
 */
export function suaJoinKey(name: string, scheduleType?: string): string {
  const n = name.toUpperCase().replace(/\s+/g, ' ').trim();
  const prefixed = /^([RWPA])-?(\d+[A-Z]*)$/.exec(n);
  if (prefixed) return prefixed[1] + prefixed[2];
  if (scheduleType && /^[RWP]$/.test(scheduleType) && /^\d+[A-Z]*$/.test(n)) return scheduleType + n;
  return n;
}

/** "tfr/detail/6/9880" style keys: notam ids contain a slash that becomes "_" in the upstream file name. */
export function notamIdToFileKey(notamId: string): string {
  return notamId.replace('/', '_');
}
export function fileKeyToNotamId(key: string): string {
  return key.replace('_', '/');
}

/**
 * Parses a tiled piece id "<prefix>/<lat>/<lon>" whose lat/lon are the tile's SW corner
 * and multiples of `deg` (see PieceRef.tileDeg). Returns null for any other shape,
 * so a bogus id can never become an upstream query.
 */
export function parseTileId(pieceId: string, prefix: string, deg: number): { lat: number; lon: number } | null {
  const m = new RegExp(`^${prefix}/(-?\\d{1,3})/(-?\\d{1,3})$`).exec(pieceId);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (lat % deg !== 0 || lon % deg !== 0 || !touchesUs(lat, lon, deg)) return null;
  return { lat, lon };
}

/** [south, north, west, east] boxes around US territory, longitudes unwrapped per D9 (lon > 20 becomes lon - 360). */
const US_BOXES: readonly (readonly [number, number, number, number])[] = [
  [24, 50, -125, -66], // CONUS
  [51, 72, -190, -129], // Alaska and the Aleutians
  [18, 23, -161, -154], // Hawaii
  [17, 19, -68, -64], // Puerto Rico, USVI
  [13, 21, -220, -213], // Guam and the Marianas
  [-15, -13, -172, -169], // American Samoa
];

/** A tile id is only valid when its tile overlaps US territory: an unauthenticated client cannot mint arbitrary pieces. */
function touchesUs(lat: number, lon: number, deg: number): boolean {
  return US_BOXES.some(([s, n, w, e]) => lat + deg > s && lat <= n && lon + deg > w && lon <= e);
}

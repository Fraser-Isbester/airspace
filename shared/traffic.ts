/**
 * Which live-traffic piece covers a view. Shared by the data client (which asks) and the Worker (which checks).
 *
 * One view = one piece = one upstream request: a circle around the map centre. The centre is snapped to a grid and
 * the radius to a few sizes, so viewers of the same area share a piece and the number of distinct pieces is bounded.
 *
 *   traffic/<lat8>/<lon8>/<radius nm>      lat8, lon8: centre in eighths of a degree (lon unwrapped, D9)
 */
export const TRAFFIC_RADII_NM = [30, 60, 120, 250] as const;
/** Grid step of the centre, in eighths of a degree, per radius. */
const STEP8: Record<number, number> = { 30: 1, 60: 2, 120: 4, 250: 8 };
/** The circle is this much larger than the view, to cover the snapped centre and aircraft about to enter. */
const MARGIN = 1.4;

export interface TrafficCircle {
  lat8: number;
  lon8: number;
  radiusNm: number;
}

/** Radius in nm from the map centre to a corner of the canvas, looking straight down. */
export function viewRadiusNm(lat: number, zoom: number, widthPx: number, heightPx: number): number {
  const metresPerPx = (156543.034 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  return ((Math.hypot(widthPx, heightPx) / 2) * metresPerPx) / 1852;
}

export function trafficCircleFor(lat: number, lon: number, zoom: number, widthPx: number, heightPx: number): TrafficCircle {
  const want = viewRadiusNm(lat, zoom, widthPx, heightPx) * MARGIN;
  const radiusNm = TRAFFIC_RADII_NM.find((r) => r >= want) ?? 250;
  const step = STEP8[radiusNm];
  const snap = (deg: number): number => Math.round((deg * 8) / step) * step;
  return { lat8: snap(lat), lon8: snap(lon), radiusNm };
}

export const trafficPieceKey = (c: TrafficCircle): string => `${c.lat8}/${c.lon8}/${c.radiusNm}`;

/** Parses "traffic/<lat8>/<lon8>/<r>"; null unless it is a circle `trafficCircleFor` could have produced. */
export function parseTrafficPiece(pieceId: string): TrafficCircle | null {
  const m = /^traffic\/(-?\d+)\/(-?\d+)\/(\d+)$/.exec(pieceId);
  if (!m) return null;
  const c = { lat8: Number(m[1]), lon8: Number(m[2]), radiusNm: Number(m[3]) };
  const step = STEP8[c.radiusNm];
  if (!step || c.lat8 % step !== 0 || c.lon8 % step !== 0) return null;
  if (Math.abs(c.lat8) > 85 * 8 || c.lon8 < -340 * 8 || c.lon8 > 20 * 8) return null;
  return c;
}

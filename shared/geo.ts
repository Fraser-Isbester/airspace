/** Geometry helpers shared by Worker sources and the browser. Complete (W0); packages only import. */
import type { FeatureGeometry } from './contract';

/** D9: one continuous longitude range, so Alaska, the Aleutians, Guam and Hawaii stay contiguous with CONUS. */
export function unwrapLon(lon: number): number {
  return lon > 20 ? lon - 360 : lon;
}

type Coords = number | Coords[];

function mapCoords(c: Coords): Coords {
  if (typeof c === 'number') return c;
  if (c.length >= 2 && typeof c[0] === 'number') {
    const [lon, lat, ...rest] = c as number[];
    return [unwrapLon(lon), lat, ...rest];
  }
  return c.map(mapCoords);
}

/** Returns a copy of the geometry with every longitude unwrapped (D9). */
export function unwrapGeometry<G extends FeatureGeometry | null>(g: G): G {
  if (!g) return g;
  return { ...g, coordinates: mapCoords(g.coordinates as Coords) } as G;
}

/**
 * Parses the coordinate spellings found upstream into signed decimal degrees:
 *   "51-53-00.8980N"   ArcGIS airport/fix LATITUDE/LONGITUDE (DD-MM-SS.s + hemisphere)
 *   "31.12083333N"     XNOTAM geoLat, and "097.62972222W" geoLong
 * Returns null when the text matches neither.
 */
export function parseCoord(text: string | null | undefined): number | null {
  if (!text) return null;
  const s = text.trim().toUpperCase();
  const hemi = /[NSEW]$/.exec(s)?.[0];
  if (!hemi) return null;
  const body = s.slice(0, -1);
  let v: number;
  const dms = /^(\d{1,3})-(\d{1,2})-(\d{1,2}(?:\.\d+)?)$/.exec(body);
  if (dms) v = Number(dms[1]) + Number(dms[2]) / 60 + Number(dms[3]) / 3600;
  else if (/^\d{1,3}(?:\.\d+)?$/.test(body)) v = Number(body);
  else return null;
  return hemi === 'S' || hemi === 'W' ? -v : v;
}

/** Great-circle destination point; used for circles (XNOTAM CIR) and point+radius (PJA). Radius in nautical miles. */
export function destinationPoint(lon: number, lat: number, bearingDeg: number, distNm: number): [number, number] {
  const R = 3440.065; // earth radius in NM
  const d = distNm / R;
  const b = (bearingDeg * Math.PI) / 180;
  const p1 = (lat * Math.PI) / 180;
  const l1 = (lon * Math.PI) / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  // Not wrapped to [-180, 180): callers feed this into unwrapped (D9) geometry, so Guam stays near -216.
  return [unwrapLon((((l2 * 180) / Math.PI + 540) % 360) - 180), (p2 * 180) / Math.PI];
}

/** A closed ring approximating a circle (counter-clockwise), `steps` segments. */
export function circleRing(lon: number, lat: number, radiusNm: number, steps = 48): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i < steps; i++) ring.push(destinationPoint(lon, lat, (360 * i) / steps, radiusNm));
  ring.push(ring[0]);
  return ring;
}

/** Bounding box [minLon, minLat, maxLon, maxLat] of any geometry; null for null or empty geometry. */
export function geometryBBox(g: FeatureGeometry | null): [number, number, number, number] | null {
  if (!g) return null;
  let b: [number, number, number, number] | null = null;
  const visit = (c: unknown[]): void => {
    if (typeof c[0] === 'number') {
      const [lon, lat] = c as number[];
      b = b ? [Math.min(b[0], lon), Math.min(b[1], lat), Math.max(b[2], lon), Math.max(b[3], lat)] : [lon, lat, lon, lat];
    } else c.forEach((x) => visit(x as unknown[]));
  };
  visit(g.coordinates as unknown[]);
  return b;
}

/**
 * A polygon whose bounding box exceeds this many square degrees is "state-sized": Class E5 areas like
 * these draw as outline plus a faint floor, never as a full prism (PLAN section 6, detail levels).
 * The Seattle 700 ft E5 fixture (about 3.5) and the multi-state 1,200 ft E5 fixture are both above it.
 */
export const LARGE_POLYGON_BBOX_DEG2 = 3;

export function isLargePolygon(g: FeatureGeometry | null): boolean {
  const b = geometryBBox(g);
  return !!b && (b[2] - b[0]) * (b[3] - b[1]) > LARGE_POLYGON_BBOX_DEG2;
}

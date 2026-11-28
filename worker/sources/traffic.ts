/**
 * Live aircraft positions from adsb.lol, a community ADS-B network that publishes its data under the ODbL.
 * This is the one layer that is NOT a government source; the manifest says so.
 *
 *   traffic/{lat}/{lon}     5 degree tile, SW corner
 *
 * ttl piece: no version probe, reloaded when a request finds it older than `TRAFFIC_INTERVAL_MS`. Nothing loads
 * unless somebody is looking at that tile, and the cron never touches traffic (see `refreshOnCron`).
 *
 * One upstream request per tile: `/v2/point/<lat>/<lon>/<radius nm>` around the tile centre (the API caps the
 * radius at 250 nm, which covers a 5 degree tile at every US latitude), then cut to the tile so that neighbouring
 * tiles never repeat an aircraft.
 */
import type { Feature, PieceBody } from '../../shared/contract';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, UpstreamError } from './http';

export const TRAFFIC_HOST = 'api.adsb.lol';
export const TRAFFIC_TILE_DEG = 5;
export const TRAFFIC_INTERVAL_MS = 10_000;
/** Positions older than this are dropped: a receiver lost the aircraft. */
const MAX_POSITION_AGE_S = 60;
const MAX_RADIUS_NM = 250;

export interface TrafficParams {
  lat: number;
  lon: number;
}

interface RawAircraft {
  hex?: string;
  flight?: string;
  r?: string;
  t?: string;
  lat?: number;
  lon?: number;
  alt_baro?: number | 'ground';
  alt_geom?: number;
  gs?: number;
  track?: number;
  true_heading?: number;
  baro_rate?: number;
  geom_rate?: number;
  squawk?: string;
  category?: string;
  seen_pos?: number;
}

const fin = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Radius in nm that reaches the corners of the tile from its centre, capped at what the API allows. */
export function tileRadiusNm(lat: number): number {
  const half = TRAFFIC_TILE_DEG / 2;
  const widest = Math.cos((Math.min(Math.abs(lat), Math.abs(lat + TRAFFIC_TILE_DEG)) * Math.PI) / 180);
  return Math.min(MAX_RADIUS_NM, Math.ceil(Math.hypot(half * 60, half * 60 * widest) + 5));
}

export function normalizeTraffic(pieceId: string, params: TrafficParams, raw: unknown, now: Date): PieceBody {
  const list = (raw as { ac?: unknown })?.ac;
  if (!Array.isArray(list)) throw new UpstreamError('traffic body has no "ac" array');
  const features: Feature[] = [];
  for (const a of list as RawAircraft[]) {
    const lat = fin(a.lat);
    const rawLon = fin(a.lon);
    if (!a.hex || lat === undefined || rawLon === undefined) continue;
    if ((fin(a.seen_pos) ?? 0) > MAX_POSITION_AGE_S) continue;
    const lon = rawLon > 20 ? rawLon - 360 : rawLon; // D9: longitudes are unwrapped
    if (lat < params.lat || lat >= params.lat + TRAFFIC_TILE_DEG || lon < params.lon || lon >= params.lon + TRAFFIC_TILE_DEG) continue;
    const onGround = a.alt_baro === 'ground';
    const altFt = onGround ? 0 : (fin(a.alt_geom) ?? fin(a.alt_baro as number));
    const callsign = typeof a.flight === 'string' ? a.flight.trim() : '';
    const attrs: Record<string, string | number> = { hex: a.hex, onGround: onGround ? 1 : 0 };
    if (altFt !== undefined) attrs.altFt = Math.round(altFt);
    const track = fin(a.track) ?? fin(a.true_heading);
    if (track !== undefined) attrs.trackDeg = Math.round(track);
    if (fin(a.gs) !== undefined) attrs.groundSpeedKt = Math.round(a.gs!);
    const vs = fin(a.baro_rate) ?? fin(a.geom_rate);
    if (vs !== undefined) attrs.verticalFpm = Math.round(vs);
    if (a.r) attrs.registration = String(a.r).slice(0, 12);
    if (a.squawk) attrs.squawk = String(a.squawk).slice(0, 4);
    if (a.category) attrs.category = String(a.category).slice(0, 2);
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: {
        id: `${pieceId}#${a.hex}`,
        layer: 'traffic',
        ident: (callsign || (a.r ? String(a.r) : a.hex)).slice(0, 12),
        ...(a.t ? { type: String(a.t).slice(0, 8) } : {}),
        attrs,
      },
    });
  }
  const iso = now.toISOString();
  return { piece: pieceId, version: iso, fetchedAt: iso, features };
}

export const trafficSource: PieceSource<TrafficParams> & { refreshOnCron: false } = {
  name: 'traffic',
  host: TRAFFIC_HOST,
  /** Positions are worthless minutes later: only a viewer asking for a tile may load it. */
  refreshOnCron: false,
  match(pieceId) {
    const m = /^traffic\/(-?\d+)\/(-?\d+)$/.exec(pieceId);
    if (!m) return null;
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (lat % TRAFFIC_TILE_DEG !== 0 || lon % TRAFFIC_TILE_DEG !== 0) return null;
    if (lat < -90 || lat > 85 || lon < -340 || lon > 20) return null;
    return { lat, lon };
  },
  checkIntervalMs: () => TRAFFIC_INTERVAL_MS,
  version: async () => null,
  async load(params, ctx: SourceContext) {
    const cLat = params.lat + TRAFFIC_TILE_DEG / 2;
    let cLon = params.lon + TRAFFIC_TILE_DEG / 2;
    if (cLon < -180) cLon += 360; // back to the API's -180..180
    const url = `https://${TRAFFIC_HOST}/v2/point/${cLat}/${cLon}/${tileRadiusNm(params.lat)}`;
    const raw = await fetchJson<unknown>(ctx, url, { signal: AbortSignal.timeout(20_000) });
    return normalizeTraffic(`traffic/${params.lat}/${params.lon}`, params, raw, ctx.now());
  },
};

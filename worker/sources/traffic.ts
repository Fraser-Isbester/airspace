/**
 * Live aircraft positions from adsb.fi, a community ADS-B network with an open, keyless API (1 request a second,
 * non-commercial use). This is the one layer that is NOT a government source; the manifest says so.
 *
 * adsb.lol serves the same format but allows 500 keyless requests a day per address, which Cloudflare's shared
 * egress addresses have always used up: it answered 429 to the deployed Worker from the first request.
 *
 *   traffic/<lat8>/<lon8>/<radius nm>     a circle around a view centre (shared/traffic.ts)
 *
 * ttl piece: no version probe, reloaded when a request finds it older than `TRAFFIC_INTERVAL_MS`. Nothing loads
 * unless somebody is looking at that area, and the cron never touches traffic (see `refreshOnCron`).
 *
 * One upstream request per piece (`/api/v2/lat/<lat>/lon/<lon>/dist/<radius nm>`), and a view asks for exactly one piece.
 * The upstream answers 429 when asked for many areas at once, which is why this is not a grid of tiles.
 */
import type { Feature, PieceBody } from '../../shared/contract';
import { parseTrafficPiece, type TrafficCircle } from '../../shared/traffic';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, UpstreamError } from './http';

export const TRAFFIC_HOST = 'opendata.adsb.fi';
export const TRAFFIC_INTERVAL_MS = 10_000;
/** Positions older than this are dropped: a receiver lost the aircraft. */
const MAX_POSITION_AGE_S = 60;
export type TrafficParams = TrafficCircle;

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

export function normalizeTraffic(pieceId: string, raw: unknown, now: Date): PieceBody {
  // adsb.fi calls the list "aircraft"; other readsb-based feeds call it "ac".
  const body = raw as { aircraft?: unknown; ac?: unknown } | null;
  const list = body?.aircraft ?? body?.ac;
  if (!Array.isArray(list)) throw new UpstreamError('traffic body has no aircraft list');
  const features: Feature[] = [];
  for (const a of list as RawAircraft[]) {
    const lat = fin(a.lat);
    const rawLon = fin(a.lon);
    if (!a.hex || lat === undefined || rawLon === undefined) continue;
    if ((fin(a.seen_pos) ?? 0) > MAX_POSITION_AGE_S) continue;
    const lon = rawLon > 20 ? rawLon - 360 : rawLon; // D9: longitudes are unwrapped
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
  match: (pieceId) => parseTrafficPiece(pieceId),
  checkIntervalMs: () => TRAFFIC_INTERVAL_MS,
  version: async () => null,
  async load(params, ctx: SourceContext) {
    const lat = params.lat8 / 8;
    let lon = params.lon8 / 8;
    if (lon < -180) lon += 360; // back to the API's -180..180
    const url = `https://${TRAFFIC_HOST}/api/v2/lat/${lat}/lon/${lon}/dist/${params.radiusNm}`;
    const raw = await fetchJson<unknown>(ctx, url, { signal: AbortSignal.timeout(20_000) });
    return normalizeTraffic(`traffic/${params.lat8}/${params.lon8}/${params.radiusNm}`, raw, ctx.now());
  },
};

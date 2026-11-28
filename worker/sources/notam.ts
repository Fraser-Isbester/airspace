/**
 * General NOTAMs from the NMS-API, behind a secret flag (D11). Owner: W5.
 *
 *   notam/<lat>/<lon>   2 degree tile, radius query, zoom >= 8, ttl 5 min
 *
 * The source is enabled only when NMS_CLIENT_ID and NMS_CLIENT_SECRET exist; with no secret the
 * registry reports no such piece (404) and the manifest says `notam` is `enabled: false`.
 *
 * UNVERIFIED: the response shape was never seen (401 without credentials). This is written from
 * the FAA briefing and a third-party client: OAuth client credentials at /v1/auth/token, then
 * GET /nmsapi/v1/notams?location_latitude&location_longitude&location_radius, answering
 * `{ data: { geojson: [Feature...] } }` where each feature carries `properties.coreNOTAMData.notam`
 * (id, number, location, classification, effectiveStart/End, minimumFL/maximumFL, text).
 * Parsing therefore looks for the record list and each field in several places, skips what it cannot
 * read, and says what it skipped in `partial`. A body with no recognizable list throws.
 */
import type { Feature, FeatureGeometry, Limit, PieceBody } from '../../shared/contract';
import { circleRing, geometryBBox, unwrapGeometry } from '../../shared/geo';
import { parseTileId } from '../../shared/keys';
import { makeLimit } from '../../shared/limit';
import type { Env } from '../env';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchUpstream, UpstreamError } from './http';

export const NOTAM_HOST = 'api-nms.aim.faa.gov';
export interface NotamParams {
  tile: { lat: number; lon: number; deg: number };
}

const TOKEN_URL = `https://${NOTAM_HOST}/v1/auth/token`;
const NOTAMS_URL = `https://${NOTAM_HOST}/nmsapi/v1/notams`;
const PAGE_SIZE = 1000;
const MAX_PAGES = 5;
/** Corner of a 2 degree tile is at most about 85 NM from its center (at the equator). */
const TILE_RADIUS_NM = 85;
const DEFAULT_RADIUS_NM = 1;
const TEXT_MAX = 1500;

/** Used by worker/index.ts for the manifest and by `enabled` below. Complete (W0). */
export function notamEnabled(env: Env): boolean {
  return Boolean(env.NMS_CLIENT_ID && env.NMS_CLIENT_SECRET);
}

// Token cache per isolate; a token is reused until 60 s before it expires.
let tokenCache: { key: string; token: string; expiresAt: number } | null = null;
export function resetNotamTokenCache(): void {
  tokenCache = null;
}

async function getToken(ctx: SourceContext, force = false): Promise<string> {
  const id = ctx.env.NMS_CLIENT_ID ?? '';
  const secret = ctx.env.NMS_CLIENT_SECRET ?? '';
  const now = ctx.now().getTime();
  // Id and secret both: after a secret rotation the old token must not be reused (memory only, never logged).
  const cacheKey = `${id}\n${secret}`;
  if (!force && tokenCache && tokenCache.key === cacheKey && tokenCache.expiresAt > now + 60_000) return tokenCache.token;
  const res = await fetchUpstream(ctx, TOKEN_URL, {
    method: 'POST',
    headers: {
      // RFC 6749 2.3.1: form-urlencode id and secret before Basic encoding (also keeps btoa to ASCII).
      Authorization: `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
  });
  let body: { access_token?: unknown; expires_in?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new UpstreamError('NMS token answer is not JSON', res.status, TOKEN_URL);
  }
  if (typeof body.access_token !== 'string' || !body.access_token) throw new UpstreamError('NMS token answer has no access_token', res.status, TOKEN_URL);
  const ttl = Number(body.expires_in);
  tokenCache = { key: cacheKey, token: body.access_token, expiresAt: now + (Number.isFinite(ttl) && ttl > 0 ? ttl : 600) * 1000 };
  return tokenCache.token;
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The NOTAM record list wherever the answer keeps it; null when none is recognizable. */
export function findRecords(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  if (!isObj(body)) return null;
  const data = isObj(body.data) ? body.data : undefined;
  for (const holder of [data, body]) {
    if (!holder) continue;
    for (const k of ['geojson', 'features', 'notams', 'items', 'notamList']) {
      if (Array.isArray(holder[k])) return holder[k] as unknown[];
    }
  }
  if (Array.isArray(data)) return data;
  return null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' ? String(v) : undefined;
}
function pick(sources: (Raw | undefined)[], ...keys: string[]): unknown {
  for (const s of sources) {
    if (!s) continue;
    for (const k of keys) if (s[k] !== undefined && s[k] !== null && s[k] !== '') return s[k];
  }
  return undefined;
}

/** ISO text, or ICAO "YYMMDDHHMM" (UTC); undefined for PERM / unreadable. */
export function parseNotamTime(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const icao = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (icao) {
    const [, y, mo, d, h, mi] = icao.map(Number);
    return new Date(Date.UTC(2000 + y, mo - 1, d, h, mi)).toISOString();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** minimumFL / maximumFL in hundreds of feet; 999 is unlimited, 000 the surface. */
function flLimit(v: unknown, side: 'lower' | 'upper'): Limit {
  const s = str(v);
  const n = s === undefined ? NaN : Number(s);
  if (!Number.isFinite(n) || n >= 999) return makeLimit({ value: null }, side);
  if (n <= 0) return makeLimit({ value: 0, code: 'SFC' }, side);
  // Below FL180 the level is an altitude in feet MSL, not a flight level.
  return n < 180 ? makeLimit({ value: n * 100, uom: 'FT', code: 'MSL' }, side) : makeLimit({ value: n, uom: 'FL' }, side);
}

/** "WI 2NM RADIUS" style radius in free text, when there is no Q-line. */
function textRadiusNm(text: string | undefined): number | undefined {
  const m = text ? /(\d+(?:\.\d+)?)\s*NM\s+RADIUS/i.exec(text) : null;
  return m ? Number(m[1]) : undefined;
}

/** Q-line position and radius: "Q) KZNY/QWMLW/IV/BO/W/000/050/4044N07358W005". */
function qLineCircle(text: string | undefined): { lon: number; lat: number; nm: number } | null {
  const m = text ? /(\d{2})(\d{2})([NS])(\d{3})(\d{2})([EW])(\d{3})\b/.exec(text) : null;
  if (!m) return null;
  const lat = (Number(m[1]) + Number(m[2]) / 60) * (m[3] === 'S' ? -1 : 1);
  const lon = (Number(m[4]) + Number(m[5]) / 60) * (m[6] === 'W' ? -1 : 1);
  return { lon, lat, nm: Number(m[7]) || DEFAULT_RADIUS_NM };
}

/** First areal or point geometry inside a Geometry / GeometryCollection; null if none. */
function firstGeometry(g: unknown): { type: string; coordinates: unknown } | null {
  if (!isObj(g)) return null;
  if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    const parts = (g.geometries as unknown[]).map(firstGeometry).filter((x): x is NonNullable<typeof x> => x !== null);
    return parts.find((x) => x.type === 'Polygon' || x.type === 'MultiPolygon') ?? parts.find((x) => x.type === 'Point') ?? null;
  }
  if (typeof g.type === 'string' && Array.isArray(g.coordinates)) return { type: g.type, coordinates: g.coordinates };
  return null;
}

/** Pure: raw NMS answer(s) to a PieceBody for one tile. Exported for tests. */
export function normalizeNotams(params: NotamParams, records: unknown[], fetchedAt: string, truncated = false): PieceBody {
  const pieceId = `notam/${params.tile.lat}/${params.tile.lon}`;
  const { lat, lon, deg } = params.tile;
  const features: Feature[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let approximated = 0;
  records.forEach((rec, i) => {
    if (!isObj(rec)) {
      skipped++;
      return;
    }
    const props = isObj(rec.properties) ? rec.properties : undefined;
    const core = isObj(props?.coreNOTAMData) ? props.coreNOTAMData : undefined;
    const notam = (isObj(core?.notam) ? core.notam : isObj(props?.notam) ? props.notam : isObj(rec.notam) ? rec.notam : undefined) as Raw | undefined;
    const src: (Raw | undefined)[] = [notam, props, rec];
    const text = str(pick(src, 'text', 'icaoMessage', 'traditionalMessage'));
    const nmsId = str(pick(src, 'id', 'nmsId', 'notamId')) ?? str(pick(src, 'number'));
    if (!nmsId) {
      skipped++;
      return;
    }
    let approx = false;
    let geom = firstGeometry(rec.geometry);
    if (!geom || geom.type === 'Point') {
      const circle = geom?.type === 'Point' ? null : qLineCircle(text);
      const pt = geom?.type === 'Point' ? (geom.coordinates as number[]) : circle ? [circle.lon, circle.lat] : null;
      if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
        skipped++;
        return;
      }
      const nm = (circle ?? qLineCircle(text))?.nm ?? textRadiusNm(text);
      approx = nm === undefined;
      geom = { type: 'Polygon', coordinates: [circleRing(pt[0], pt[1], nm ?? DEFAULT_RADIUS_NM)] };
    }
    const geometry = unwrapGeometry(geom as FeatureGeometry);
    const bb = geometryBBox(geometry);
    if (!bb) {
      skipped++;
      return;
    }
    // Neighbouring tiles both return a NOTAM that straddles their border; the tile holding its center owns it.
    const cx = (bb[0] + bb[2]) / 2;
    const cy = (bb[1] + bb[3]) / 2;
    const tileLon = ((lon % 360) + 360) % 360;
    const cxn = ((cx % 360) + 360) % 360;
    if (cy < lat || cy >= lat + deg || cxn < tileLon || cxn >= tileLon + deg) {
      return;
    }
    if (approx) approximated++;
    let id = `${pieceId}#${nmsId}`;
    while (seen.has(id)) id += `~${i}`;
    seen.add(id);
    const location = str(pick(src, 'location', 'icaoLocation'));
    const number = str(pick(src, 'number'));
    const start = parseNotamTime(pick(src, 'effectiveStart', 'startDate', 'validFrom'));
    const end = parseNotamTime(pick(src, 'effectiveEnd', 'endDate', 'validTo'));
    const attrs: Record<string, string | number> = {};
    if (text) attrs.text = text.slice(0, TEXT_MAX);
    const cls = str(pick(src, 'classification', 'selectionCode'));
    features.push({
      type: 'Feature',
      geometry,
      properties: {
        id,
        layer: 'notam',
        ...(location ? { ident: location } : {}),
        name: [location, number].filter(Boolean).join(' ') || nmsId,
        type: cls ?? 'NOTAM',
        lower: flLimit(pick(src, 'minimumFL', 'lowerLimit'), 'lower'),
        upper: flLimit(pick(src, 'maximumFL', 'upperLimit'), 'upper'),
        ...(start || end ? { times: { ...(start ? { start } : {}), ...(end ? { end } : {}) } } : {}),
        ...(Object.keys(attrs).length ? { attrs } : {}),
      },
    });
  });
  const notes: string[] = [];
  if (truncated) notes.push(`only the first ${MAX_PAGES * PAGE_SIZE} NOTAMs of the area were read`);
  if (skipped) notes.push(`${skipped} NOTAMs without a usable id or position skipped`);
  if (approximated) notes.push(`${approximated} point NOTAMs drawn as ${DEFAULT_RADIUS_NM} NM circles (radius unknown)`);
  const body: PieceBody = { piece: pieceId, version: fetchedAt, fetchedAt, features };
  if (notes.length) body.partial = notes.join('; ');
  return body;
}

export const notamSource: PieceSource<NotamParams> = {
  name: 'notam',
  host: NOTAM_HOST,
  match(pieceId) {
    const tile = parseTileId(pieceId, 'notam', 2);
    return tile ? { tile: { ...tile, deg: 2 } } : null;
  },
  enabled: notamEnabled,
  checkIntervalMs: () => 5 * 60_000,
  async version(): Promise<string | null> {
    return null;
  },
  async load(p: NotamParams, ctx: SourceContext): Promise<PieceBody> {
    const { lat, lon, deg } = p.tile;
    const wrapped = ((lon + deg / 2 + 540) % 360) - 180;
    const records: unknown[] = [];
    let truncated = false;
    let token = await getToken(ctx);
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams({
        location_latitude: String(lat + deg / 2),
        location_longitude: String(wrapped),
        location_radius: String(TILE_RADIUS_NM),
        pageSize: String(PAGE_SIZE),
        pageNum: String(page),
      });
      let res: Response;
      try {
        res = await fetchUpstream(ctx, `${NOTAMS_URL}?${q}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      } catch (e) {
        if (!(e instanceof UpstreamError) || e.status !== 401 || page > 1) throw e;
        token = await getToken(ctx, true);
        res = await fetchUpstream(ctx, `${NOTAMS_URL}?${q}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new UpstreamError('NMS answer is not JSON', res.status, NOTAMS_URL);
      }
      const list = findRecords(body);
      if (!list) throw new UpstreamError('NMS answer has no recognizable NOTAM list', res.status, NOTAMS_URL);
      records.push(...list);
      const totalPages = isObj(body) ? Number((isObj(body.data) ? body.data.totalPages : undefined) ?? body.totalPages) : NaN;
      const more = Number.isFinite(totalPages) ? page < totalPages : list.length >= PAGE_SIZE;
      if (!more) break;
      if (page === MAX_PAGES) truncated = true;
    }
    return normalizeNotams(p, records, ctx.now().toISOString(), truncated);
  },
};

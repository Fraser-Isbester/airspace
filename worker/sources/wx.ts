/**
 * Aviation weather advisories from aviationweather.gov (PLAN 3.4). Owner: W5.
 *
 *   wx/airsigmet  wx/gairmet  wx/cwa     (`?format=geojson`)
 *
 * ttl pieces (version() is null, `version` in the body is the load time). Fail soft: an empty
 * but well-formed answer (204 or an empty collection) is a valid "no advisories" piece; a body
 * that is not a FeatureCollection throws.
 *
 * Normalization:
 *  - Only areal features become volumes. G-AIRMET freezing-level contours (LineString) and
 *    point/line SIGMETs are dropped and counted in `partial`.
 *  - SIGMET/CWA altitudes are feet MSL (FL from 18,000). G-AIRMET base/top are hundreds of feet
 *    ("040", "180") or "SFC"; base "FZL" means the freezing level, whose range is in fzlbase/fzltop,
 *    so the lower limit uses the bottom of that range. Hazards with no altitude (IFR, mountain
 *    obscuration, LLWS, surface wind) run from the surface with an unspecified top.
 *  - G-AIRMET times: a snapshot valid at `validTime`, shown for 3 hours from then.
 */
import type { Feature, FeatureGeometry, Limit, PieceBody, Props } from '../../shared/contract';
import { unwrapGeometry } from '../../shared/geo';
import { layerIdForPiece } from '../../shared/layers';
import { makeLimit } from '../../shared/limit';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchUpstream, UpstreamError } from './http';

export const WX_HOST = 'aviationweather.gov';
export type WxProduct = 'airsigmet' | 'gairmet' | 'cwa';
export interface WxParams {
  product: WxProduct;
}

type Raw = Record<string, unknown>;

const GAIRMET_WINDOW_MS = 3 * 3600_000;
const TEXT_MAX = 1500;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}
function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function iso(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** Feet MSL as a limit; 18,000 ft and up are flight levels (STD), as pilots read them. */
function feetLimit(ft: number, side: 'lower' | 'upper'): Limit {
  return ft >= 18000
    ? makeLimit({ value: ft / 100, uom: 'FL' }, side)
    : makeLimit({ value: ft, uom: 'FT', code: 'MSL' }, side);
}
const SURFACE = (): Limit => makeLimit({ value: 0, code: 'SFC' }, 'lower');
const UNLIMITED = (): Limit => makeLimit({ value: null }, 'upper');

/** G-AIRMET altitude in hundreds of feet, or "SFC"; undefined when absent or not numeric ("FZL"). */
function hundreds(v: unknown, side: 'lower' | 'upper'): Limit | undefined {
  const s = str(v);
  if (!s) return undefined;
  if (s.toUpperCase() === 'SFC') return SURFACE();
  const n = num(s);
  return n === undefined ? undefined : feetLimit(n * 100, side);
}

function limitsFor(product: WxProduct, p: Raw): { lower: Limit; upper: Limit } {
  if (product === 'gairmet') {
    let lowerLimit = hundreds(p.base, 'lower');
    if (!lowerLimit && str(p.base)?.toUpperCase() === 'FZL') lowerLimit = hundreds(p.fzlbase, 'lower');
    return { lower: lowerLimit ?? SURFACE(), upper: hundreds(p.top, 'upper') ?? UNLIMITED() };
  }
  let lo: number | undefined;
  let hi: number | undefined;
  if (product === 'airsigmet') {
    const lows = [num(p.altitudeLow1), num(p.altitudeLow2)].filter((x): x is number => x !== undefined);
    const highs = [num(p.altitudeHi1), num(p.altitudeHi2)].filter((x): x is number => x !== undefined);
    lo = lows.length ? Math.min(...lows) : undefined;
    hi = highs.length ? Math.max(...highs) : undefined;
  } else {
    lo = num(p.base);
    hi = num(p.top);
  }
  return {
    lower: lo === undefined || lo <= 0 ? SURFACE() : feetLimit(lo, 'lower'),
    upper: hi === undefined ? UNLIMITED() : feetLimit(hi, 'upper'),
  };
}

function propsFor(product: WxProduct, pieceId: string, layer: string, p: Raw, index: number): Props {
  const hazard = str(p.hazard);
  const attrs: Record<string, string | number> = {};
  const put = (k: string, v: string | number | undefined) => {
    if (v !== undefined) attrs[k] = v;
  };
  let key: string;
  let name: string;
  let ident: string | undefined;
  let times: Props['times'];
  if (product === 'airsigmet') {
    ident = str(p.seriesId);
    key = [str(p.airSigmetType), ident, hazard, str(p.validTimeFrom)].filter(Boolean).join('-');
    name = [str(p.airSigmetType), ident].filter(Boolean).join(' ') || 'SIGMET';
    times = { start: iso(p.validTimeFrom), end: iso(p.validTimeTo) };
    put('severity', num(p.severity));
    put('text', str(p.rawAirSigmet)?.slice(0, TEXT_MAX));
  } else if (product === 'cwa') {
    ident = str(p.cwsu);
    key = [ident, str(p.seriesId), str(p.validTimeFrom)].filter(Boolean).join('-');
    name = `${str(p.name) ?? ident ?? 'CWA'} CWA ${str(p.seriesId) ?? ''}`.trim();
    times = { start: iso(p.validTimeFrom), end: iso(p.validTimeTo) };
    put('qualifier', str(p.qualifier));
    put('text', str(p.cwaText)?.slice(0, TEXT_MAX));
  } else {
    ident = str(p.tag);
    const valid = iso(p.validTime);
    key = [str(p.product), ident, hazard, num(p.forecast), valid].filter((x) => x !== undefined).join('-');
    name = `G-AIRMET ${str(p.product) ?? ''} ${hazard ?? ''}`.replace(/\s+/g, ' ').trim();
    times = valid
      ? { start: valid, end: new Date(Date.parse(valid) + GAIRMET_WINDOW_MS).toISOString() }
      : undefined;
    put('severity', str(p.severity));
    put('cause', str(p.dueTo));
    put('forecastHour', num(p.forecast));
    put('issued', iso(p.issueTime));
  }
  const out: Props = {
    id: `${pieceId}#${key || index}`,
    layer,
    ident,
    name,
    type: hazard,
    times: times && (times.start || times.end) ? times : undefined,
    attrs: Object.keys(attrs).length ? attrs : undefined,
  };
  for (const k of Object.keys(out) as (keyof Props)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** Pure: raw AWC GeoJSON to a PieceBody. Exported for tests. */
export function normalizeWx(product: WxProduct, raw: unknown, fetchedAt: string): PieceBody {
  const pieceId = `wx/${product}`;
  const layer = layerIdForPiece(pieceId) ?? `wx-${product}`;
  const coll = raw as { features?: unknown } | null;
  if (!coll || typeof coll !== 'object' || !Array.isArray(coll.features)) {
    throw new UpstreamError(`${pieceId}: not a GeoJSON FeatureCollection`);
  }
  const features: Feature[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  coll.features.forEach((f: unknown, i: number) => {
    const feat = f as { properties?: Raw; geometry?: { type?: string; coordinates?: unknown } | null };
    const g = feat?.geometry;
    if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon') || !Array.isArray(g.coordinates)) {
      dropped++;
      return;
    }
    const p = (feat.properties ?? {}) as Raw;
    const props = propsFor(product, pieceId, layer, p, i);
    while (seen.has(props.id)) props.id += `~${i}`;
    seen.add(props.id);
    const { lower, upper } = limitsFor(product, p);
    features.push({
      type: 'Feature',
      geometry: unwrapGeometry(g as FeatureGeometry),
      properties: { ...props, lower, upper },
    });
  });
  const body: PieceBody = { piece: pieceId, version: fetchedAt, fetchedAt, features };
  if (dropped > 0) body.partial = `${dropped} non-areal ${dropped === 1 ? 'feature' : 'features'} (lines, points) not drawn`;
  return body;
}

export const wxSource: PieceSource<WxParams> = {
  name: 'wx',
  host: WX_HOST,
  match(pieceId) {
    const m = /^wx\/(airsigmet|gairmet|cwa)$/.exec(pieceId);
    return m ? { product: m[1] as WxProduct } : null;
  },
  checkIntervalMs: () => 2 * 60_000,
  async version(): Promise<string | null> {
    return null;
  },
  async load(p: WxParams, ctx: SourceContext): Promise<PieceBody> {
    const url = `https://${WX_HOST}/api/data/${p.product}?format=geojson`;
    const res = await fetchUpstream(ctx, url);
    const text = (await res.text()).trim();
    const fetchedAt = ctx.now().toISOString();
    // AWC answers 204 / empty when nothing is in force.
    if (res.status === 204 || text === '') return { piece: `wx/${p.product}`, version: fetchedAt, fetchedAt, features: [] };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamError(`body is not JSON (${text.length} bytes)`, res.status, url);
    }
    return normalizeWx(p.product, json, fetchedAt);
  },
};

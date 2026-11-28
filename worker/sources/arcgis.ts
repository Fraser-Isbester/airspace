/**
 * FAA ADDS ArcGIS FeatureServers (PLAN 3.1, D6, D7). Owner: W2.
 *
 * Serves every piece below. `match` is complete (W0) so the registry, the manifest
 * check and fixture mode agree on ids; W2 implements version() and load() and adds
 * the per-piece query table (service, where, outFields, generalization offset).
 *
 *   class/<b|c|d|e2|e3|e4|e6|e5-700|e5-other|modec>   sua/<p|r|w|a|moa>
 *   boundary/<adiz|nsa|sata|def|artcc-l|artcc-h|fir|cta>   airways/<low|high|ocean>
 *   mtr/arcgis  holds  airports  runways  navaids  fixes
 *   obstacles/1000   obstacles/500/<lat>/<lon> (10 deg)   obstacles/200/<lat>/<lon> (1 deg)
 *   uas-nsr/<lat>/<lon> (5 deg)
 *
 * W2 must: always send generalization params (D7) and trimmed outFields; follow
 * exceededTransferLimit with resultOffset ordered by OBJECTID; validate bodies (a 200
 * with ~250 bytes is a failure); version() = layer `editingInfo.dataLastEditDate`
 * as a string; normalize with ../normalize/* and shared/limit.ts; set Props.layer
 * with `layerIdForPiece` (shared/layers.ts); id = `<pieceId>#<OBJECTID>`.
 */
import type { Feature, PieceBody } from '../../shared/contract';
import { parseTileId } from '../../shared/keys';
import { buildPieceBody, normalizeArcgisRows, type ArcgisRow } from '../normalize/geometry';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, UpstreamError } from './http';

export const ARCGIS_HOST = 'services6.arcgis.com';

export interface ArcgisParams {
  /** Concrete piece id, e.g. "class/b" or "obstacles/200/39/-105". */
  pieceId: string;
  /** First path segment: "class", "sua", "obstacles", ... or the whole id for single pieces. */
  family: string;
  /** Second segment for sub-layers: "b", "moa", "low". Absent for single pieces and tiles. */
  sub?: string;
  /** SW corner and size of the tile for tiled families. */
  tile?: { lat: number; lon: number; deg: number };
}

const SUBS: Record<string, readonly string[]> = {
  class: ['b', 'c', 'd', 'e2', 'e3', 'e4', 'e6', 'e5-700', 'e5-other', 'modec'],
  sua: ['p', 'r', 'w', 'a', 'moa'],
  boundary: ['adiz', 'nsa', 'sata', 'def', 'artcc-l', 'artcc-h', 'fir', 'cta'],
  airways: ['low', 'high', 'ocean'],
};
const SINGLES = new Set(['mtr/arcgis', 'holds', 'airports', 'runways', 'navaids', 'fixes', 'obstacles/1000']);
const TILED: { prefix: string; deg: number }[] = [
  { prefix: 'obstacles/500', deg: 10 },
  { prefix: 'obstacles/200', deg: 1 },
  { prefix: 'uas-nsr', deg: 5 },
];

export function matchArcgis(pieceId: string): ArcgisParams | null {
  if (SINGLES.has(pieceId)) return { pieceId, family: pieceId };
  const [family, sub, ...rest] = pieceId.split('/');
  if (SUBS[family]?.includes(sub) && rest.length === 0) return { pieceId, family, sub };
  for (const t of TILED) {
    const tile = parseTileId(pieceId, t.prefix, t.deg);
    if (tile) return { pieceId, family: t.prefix.split('/')[0], tile: { ...tile, deg: t.deg } };
  }
  return null;
}


// ---------------------------------------------------------------------------------------------------------
// Query table. Field names were checked against each layer's metadata; a wrong name comes back as a
// 200 with an `error` body, so keep these lists in step with the normalizers in ../normalize/geometry.ts.

const ARC = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services';

/** One upstream query. A piece is the concatenation of one or more of these. */
export interface QuerySpec {
  service: string;
  where: string;
  outFields: string[];
  /** Degrees (outSR 4326). Omitted for points. D7: always generalize polygons and lines. */
  maxAllowableOffset?: number;
  geometryPrecision: number;
  /** [xmin, ymin, xmax, ymax] in plain WGS84 (-180..180). */
  envelope?: [number, number, number, number];
  /** Prepended to OBJECTID in feature ids when two services feed one piece (their OBJECTIDs collide). */
  idPrefix?: string;
  pageSize: number;
}

const CLASS_FIELDS = [
  'OBJECTID', 'IDENT', 'ICAO_ID', 'NAME', 'UPPER_VAL', 'UPPER_UOM', 'UPPER_CODE', 'LOWER_VAL', 'LOWER_UOM',
  'LOWER_CODE', 'TYPE_CODE', 'LOCAL_TYPE', 'SECTOR', 'WKHR_CODE', 'WKHR_RMK', 'CITY', 'STATE', 'COUNTRY',
];
const SUA_FIELDS = [
  'OBJECTID', 'NAME', 'TYPE_CODE', 'UPPER_VAL', 'UPPER_UOM', 'UPPER_CODE', 'LOWER_VAL', 'LOWER_UOM', 'LOWER_CODE',
  'LEVEL_CODE', 'STATE', 'COUNTRY', 'CONT_AGENT', 'TIMESOFUSE',
];
const BOUNDARY_FIELDS = [
  'OBJECTID', 'IDENT', 'NAME', 'TYPE_CODE', 'SECTOR', 'LEVEL_', 'UPPER_VAL', 'UPPER_UOM', 'UPPER_CODE', 'LOWER_VAL',
  'LOWER_UOM', 'LOWER_CODE', 'WKHR_CODE', 'CITY', 'STATE', 'COUNTRY',
];
const NSR_FIELDS = [
  'OBJECTID', 'Proponent', 'Branch', 'Base', 'Facility', 'Airspace', 'Reason', 'State', 'FAA_ID', 'Floor', 'Ceiling', 'County',
];

const CLASS_WHERE: Record<string, string> = {
  b: "LOCAL_TYPE='CLASS_B'",
  c: "LOCAL_TYPE='CLASS_C'",
  d: "LOCAL_TYPE='CLASS_D'",
  e2: "LOCAL_TYPE='CLASS_E2'",
  e3: "LOCAL_TYPE='CLASS_E3'",
  e4: "LOCAL_TYPE='CLASS_E4'",
  e6: "LOCAL_TYPE='CLASS_E6'",
  'e5-700': "LOCAL_TYPE='CLASS_E5' AND LOWER_VAL=700",
  'e5-other': "LOCAL_TYPE='CLASS_E5' AND (LOWER_VAL<>700 OR LOWER_VAL IS NULL)",
  // TYPE_CODE only: LOCAL_TYPE is null on some Mode C rows and 'MODE C' on others.
  modec: "TYPE_CODE='MODE-C'",
};
const SUA_WHERE: Record<string, string> = { p: "TYPE_CODE='P'", r: "TYPE_CODE='R'", w: "TYPE_CODE='W'", a: "TYPE_CODE='A'", moa: "TYPE_CODE='MOA'" };
const BOUNDARY_WHERE: Record<string, string> = {
  adiz: "TYPE_CODE='ADIZ'",
  nsa: "TYPE_CODE='NSA'",
  sata: "TYPE_CODE='SATA'",
  def: "TYPE_CODE='DEF'",
  'artcc-l': "TYPE_CODE='ARTCC' AND LEVEL_='L'",
  'artcc-h': "TYPE_CODE='ARTCC' AND LEVEL_='U'",
  fir: "TYPE_CODE='FIR'",
  cta: "TYPE_CODE IN ('CTA','OCA')",
};
// Together these three cover all 18,447 segments. 'B' (both levels, 124 rows) goes with low.
const AIRWAY_WHERE: Record<string, string> = {
  low: "TYPE_CODE<>'OCEAN' AND LEVEL_ IN ('L','B')",
  high: "TYPE_CODE<>'OCEAN' AND LEVEL_='U'",
  ocean: "TYPE_CODE='OCEAN'",
};

/** Tile longitudes are unwrapped (D9: Guam near -216); the service stores -180..180. Splits at the antimeridian. */
export function tileEnvelopes(lat: number, lon: number, deg: number): [number, number, number, number][] {
  let x0 = lon;
  if (x0 < -180) x0 += 360;
  const x1 = x0 + deg;
  const y: [number, number] = [lat, lat + deg];
  if (x1 > 180) return [[x0, y[0], 180, y[1]], [-180, y[0], x1 - 360, y[1]]];
  return [[x0, y[0], x1, y[1]]];
}

const DETAIL_PAGE = 250; // state-sized polygons: pages took up to 32 s ungeneralized
const POLY_PAGE = 500;
const ROW_PAGE = 1000; // every service allows at least 1000

/** The queries that make up a piece, in the order they are fetched. */
export function queriesFor(p: ArcgisParams): QuerySpec[] {
  const sub = p.sub ?? '';
  switch (p.family) {
    case 'class':
      return [{ service: 'Class_Airspace', where: CLASS_WHERE[sub], outFields: CLASS_FIELDS, maxAllowableOffset: 0.001, geometryPrecision: 3, pageSize: sub.startsWith('e5') ? DETAIL_PAGE : POLY_PAGE }];
    case 'sua':
      return [{ service: 'Special_Use_Airspace', where: SUA_WHERE[sub], outFields: SUA_FIELDS, maxAllowableOffset: 0.0005, geometryPrecision: 4, pageSize: POLY_PAGE }];
    case 'boundary':
      return [{ service: 'Boundary_Airspace', where: BOUNDARY_WHERE[sub], outFields: BOUNDARY_FIELDS, maxAllowableOffset: 0.001, geometryPrecision: 3, pageSize: POLY_PAGE }];
    case 'airways':
      return [{ service: 'ATS_Route', where: AIRWAY_WHERE[sub], outFields: ['OBJECTID', 'IDENT', 'TYPE_CODE', 'LEVEL_', 'MAA_VAL'], maxAllowableOffset: 0.001, geometryPrecision: 3, pageSize: ROW_PAGE }];
    case 'mtr/arcgis':
      return [{
        service: 'MTRSegment',
        where: '1=1',
        outFields: ['OBJECTID', 'IDENT', 'NAME', 'UPPER_VAL', 'UPPER_UOM', 'UPPER_CODE', 'LOWER_VAL', 'LOWER_UOM', 'LOWER_CODE', 'MTR_TYPE', 'ROUTETYPE', 'COUNTRY', 'WIDTHLEFT', 'WIDTHRIGHT'],
        maxAllowableOffset: 0.001,
        geometryPrecision: 3,
        pageSize: ROW_PAGE,
      }];
    case 'holds':
      return [{ service: 'HoldingPattern', where: '1=1', outFields: ['OBJECTID', 'IDENT', 'NAME', 'CRSIN', 'CRSOUT', 'CRSOUT_TYP', 'DIRTURN', 'SPEEDLIMIT', 'STRUCTURES'], geometryPrecision: 5, pageSize: ROW_PAGE }];
    case 'airports':
      return [{
        service: 'US_Airport',
        where: '1=1',
        outFields: ['OBJECTID', 'IDENT', 'NAME', 'LATITUDE', 'LONGITUDE', 'ELEVATION', 'ICAO_ID', 'TYPE_CODE', 'SERVCITY', 'STATE', 'COUNTRY', 'OPERSTATUS', 'PRIVATEUSE', 'IAPEXISTS'],
        geometryPrecision: 5,
        pageSize: ROW_PAGE,
      }];
    case 'runways':
      return [{ service: 'Runways', where: '1=1', outFields: ['OBJECTID', 'DESIGNATOR', 'LENGTH', 'WIDTH', 'COMP_CODE', 'LIGHTINTNS'], maxAllowableOffset: 0.00003, geometryPrecision: 5, pageSize: ROW_PAGE }];
    case 'navaids':
      return [{ service: 'NAVAIDSystem', where: '1=1', outFields: ['OBJECTID', 'IDENT', 'NAME_TXT', 'CLASS_TXT', 'TYPE_CODE', 'CHANNEL', 'CITY', 'STATE', 'COUNTRY', 'STATUS'], geometryPrecision: 5, pageSize: ROW_PAGE }];
    case 'fixes':
      return [{ service: 'DesignatedPoints', where: '1=1', outFields: ['OBJECTID', 'IDENT', 'LATITUDE', 'LONGITUDE', 'TYPE_CODE', 'REPATC', 'MRA_VAL', 'STATE', 'COUNTRY', 'STRUCTURE'], geometryPrecision: 5, pageSize: ROW_PAGE }];
    case 'obstacles/1000':
      return [obstacleSpec(1000)];
    case 'obstacles': {
      const t = p.tile!;
      const min = t.deg === 10 ? 500 : 200; // cumulative tiers, not bands
      return tileEnvelopes(t.lat, t.lon, t.deg).map((envelope) => ({ ...obstacleSpec(min), envelope }));
    }
    case 'uas-nsr': {
      const t = p.tile!;
      return tileEnvelopes(t.lat, t.lon, t.deg).flatMap((envelope): QuerySpec[] => [
        { service: 'DoD_Mar_13', where: '1=1', outFields: NSR_FIELDS, maxAllowableOffset: 0.0005, geometryPrecision: 4, envelope, pageSize: POLY_PAGE },
        {
          service: 'Part_Time_National_Security_UAS_Flight_Restrictions',
          where: '1=1',
          outFields: [...NSR_FIELDS, 'ALERTYPE', 'ACTIVETIME', 'ENDTIME'],
          maxAllowableOffset: 0.0005,
          geometryPrecision: 4,
          envelope,
          idPrefix: 'pt',
          pageSize: POLY_PAGE,
        },
      ]);
    }
    default:
      throw new Error(`no query for ${p.pieceId}`);
  }
}

function obstacleSpec(minAglFt: number): QuerySpec {
  return {
    service: 'Digital_Obstacle_File',
    where: `AGL>=${minAglFt}`,
    outFields: ['OBJECTID', 'OAS_Number', 'Country', 'State', 'Lat_DD', 'Long_DD', 'Type_Code', 'AGL', 'AMSL', 'Lighting'],
    geometryPrecision: 5,
    pageSize: ROW_PAGE,
  };
}

/** Services that decide a piece's version, in a fixed order. */
export function servicesFor(p: ArcgisParams): string[] {
  return [...new Set(queriesFor(p).map((q) => q.service))];
}

// ---------------------------------------------------------------------------------------------------------

const MAX_PAGES = 400;
const PAGE_ATTEMPTS = 3;
const RETRY_DELAY_MS = 750;

const layerUrl = (service: string): string => `${ARC}/${service}/FeatureServer/0`;

interface LayerMeta {
  editingInfo?: { dataLastEditDate?: number };
  error?: { message?: string };
}

/** Layer `editingInfo.dataLastEditDate` as a string. Several services: joined with "-" in `servicesFor` order. */
export async function fetchLayerVersion(services: string[], ctx: SourceContext): Promise<string> {
  const parts: string[] = [];
  for (const service of services) {
    const url = `${layerUrl(service)}?f=json`;
    const meta = await fetchJson<LayerMeta>(ctx, url);
    const date = meta.editingInfo?.dataLastEditDate;
    if (meta.error || typeof date !== 'number' || !Number.isFinite(date)) {
      throw new UpstreamError(`no dataLastEditDate for ${service}${meta.error?.message ? `: ${meta.error.message}` : ''}`, undefined, url);
    }
    parts.push(String(date));
  }
  return parts.join('-');
}

function queryUrl(q: QuerySpec, extra: Record<string, string>): string {
  const u = new URL(`${layerUrl(q.service)}/query`);
  const set = (k: string, v: string | number) => u.searchParams.set(k, String(v));
  set('where', q.where);
  if (q.envelope) {
    set('geometry', q.envelope.join(','));
    set('geometryType', 'esriGeometryEnvelope');
    set('inSR', 4326);
    set('spatialRel', 'esriSpatialRelIntersects');
  }
  for (const [k, v] of Object.entries(extra)) set(k, v);
  // returnCountOnly answers {count} only in the esri JSON format; geojson wraps it differently.
  set('f', extra.returnCountOnly ? 'json' : 'geojson');
  return u.toString();
}

async function withRetry<T>(fn: () => Promise<T>, delayMs: number): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (attempt < PAGE_ATTEMPTS - 1 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
    }
  }
  throw last;
}

interface RawFeature {
  id?: number | string;
  geometry: ArcgisRow['geometry'];
  properties: ArcgisRow['attributes'] | null;
}
interface RawPage {
  type?: string;
  features?: RawFeature[];
  properties?: { exceededTransferLimit?: boolean } | null;
  exceededTransferLimit?: boolean;
  error?: { message?: string; code?: number };
  count?: number;
}

/** A 200 is not success: the host answers 200 with junk or an `error` object. */
export function validatePage(page: RawPage, url: string): RawFeature[] {
  if (!page || typeof page !== 'object') throw new UpstreamError('body is not an object', undefined, url);
  if (page.error) throw new UpstreamError(`ArcGIS error ${page.error.code ?? ''}: ${page.error.message ?? 'unknown'}`, undefined, url);
  if (!Array.isArray(page.features)) throw new UpstreamError('body has no features array', undefined, url);
  return page.features;
}

export interface FetchOptions {
  retryDelayMs?: number;
  /** Stop after this many pages (smoke checks only). The result is then incomplete and `complete` is false. */
  maxPages?: number;
}

/** Pages one query to the end, ordered by OBJECTID, advancing `resultOffset` by what was returned. */
export async function fetchQueryRows(
  q: QuerySpec,
  ctx: SourceContext,
  opts: FetchOptions = {},
): Promise<{ rows: ArcgisRow[]; complete: boolean }> {
  const delay = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const geometryParams: Record<string, string> = {
    outFields: q.outFields.join(','),
    outSR: '4326',
    orderByFields: 'OBJECTID',
    geometryPrecision: String(q.geometryPrecision),
  };
  if (q.maxAllowableOffset) geometryParams.maxAllowableOffset = String(q.maxAllowableOffset);

  const countUrl = queryUrl(q, { returnCountOnly: 'true' });
  const counted = await withRetry(() => fetchJson<RawPage>(ctx, countUrl), delay);
  if (counted.error || typeof counted.count !== 'number') {
    throw new UpstreamError(`count query failed: ${counted.error?.message ?? 'no count'}`, undefined, countUrl);
  }
  const expected = counted.count;

  const rows: ArcgisRow[] = [];
  const maxPages = opts.maxPages ?? MAX_PAGES;
  let offset = 0;
  for (let page = 0; page < maxPages; page++) {
    const url = queryUrl(q, { ...geometryParams, resultOffset: String(offset), resultRecordCount: String(q.pageSize) });
    const body = await withRetry(async () => {
      const b = await fetchJson<RawPage>(ctx, url);
      return { b, f: validatePage(b, url) };
    }, delay);
    const exceeded = body.b.properties?.exceededTransferLimit === true || body.b.exceededTransferLimit === true;
    for (const f of body.f) rows.push({ geometry: f.geometry, attributes: { ...(f.properties ?? {}) } });
    offset += body.f.length;
    if (!exceeded && offset >= expected) {
      return { rows, complete: true };
    }
    if (body.f.length === 0) throw new UpstreamError(`empty page at offset ${offset} of ${expected}`, undefined, url);
    if (!exceeded && offset < expected) throw new UpstreamError(`got ${offset} of ${expected} features`, undefined, url);
  }
  if (opts.maxPages !== undefined) return { rows, complete: false };
  throw new UpstreamError(`more than ${MAX_PAGES} pages`, undefined, layerUrl(q.service));
}

export async function loadArcgis(params: ArcgisParams, ctx: SourceContext, opts: FetchOptions = {}): Promise<PieceBody> {
  const queries = queriesFor(params);
  const version = await fetchLayerVersion(servicesFor(params), ctx);
  const features: Feature[] = [];
  let partial: string | undefined;
  for (const q of queries) {
    const { rows, complete } = await fetchQueryRows(q, ctx, opts);
    if (!complete) partial = 'stopped early (page limit)';
    if (q.idPrefix) for (const r of rows) r.attributes.OBJECTID = `${q.idPrefix}${r.attributes.OBJECTID}`;
    features.push(...normalizeArcgisRows(params.pieceId, rows, q.geometryPrecision));
  }
  const isTile = params.tile !== undefined;
  if (features.length === 0 && !isTile) throw new UpstreamError(`no features for ${params.pieceId}`);
  return buildPieceBody(params.pieceId, version, ctx.now().toISOString(), features, partial);
}

export const arcgisSource: PieceSource<ArcgisParams> = {
  name: 'arcgis',
  host: ARCGIS_HOST,
  match: matchArcgis,
  checkIntervalMs: () => 6 * 3600_000,
  version: (params, ctx) => fetchLayerVersion(servicesFor(params), ctx),
  load: (params, ctx) => loadArcgis(params, ctx),
};

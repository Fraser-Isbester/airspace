/**
 * ArcGIS geometry and feature normalization. Owner: W2.
 *
 * Output matches test/fixtures/pieces/**: GeoJSON Feature with `id` = `properties.id` =
 * `<pieceId>#<OBJECTID>`, `properties.layer` = `layerIdForPiece(pieceId)`, longitudes unwrapped (D9),
 * rings closed, coordinates rounded to 5 decimals (about 1 m).
 *
 * Ring winding is NOT changed. The fixtures keep the upstream (clockwise exterior) order, and every
 * consumer triangulates by ring role, not by winding.
 *
 * Attribute keys per layer (Props.attrs), all omitted when upstream is null or blank:
 *   class/*        icao sector city state workHours workHoursRemark
 *   sua/*          state controllingAgency level (times.text = TIMESOFUSE)
 *   boundary/*     sector level workHours city state
 *   airways/*      level maaFt segments
 *   mtr/arcgis     routeType mtrType widthLeftNm widthRightNm
 *   holds          crsIn crsOut crsOutType turn structures speedLimit  (Point geometry, the hold fix)
 *   airports       icao city state elevFt privateUse status iap
 *   runways        lengthFt widthFt surface lighting
 *   navaids        city state status channel typeCode
 *   fixes          state mraFt structure repAtc
 *   obstacles/*    aglFt amslFt lighting state
 *   uas-nsr/*      base branch proponent state county airspaceClass reason alertType
 */
import type { Feature, FeatureGeometry, PieceBody, Props } from '../../shared/contract';
import { parseCoord, unwrapGeometry, unwrapLon } from '../../shared/geo';
import { layerIdForPiece } from '../../shared/layers';
import { matchArcgis, type ArcgisParams } from '../sources/arcgis';
import { arcgisLimits, keepForCountry, limitFromText, type ArcgisAttrs } from './limits';

export interface ArcgisRow {
  geometry: FeatureGeometry | null;
  attributes: ArcgisAttrs;
}

const DEFAULT_PRECISION = 5;

function round(n: number, precision: number): number {
  const r = Number(n.toFixed(precision));
  return r === 0 ? 0 : r; // no -0
}

type Pt = number[];

function cleanLine(line: Pt[], precision: number, minPoints: number): Pt[] | null {
  const out: Pt[] = [];
  for (const p of line) {
    const q = [round(p[0], precision), round(p[1], precision), ...p.slice(2)];
    const last = out[out.length - 1];
    if (last && last[0] === q[0] && last[1] === q[1]) continue;
    out.push(q);
  }
  return out.length >= minPoints ? out : null;
}

function cleanRing(ring: Pt[], precision: number): Pt[] | null {
  const pts = cleanLine(ring, precision, 3);
  if (!pts) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) pts.push([...first]);
  return pts.length >= 4 ? pts : null;
}

function cleanPolygon(rings: Pt[][], precision: number): Pt[][] | null {
  const cleaned = rings.map((r) => cleanRing(r, precision));
  if (!cleaned[0]) return null; // exterior lost: the polygon is gone; a lost hole is just dropped
  return cleaned.filter((r): r is Pt[] => r !== null);
}

/** Unwraps longitudes (D9), rounds, drops repeated points and closes rings. Null when nothing valid is left. */
export function normalizeGeometry(g: FeatureGeometry | null, precision = DEFAULT_PRECISION): FeatureGeometry | null {
  if (!g || !g.coordinates) return null;
  const u = unwrapGeometry(g);
  switch (u.type) {
    case 'Point': {
      const [lon, lat, ...rest] = u.coordinates;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
      return { type: 'Point', coordinates: [round(lon, precision), round(lat, precision), ...rest] };
    }
    case 'LineString': {
      const line = cleanLine(u.coordinates, precision, 2);
      return line ? { type: 'LineString', coordinates: line } : null;
    }
    case 'MultiLineString': {
      const lines = u.coordinates.map((l) => cleanLine(l, precision, 2)).filter((l): l is Pt[] => l !== null);
      return lines.length ? { type: 'MultiLineString', coordinates: lines } : null;
    }
    case 'Polygon': {
      const poly = cleanPolygon(u.coordinates, precision);
      return poly ? { type: 'Polygon', coordinates: poly } : null;
    }
    case 'MultiPolygon': {
      const polys = u.coordinates.map((p) => cleanPolygon(p, precision)).filter((p): p is Pt[][] => p !== null);
      return polys.length ? { type: 'MultiPolygon', coordinates: polys } : null;
    }
    default:
      return null;
  }
}

type Attrs = NonNullable<Props['attrs']>;

/** Drops null, undefined and blank strings; trims strings. A 0 is kept. */
function compact<T extends Record<string, string | number | null | undefined>>(o: T): Record<string, string | number> | undefined {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      const t = v.trim();
      if (t !== '') out[k] = t;
    } else if (Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function text(v: string | number | null | undefined): string | undefined {
  if (v === null || v === undefined) return undefined;
  const t = String(v).trim();
  return t === '' ? undefined : t;
}

/** An altitude column that uses 999999 / -9998 for "unknown". */
function altOrUndefined(v: string | number | null | undefined): number | undefined {
  const n = typeof v === 'string' ? (v.trim() === '' ? NaN : Number(v)) : v;
  if (n === null || n === undefined || !Number.isFinite(n) || n === 999999 || n === -9998) return undefined;
  return n;
}

function epochIso(v: string | number | null | undefined): string | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : undefined;
}

/** Point from the DMS LATITUDE/LONGITUDE strings, for rows (about 240 fixes) whose geometry is null. */
function pointFromDms(a: ArcgisAttrs): FeatureGeometry | null {
  const lat = parseCoord(text(a.LATITUDE));
  const lon = parseCoord(text(a.LONGITUDE));
  return lat === null || lon === null ? null : { type: 'Point', coordinates: [unwrapLon(lon), lat] };
}

type Mapper = (a: ArcgisAttrs, p: ArcgisParams) => Partial<Props> & { geometry?: FeatureGeometry | null };

const MAPPERS: Record<string, Mapper> = {
  class: (a) => ({
    ident: text(a.IDENT),
    name: text(a.NAME),
    type: text(a.LOCAL_TYPE) ?? text(a.TYPE_CODE),
    ...arcgisLimits(a),
    attrs: compact({
      icao: a.ICAO_ID,
      sector: a.SECTOR,
      city: a.CITY,
      state: a.STATE,
      workHours: a.WKHR_CODE,
      workHoursRemark: a.WKHR_RMK,
    }),
  }),
  sua: (a) => ({
    ident: text(a.NAME),
    name: text(a.NAME),
    type: text(a.TYPE_CODE),
    ...arcgisLimits(a),
    times: text(a.TIMESOFUSE) ? { text: text(a.TIMESOFUSE) } : undefined,
    attrs: compact({ state: a.STATE, controllingAgency: a.CONT_AGENT, level: a.LEVEL_CODE }),
  }),
  boundary: (a) => ({
    ident: text(a.IDENT),
    name: text(a.NAME),
    type: text(a.TYPE_CODE),
    ...arcgisLimits(a),
    attrs: compact({ sector: a.SECTOR, level: a.LEVEL_, workHours: a.WKHR_CODE, city: a.CITY, state: a.STATE }),
  }),
  // One row per segment; load() groups segments into one feature per IDENT (groupAirways).
  airways: (a) => ({
    ident: text(a.IDENT),
    name: text(a.IDENT),
    type: text(a.TYPE_CODE),
    attrs: compact({ level: a.LEVEL_, maaFt: altOrUndefined(a.MAA_VAL) }),
  }),
  'mtr/arcgis': (a) => ({
    ident: text(a.IDENT),
    name: text(a.NAME) ?? text(a.IDENT),
    type: text(a.ROUTETYPE),
    ...arcgisLimits(a),
    attrs: compact({ routeType: a.ROUTETYPE, mtrType: a.MTR_TYPE, widthLeftNm: a.WIDTHLEFT, widthRightNm: a.WIDTHRIGHT }),
  }),
  holds: (a) => {
    const name = text(a.NAME);
    return {
      ident: name?.split(/\s+/)[0],
      name,
      attrs: compact({
        crsIn: a.CRSIN,
        crsOut: a.CRSOUT,
        crsOutType: a.CRSOUT_TYP,
        turn: a.DIRTURN,
        structures: a.STRUCTURES,
        speedLimit: a.SPEEDLIMIT,
      }),
    };
  },
  airports: (a) => ({
    geometry: pointFromDms(a),
    ident: text(a.IDENT),
    name: text(a.NAME),
    type: text(a.TYPE_CODE),
    attrs: compact({
      icao: a.ICAO_ID,
      city: a.SERVCITY,
      state: a.STATE,
      elevFt: a.ELEVATION,
      privateUse: a.PRIVATEUSE,
      status: a.OPERSTATUS,
      iap: a.IAPEXISTS,
    }),
  }),
  runways: (a) => ({
    name: text(a.DESIGNATOR),
    attrs: compact({ lengthFt: a.LENGTH, widthFt: a.WIDTH, surface: a.COMP_CODE, lighting: a.LIGHTINTNS }),
  }),
  navaids: (a) => ({
    ident: text(a.IDENT),
    name: text(a.NAME_TXT),
    type: text(a.CLASS_TXT),
    attrs: compact({ city: a.CITY, state: a.STATE, status: a.STATUS, channel: a.CHANNEL, typeCode: a.TYPE_CODE }),
  }),
  fixes: (a) => ({
    geometry: pointFromDms(a),
    ident: text(a.IDENT),
    name: text(a.IDENT),
    type: text(a.TYPE_CODE),
    attrs: compact({ state: a.STATE, mraFt: altOrUndefined(a.MRA_VAL), structure: a.STRUCTURE, repAtc: a.REPATC }),
  }),
  obstacles: (a) => ({
    geometry: obstaclePoint(a),
    ident: text(a.OAS_Number),
    type: text(a.Type_Code),
    attrs: compact({ aglFt: a.AGL, amslFt: a.AMSL, lighting: a.Lighting, state: a.State }),
  }),
  'uas-nsr': (a) => {
    const start = epochIso(a.ACTIVETIME);
    const end = epochIso(a.ENDTIME);
    return {
      ident: text(a.FAA_ID),
      name: text(a.Facility),
      type: 'NSR',
      lower: limitFromText(text(a.Floor), 'lower'),
      upper: limitFromText(text(a.Ceiling), 'upper'),
      times: start || end ? { start, end } : undefined,
      attrs: compact({
        base: a.Base,
        branch: a.Branch,
        proponent: a.Proponent,
        state: a.State,
        county: a.County,
        airspaceClass: a.Airspace,
        reason: a.Reason,
        alertType: a.ALERTYPE,
      }),
    };
  },
};

function mapperFor(p: ArcgisParams): Mapper | undefined {
  return MAPPERS[p.family] ?? MAPPERS[p.family.split('/')[0]];
}

/** Fallback for an obstacle row with null geometry: the decimal-degree text columns. */
function obstaclePoint(a: ArcgisAttrs): FeatureGeometry | null {
  const lat = Number(a.Lat_DD);
  const lon = Number(a.Long_DD);
  return Number.isFinite(lat) && Number.isFinite(lon) && text(a.Lat_DD) && text(a.Long_DD)
    ? { type: 'Point', coordinates: [unwrapLon(lon), lat] }
    : null;
}

/** One ArcGIS row to a Feature, or null when the row is dropped (country rule, empty geometry). */
export function normalizeArcgisRow(pieceId: string, row: ArcgisRow, precision = DEFAULT_PRECISION): Feature | null {
  const p = matchArcgis(pieceId);
  const layer = layerIdForPiece(pieceId);
  if (!p || !layer) throw new Error(`not an ArcGIS piece: ${pieceId}`);
  const mapper = mapperFor(p);
  if (!mapper) throw new Error(`no ArcGIS mapping for ${pieceId}`);
  const a = row.attributes;
  if (!keepForCountry(a, pieceId)) return null;
  const key = a.OBJECTID;
  if (key === null || key === undefined) return null;

  const mapped = mapper(a, p);
  // mapped.geometry is the fallback for rows whose upstream geometry is null (fixes, airports, obstacles).
  const geometry = normalizeGeometry(row.geometry, precision) ?? normalizeGeometry(mapped.geometry ?? null, precision);
  if (!geometry) return null;

  const { geometry: _g, ...rest } = mapped;
  const id = `${pieceId}#${key}`;
  const props: Props = { id, layer };
  for (const [k, v] of Object.entries(rest)) if (v !== undefined) (props as unknown as Record<string, unknown>)[k] = v;
  return { type: 'Feature', id, geometry, properties: props };
}

/**
 * Airways arrive one row per segment. One feature per IDENT, in first-appearance order, as a MultiLineString
 * of the segments in OBJECTID order. Call after every page is in.
 */
export function groupAirways(pieceId: string, segments: Feature[]): Feature[] {
  const groups = new Map<string, Feature[]>();
  for (const f of segments) {
    const key = f.properties.ident ?? f.properties.id;
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  const out: Feature[] = [];
  for (const [key, list] of groups) {
    const lines: number[][][] = [];
    for (const f of list) {
      const g = f.geometry;
      if (g?.type === 'LineString') lines.push(g.coordinates);
      else if (g?.type === 'MultiLineString') lines.push(...g.coordinates);
    }
    if (!lines.length) continue;
    const first = list[0].properties;
    const id = first.ident ? `${pieceId}#${key}` : first.id;
    const maa = list.map((f) => f.properties.attrs?.maaFt).find((v) => v !== undefined);
    const attrs: Attrs = { ...first.attrs, segments: lines.length };
    if (maa !== undefined) attrs.maaFt = maa;
    out.push({ type: 'Feature', id, geometry: { type: 'MultiLineString', coordinates: lines }, properties: { ...first, id, attrs } });
  }
  return out;
}

/** Maps every row of a piece; applies the grouping that some pieces need. */
export function normalizeArcgisRows(pieceId: string, rows: ArcgisRow[], precision = DEFAULT_PRECISION): Feature[] {
  const features: Feature[] = [];
  for (const row of rows) {
    const f = normalizeArcgisRow(pieceId, row, precision);
    if (f) features.push(f);
  }
  return pieceId.startsWith('airways/') ? groupAirways(pieceId, features) : features;
}

export function buildPieceBody(pieceId: string, version: string, fetchedAt: string, features: Feature[], partial?: string): PieceBody {
  const body: PieceBody = { piece: pieceId, version, fetchedAt, features };
  if (partial) body.partial = partial;
  return body;
}

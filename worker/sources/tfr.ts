/**
 * TFR list, outlines and detail from tfr.faa.gov (PLAN 3.3). Owner: W4.
 *
 *   tfr/index            list + WFS outlines joined on notam id; TFRs without a shape are
 *                        returned with `geometry: null` (listed, not mapped)
 *   tfr/detail/<id>      one XNOTAM detail file, id like "6/9880" (file detail_6_9880.xml);
 *                        one Feature per area with its own floor/ceiling, circles as rings,
 *                        arcs expanded, times as ISO UTC
 *
 * `tfr/index` is a ttl piece. `tfr/detail/<id>` is derived: its version is the list's
 * `mod_abs_time` for that notam. XNOTAM `dateEffective`/`dateExpire` are UTC regardless of
 * `codeTimeZone` (checked against the "EFFECTIVE 2611300601 UTC" text of the same NOTAM).
 */
import type { Feature, FeatureGeometry, Limit, PieceBody } from '../../shared/contract';
import { circleRing, destinationPoint, parseCoord, unwrapGeometry } from '../../shared/geo';
import { notamIdToFileKey } from '../../shared/keys';
import { makeLimit } from '../../shared/limit';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, fetchUpstream, PieceGoneError, UpstreamError } from './http';

export const TFR_HOST = 'tfr.faa.gov';
const BASE = `https://${TFR_HOST}`;
const LIST_URL = `${BASE}/tfrapi/getTfrList`;
const NOSHAPE_URL = `${BASE}/tfrapi/noShapeTfrList`;
const WFS_URL = `${BASE}/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&outputFormat=application/json&srsName=EPSG:4326`;

// ---------- list ----------

interface ListEntry {
  notamId: string;
  facility: string;
  state: string;
  type: string;
  title: string;
  modAbsTime: string;
}

/** getTfrList uses snake_case rows; noShapeTfrList uses a different field set. Accept both. */
function toListEntry(r: Record<string, unknown>): ListEntry | null {
  const s = (k: string): string => (typeof r[k] === 'string' ? (r[k] as string) : '');
  const notamId = s('notam_id');
  if (!/^\d+\/\d+$/.test(notamId)) return null;
  return {
    notamId,
    facility: s('facility') || s('cns_location_id'),
    state: s('state'),
    type: s('type') || s('legal'),
    title: s('description') || s('title'),
    modAbsTime: s('mod_abs_time') || s('last_modification_datetime'),
  };
}

function parseList(json: unknown, what: string): ListEntry[] {
  if (!Array.isArray(json)) throw new UpstreamError(`${what}: expected an array`);
  return json.map((r) => toListEntry(r as Record<string, unknown>)).filter((e): e is ListEntry => e !== null);
}

const listMemo = new WeakMap<object, { at: number; p: Promise<ListEntry[]> }>();

/**
 * The list is fetched by both version() and load() of every detail piece; share it for a few seconds.
 * Keyed on `ctx.env`: the loader's env is one stable object, whereas `ctx.fetch` is a new closure per job.
 */
function fetchList(ctx: SourceContext): Promise<ListEntry[]> {
  const hit = listMemo.get(ctx.env);
  const now = ctx.now().getTime();
  if (hit && Math.abs(now - hit.at) < 5000) return hit.p;
  const p = fetchJson<unknown>(ctx, LIST_URL).then((j) => parseList(j, 'getTfrList'));
  p.catch(() => listMemo.delete(ctx.env));
  listMemo.set(ctx.env, { at: now, p });
  return p;
}

// ---------- tfr/index ----------

interface WfsCollection {
  features?: { geometry: FeatureGeometry | null; properties?: Record<string, unknown> }[];
}

const r5 = (n: number): number => Math.round(n * 1e5) / 1e5;
function roundCoords(c: unknown): unknown {
  return typeof c === 'number' ? r5(c) : (c as unknown[]).map(roundCoords);
}
function roundGeometry(g: FeatureGeometry): FeatureGeometry {
  return { ...g, coordinates: roundCoords(g.coordinates) } as FeatureGeometry;
}

/** The outline polygons of one TFR (a multi-area TFR has several WFS features) as one geometry. */
function mergeOutlines(parts: FeatureGeometry[]): FeatureGeometry | null {
  const polys: unknown[] = [];
  for (const g of parts) {
    if (g.type === 'Polygon') polys.push(g.coordinates);
    else if (g.type === 'MultiPolygon') polys.push(...(g.coordinates as unknown[]));
  }
  if (polys.length === 0) return null;
  const geom: FeatureGeometry =
    polys.length === 1
      ? ({ type: 'Polygon', coordinates: polys[0] } as FeatureGeometry)
      : ({ type: 'MultiPolygon', coordinates: polys } as FeatureGeometry);
  return roundGeometry(unwrapGeometry(geom));
}

export const tfrIndexSource: PieceSource<Record<string, never>> = {
  name: 'tfr-index',
  host: TFR_HOST,
  match: (pieceId) => (pieceId === 'tfr/index' ? {} : null),
  checkIntervalMs: () => 4 * 60_000,
  async version(): Promise<string | null> {
    return null;
  },
  async load(_p: Record<string, never>, ctx: SourceContext): Promise<PieceBody> {
    const list = await fetchList(ctx);
    // Sequential: the host cap is per host and these are three small requests.
    let noShape: ListEntry[] = [];
    try {
      noShape = parseList(await fetchJson<unknown>(ctx, NOSHAPE_URL), 'noShapeTfrList');
    } catch {
      // getTfrList already includes the shape-less TFRs; this feed only adds ones it may miss.
    }
    const wfs = await fetchJson<WfsCollection>(ctx, WFS_URL);
    if (!wfs || !Array.isArray(wfs.features)) throw new UpstreamError('TFR outlines: no features array');

    const outlines = new Map<string, { geoms: FeatureGeometry[]; key: string }>();
    for (const f of wfs.features) {
      const key = String(f.properties?.NOTAM_KEY ?? '');
      const id = /^(\d+\/\d+)/.exec(key)?.[1];
      if (!id || !f.geometry) continue;
      const o = outlines.get(id) ?? { geoms: [], key };
      o.geoms.push(f.geometry);
      outlines.set(id, o);
    }

    const entries = new Map<string, ListEntry>();
    for (const e of [...list, ...noShape]) if (!entries.has(e.notamId)) entries.set(e.notamId, e);
    if (entries.size === 0) throw new UpstreamError('TFR list is empty');

    const features: Feature[] = [];
    for (const e of entries.values()) {
      const o = outlines.get(e.notamId);
      const geometry = o ? mergeOutlines(o.geoms) : null;
      const id = `tfr/index#${e.notamId}`;
      const attrs: Record<string, string | number> = { facility: e.facility, state: e.state, modAbsTime: e.modAbsTime };
      if (geometry && o) attrs.notamKey = o.key;
      attrs.hasShape = geometry ? 1 : 0;
      features.push({
        type: 'Feature',
        id,
        geometry,
        properties: { id, layer: 'tfr', notamId: e.notamId, name: e.title.trim(), type: e.type, attrs },
      });
    }
    const iso = ctx.now().toISOString();
    return { piece: 'tfr/index', version: iso, fetchedAt: iso, features };
  },
};

// ---------- XNOTAM ----------

interface XNode {
  name: string;
  text: string;
  children: XNode[];
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Minimal element-tree parser: the feed has no mixed content and no CDATA we need. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#root', text: '', children: [] };
  const stack: XNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[5] !== undefined) top.text += decode(m[5]);
    else if (m[3]) {
      if (m[2]) {
        if (stack.length > 1 && top.name === m[3]) stack.pop();
        else throw new UpstreamError(`XNOTAM: unbalanced </${m[3]}>`);
      } else {
        const n: XNode = { name: m[3], text: '', children: [] };
        top.children.push(n);
        if (!m[4]) stack.push(n);
      }
    }
  }
  if (stack.length !== 1) throw new UpstreamError('XNOTAM: truncated document');
  return root;
}

const kids = (n: XNode | undefined, name: string): XNode[] => (n ? n.children.filter((c) => c.name === name) : []);
const kid = (n: XNode | undefined, name: string): XNode | undefined => kids(n, name)[0];
const txt = (n: XNode | undefined, name: string): string => kid(n, name)?.text.trim() ?? '';
function path(n: XNode | undefined, ...names: string[]): XNode | undefined {
  let cur = n;
  for (const nm of names) cur = kid(cur, nm);
  return cur;
}

/** XNOTAM times are UTC without a designator. */
function utc(s: string): string | undefined {
  if (!s) return undefined;
  if (/(Z|[+-]\d\d:?\d\d)$/.test(s)) return s;
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(s) ? `${s}Z` : undefined;
}

type Ring = [number, number][];

const ARC_STEP_DEG = 7.5;

/** Points along the arc around (clon, clat) from `from` to `to`, excluding `from`, including `to`. */
function arcPoints(from: [number, number], to: [number, number], clon: number, clat: number, clockwise: boolean): Ring {
  const cosLat = Math.cos((clat * Math.PI) / 180);
  const brg = (p: [number, number]): number => ((Math.atan2((p[0] - clon) * cosLat, p[1] - clat) * 180) / Math.PI + 360) % 360;
  const b0 = brg(from);
  const b1 = brg(to);
  let sweep = clockwise ? b1 - b0 : b0 - b1;
  if (sweep <= 0) sweep += 360;
  const R = 3440.065;
  const dLat = ((from[1] - clat) * Math.PI) / 180;
  const dLon = ((from[0] - clon) * Math.PI) / 180 * cosLat;
  const radiusNm = Math.hypot(dLat, dLon) * R;
  const n = Math.max(1, Math.ceil(sweep / ARC_STEP_DEG));
  const out: Ring = [];
  for (let i = 1; i < n; i++) out.push(destinationPoint(clon, clat, (b0 + (clockwise ? 1 : -1) * (sweep * i) / n + 360) % 360, radiusNm));
  out.push(to);
  return out;
}

/** One boundary (a list of `Avx` vertices) as a closed ring. Circles and arcs are densified. */
function avxRing(avx: XNode[]): Ring | null {
  const first = avx[0];
  if (first && txt(first, 'codeType') === 'CIR') {
    const lat = parseCoord(txt(first, 'geoLat'));
    const lon = parseCoord(txt(first, 'geoLong'));
    const r = Number(txt(first, 'valRadiusArc'));
    if (lat == null || lon == null || !(r > 0)) return null;
    const unit = txt(first, 'uomRadiusArc').toUpperCase();
    const nm = unit === 'KM' ? r / 1.852 : unit === 'MI' || unit === 'SM' ? r / 1.15078 : r;
    return circleRing(lon, lat, nm, 36);
  }
  const ring: Ring = [];
  const pointOf = (v: XNode | undefined): [number, number] | null => {
    const lat = v ? parseCoord(txt(v, 'geoLat')) : null;
    const lon = v ? parseCoord(txt(v, 'geoLong')) : null;
    return lat == null || lon == null ? null : [lon, lat];
  };
  const push = (pt: [number, number]): void => {
    const last = ring[ring.length - 1];
    if (!last || last[0] !== pt[0] || last[1] !== pt[1]) ring.push(pt);
  };
  for (let i = 0; i < avx.length; i++) {
    const v = avx[i];
    const type = txt(v, 'codeType');
    const pt = pointOf(v);
    if (type === 'CWA' || type === 'CCA') {
      const clat = parseCoord(txt(v, 'geoLatArc'));
      const clon = parseCoord(txt(v, 'geoLongArc'));
      if (clat != null && clon != null && ring.length > 0) {
        // Live arc vertices carry only the arc centre: the arc runs from the previous vertex to the next one
        // (the first vertex when this is the last). A vertex that does carry its own point is the arc's end.
        const end = pt ?? pointOf(avx[i + 1]) ?? pointOf(avx[0]);
        if (end) {
          for (const q of arcPoints(ring[ring.length - 1], end, clon, clat, type === 'CWA')) push(q);
          continue;
        }
      }
    }
    if (pt) push(pt);
  }
  if (ring.length < 3) return null;
  const a = ring[0];
  const z = ring[ring.length - 1];
  if (a[0] !== z[0] || a[1] !== z[1]) ring.push([a[0], a[1]]);
  return ring.length >= 4 ? ring : null;
}

function areaLimit(area: XNode, side: 'Upper' | 'Lower'): Limit {
  const value = txt(area, `valDistVer${side}`);
  const code = txt(area, `codeDistVer${side}`);
  const uom = txt(area, `uomDistVer${side}`);
  // Unspecified upper limits in XNOTAM are sometimes spelled "UNL" or left empty; makeLimit maps NaN to UNL.
  const limit = makeLimit({ value, uom, code }, side === 'Upper' ? 'upper' : 'lower');
  // Zero feet above ground is the surface, whichever code spelled it.
  return limit.ft === 0 && limit.ref === 'AGL' ? { ...limit, ref: 'SFC' } : limit;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'area';

export function parseXnotam(xml: string, notamId: string, type: string, version: string, fetchedAt: string): PieceBody {
  const doc = parseXml(xml.replace(/^\uFEFF/, ''));
  const not = kid(kid(kid(kid(doc, 'XNOTAM-Update'), 'Group'), 'Add'), 'Not');
  const tfr = kid(not, 'TfrNot');
  const groups = kids(tfr, 'TFRAreaGroup');
  if (!not || !tfr || groups.length === 0) throw new UpstreamError('XNOTAM: no TFR area group');

  const topStart = utc(txt(not, 'dateEffective'));
  const topEnd = utc(txt(not, 'dateExpire'));
  const issued = utc(txt(path(not, 'NotUid'), 'dateIssued'));
  const notamText = (txt(not, 'txtDescrUSNS') || txt(not, 'txtDescrTraditional')).replace(/\s+/g, ' ').trim();
  const attrs: Record<string, string | number> = { notamText };
  const facility = txt(not, 'codeFacility');
  const city = txt(path(not, 'AffLocGroup'), 'txtNameCity');
  const state = txt(path(not, 'AffLocGroup'), 'txtNameUSState');
  const localName = txt(path(not, 'NotUid'), 'txtLocalName');
  if (facility) attrs.facility = facility;
  if (city) attrs.city = city;
  if (state) attrs.state = state;
  if (localName) attrs.localName = localName;
  if (issued) attrs.issued = issued;

  const features: Feature[] = [];
  const used = new Set<string>();
  // A multi-area TFR repeats TFRAreaGroup per area; ids are only unique within one group.
  for (const group of groups) {
    const merged = new Map<string, XNode>();
    for (const m of kids(group, 'abdMergedArea')) {
      const id = txt(path(m, 'AbdUid', 'AseUid'), 'codeId');
      if (id) merged.set(id, m);
    }
    const shapes = new Map<string, XNode>();
    for (const s of kids(group, 'aseShapes')) shapes.set(txt(kid(s, 'AseUid'), 'codeId'), s);
    const parentOf = new Map<string, string>();
    for (const a of kids(group, 'Aac')) {
      parentOf.set(txt(path(a, 'AacUid', 'AseUidChi'), 'codeId'), txt(path(a, 'AacUid', 'AseUidPar'), 'codeId'));
    }
    for (const area of kids(group, 'aseTFRArea')) {
      const areaId = txt(path(area, 'AseUid'), 'codeId');
      const name = txt(area, 'txtName') || `Area ${features.length + 1}`;
      const shape = shapes.get(parentOf.get(areaId) ?? '');
      const shapeAvx = shape ? kids(path(shape, 'Abd') ?? shape, 'Avx') : [];
      const mergedAvx = kids(merged.get(areaId), 'Avx');
      const ring = avxRing(mergedAvx.length ? mergedAvx : shapeAvx);
      if (!ring) continue; // an area with no usable boundary cannot be drawn; its text is still on the other features

      const sched = kid(area, 'ScheduleGroup');
      const start = utc(txt(sched, 'dateEffective')) ?? topStart;
      const end = utc(txt(sched, 'dateExpire')) ?? topEnd;
      const times: { start?: string; end?: string } = {};
      if (start) times.start = start;
      if (end) times.end = end;

      const areaAttrs = { ...attrs };
      if (shapeAvx[0] && txt(shapeAvx[0], 'codeType') === 'CIR') {
        const r = Number(txt(shapeAvx[0], 'valRadiusArc'));
        if (r > 0) areaAttrs.circleRadiusNm = r;
    }

    let key = slug(name);
    while (used.has(key)) key += '-x';
    used.add(key);
    const id = `tfr/detail/${notamId}#${key}`;
    features.push({
      type: 'Feature',
      id,
      geometry: roundGeometry(unwrapGeometry({ type: 'Polygon', coordinates: [ring] })),
      properties: { id, layer: 'tfr', notamId, name, type, lower: areaLimit(area, 'Lower'), upper: areaLimit(area, 'Upper'), times, attrs: areaAttrs },
    });
    }
  }
  const body: PieceBody = { piece: `tfr/detail/${notamId}`, version, fetchedAt, features };
  // A valid XNOTAM with no drawable boundary is a real answer (the list already marks it hasShape 0): cache it empty.
  if (features.length === 0) body.partial = 'no boundary published';
  return body;
}

// ---------- tfr/detail ----------

export interface TfrDetailParams {
  /** FAA NOTAM id as on tfr.faa.gov, "6/9880". */
  notamId: string;
}

async function listEntryFor(p: TfrDetailParams, ctx: SourceContext): Promise<ListEntry> {
  const e = (await fetchList(ctx)).find((x) => x.notamId === p.notamId);
  if (!e || !e.modAbsTime) throw new PieceGoneError(`TFR ${p.notamId} is not in the current list`);
  return e;
}

export const tfrDetailSource: PieceSource<TfrDetailParams> = {
  name: 'tfr-detail',
  host: TFR_HOST,
  match(pieceId) {
    // Bounded digits: the id space an anonymous client can mint stays small (see also the list gate in store.ts).
    const m = /^tfr\/detail\/(\d{1,2}\/\d{1,6})$/.exec(pieceId);
    return m ? { notamId: m[1] } : null;
  },
  checkIntervalMs: () => 4 * 60_000,
  async version(p: TfrDetailParams, ctx: SourceContext): Promise<string | null> {
    return (await listEntryFor(p, ctx)).modAbsTime;
  },
  async load(p: TfrDetailParams, ctx: SourceContext): Promise<PieceBody> {
    const entry = await listEntryFor(p, ctx);
    const res = await fetchUpstream(ctx, `${BASE}/download/detail_${notamIdToFileKey(p.notamId)}.xml`);
    const xml = await res.text();
    return parseXnotam(xml, p.notamId, entry.type, entry.modAbsTime, ctx.now().toISOString());
  },
};

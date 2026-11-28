/**
 * NASR 28-day subscription CSV zips (PLAN 3.2, gap-fill only). Owner: W3.
 *
 *   nasr/apt  nasr/frq  nasr/nav  nasr/mtr  nasr/pja
 *
 * `apt`, `frq` and `nav` are table-only: `geometry: null`, joined in the client by
 * `ident`. `mtr` returns centerline geometry for the VR routes ArcGIS lacks. `pja` returns
 * a Point per drop zone with `attrs.radiusNm` (the point renderer draws points; the ring is
 * `circleRing(lon, lat, radiusNm)` in shared/geo.ts, available to whoever wants it).
 *
 * version() = cycle date "YYYY-MM-DD" of the cycle in effect now (not the newest zip on the
 * server: the next cycle is posted weeks early). Each feature id is `<pieceId>#<key>`.
 */
import { strFromU8, unzipSync } from 'fflate';
import type { Feature, FeatureGeometry, Limit, PieceBody, Props } from '../../shared/contract';
import { unwrapLon } from '../../shared/geo';
import { layerIdForPiece } from '../../shared/layers';
import { makeLimit } from '../../shared/limit';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchUpstream, UpstreamError } from './http';

export const NASR_HOST = 'nfdc.faa.gov';
export type NasrProduct = 'apt' | 'frq' | 'nav' | 'mtr' | 'pja';
export interface NasrParams {
  product: NasrProduct;
}

// ---------------------------------------------------------------------------------------------
// Cycle dates

/** A known effective date; every cycle is this plus a multiple of 28 days. */
export const CYCLE_ANCHOR = '2026-11-26';
const DAY_MS = 86_400_000;
const CYCLE_MS = 28 * DAY_MS;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The cycle effective at `now`, as "YYYY-MM-DD" (UTC). */
export function currentCycle(now: Date): string {
  const anchor = Date.parse(CYCLE_ANCHOR);
  const n = Math.floor((now.getTime() - anchor) / CYCLE_MS);
  return new Date(anchor + n * CYCLE_MS).toISOString().slice(0, 10);
}

/** The cycle `offset` cycles after (negative: before) the given cycle date. */
export function shiftCycle(cycle: string, offset: number): string {
  return new Date(Date.parse(cycle) + offset * CYCLE_MS).toISOString().slice(0, 10);
}

export const NASR_PRODUCT_CODE: Record<NasrProduct, string> = { apt: 'APT', frq: 'FRQ', nav: 'NAV', mtr: 'MTR', pja: 'PJA' };

/** `https://nfdc.faa.gov/webContent/28DaySub/extra/26_Nov_2026_NAV_CSV.zip` */
export function nasrZipUrl(cycle: string, product: NasrProduct): string {
  const [y, m, d] = cycle.split('-');
  return `https://${NASR_HOST}/webContent/28DaySub/extra/${d}_${MONTHS[Number(m) - 1]}_${y}_${NASR_PRODUCT_CODE[product]}_CSV.zip`;
}

/** The FAA index page (a different host than the zips; used only when the computed cycle 404s). */
export const NASR_INDEX_URL = 'https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/';

/** Date of the link under the "Current" heading of the index page, or null. */
export function parseCurrentCycleLink(html: string): string | null {
  const h = /<h2[^>]*>\s*Current\s*<\/h2>/i.exec(html);
  if (!h) return null;
  const m = /NASR_Subscription\/(\d{4}-\d{2}-\d{2})/.exec(html.slice(h.index + h[0].length, h.index + h[0].length + 1500));
  return m ? m[1] : null;
}

/** GET with a one byte range: HEAD returns 503 on this host. Resolves to whether the zip exists. */
async function zipExists(ctx: SourceContext, url: string): Promise<boolean> {
  try {
    const res = await fetchUpstream(ctx, url, { headers: { Range: 'bytes=0-0' } });
    await res.body?.cancel(); // a server that ignores Range would otherwise send the whole zip
    return true;
  } catch (e) {
    if (e instanceof UpstreamError && e.status === 404) return false;
    throw e;
  }
}

const RESOLVE_TTL_MS = 10 * 60_000;
const INDEX_TTL_MS = 24 * 3600_000;
interface Memo<T> {
  at: number;
  p: Promise<T>;
}
let resolved = new WeakMap<object, Map<string, Memo<string>>>();
let scraped = new WeakMap<object, Memo<string | null>>();

/** Test hook. */
export function resetNasrCaches(): void {
  resolved = new WeakMap();
  scraped = new WeakMap();
}

/**
 * The cycle to serve: the computed one if its zip exists, else the index page's "Current" link.
 * Memoized per product for 10 minutes, so the version() check and the load() that follows it probe once.
 * The index page is on www.faa.gov, outside this host's concurrency cap, so it is scraped at most once a day.
 */
export function resolveCycle(product: NasrProduct, ctx: SourceContext): Promise<string> {
  const now = ctx.now().getTime();
  let byProduct = resolved.get(ctx.env);
  if (!byProduct) resolved.set(ctx.env, (byProduct = new Map()));
  const hit = byProduct.get(product);
  if (hit && now - hit.at < RESOLVE_TTL_MS) return hit.p;
  const p = resolveCycleUncached(product, ctx);
  byProduct.set(product, { at: now, p });
  p.catch(() => byProduct!.delete(product));
  return p;
}

function currentFromIndex(ctx: SourceContext): Promise<string | null> {
  const now = ctx.now().getTime();
  const hit = scraped.get(ctx.env);
  if (hit && now - hit.at < INDEX_TTL_MS) return hit.p;
  const p = fetchUpstream(ctx, NASR_INDEX_URL)
    .then((res) => res.text())
    .then(parseCurrentCycleLink);
  scraped.set(ctx.env, { at: now, p });
  p.then((v) => v === null && scraped.delete(ctx.env), () => scraped.delete(ctx.env));
  return p;
}

async function resolveCycleUncached(product: NasrProduct, ctx: SourceContext): Promise<string> {
  const computed = currentCycle(ctx.now());
  if (await zipExists(ctx, nasrZipUrl(computed, product))) return computed;
  const link = await currentFromIndex(ctx);
  if (!link) throw new UpstreamError(`NASR zip for ${computed} is missing and the index page has no Current link`, undefined, NASR_INDEX_URL);
  if (link !== computed && (await zipExists(ctx, nasrZipUrl(link, product)))) return link;
  throw new UpstreamError(`NASR zip not found for cycle ${computed} or ${link}`, 404, nasrZipUrl(computed, product));
}

// ---------------------------------------------------------------------------------------------
// Zip and CSV

/** Largest entry inflated: APT_BASE.csv is about 46 MB, and the isolate has 128 MB. */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
/** Largest zip buffered (APT is 8.5 MB). */
export const MAX_ZIP_BYTES = 32 * 1024 * 1024;

/** Inflates only the named entries; fflate skips (never decompresses) everything the filter rejects. */
export function readZipEntries(zip: Uint8Array, names: string[]): Record<string, string> {
  const want = new Set(names);
  const files = unzipSync(zip, {
    filter: (f) => {
      if (!want.has(f.name)) return false;
      if (f.originalSize > MAX_ENTRY_BYTES) throw new Error(`NASR zip entry ${f.name} inflates to ${f.originalSize} bytes (limit ${MAX_ENTRY_BYTES})`);
      return true;
    },
  });
  const out: Record<string, string> = {};
  for (const n of names) {
    const data = files[n];
    if (!data) throw new Error(`NASR zip has no entry ${n}`);
    out[n] = strFromU8(data);
  }
  return out;
}

/** RFC 4180 reader (quoted fields, "" escapes, newlines inside quotes) returning one object per row. */
export function parseCsv(text: string, keep?: readonly string[]): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    let field: string;
    if (text.charCodeAt(i) === 34) {
      field = '';
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) throw new Error('unterminated quoted CSV field');
        field += text.slice(i, q);
        if (text.charCodeAt(q + 1) === 34) {
          field += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
    } else {
      let j = i;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === 44 || c === 10 || c === 13) break;
        j++;
      }
      field = text.slice(i, j);
      i = j;
    }
    row.push(field);
    const c = text.charCodeAt(i);
    if (c === 44) {
      i++;
      if (i >= n) row.push('');
    } else {
      if (c === 13) i++;
      if (text.charCodeAt(i) === 10) i++;
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  const header = rows.shift();
  if (!header) return [];
  const wanted = keep ? new Set(keep) : null;
  return rows
    .filter((r) => r.length > 1 || r[0] !== '')
    .map((r) => {
      const o: Record<string, string> = {};
      for (let k = 0; k < header.length; k++) if (!wanted || wanted.has(header[k])) o[header[k]] = r[k] ?? '';
      return o;
    });
}

// ---------------------------------------------------------------------------------------------
// Normalizers. Pure: (csv text) -> features. Empty upstream cells are left out of `attrs`.

type Attrs = Record<string, string | number>;

function num(s: string | undefined): number | null {
  if (s == null || s.trim() === '') return null;
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

function put(attrs: Attrs, key: string, v: string | number | null | undefined): void {
  if (v == null || v === '') return;
  attrs[key] = typeof v === 'string' ? v.trim() : v;
}

function makeFeature(pieceId: string, key: string, geometry: FeatureGeometry | null, props: Omit<Props, 'id' | 'layer'>): Feature {
  const id = `${pieceId}#${key}`;
  return {
    type: 'Feature',
    id,
    geometry,
    properties: { id, layer: layerIdForPiece(pieceId) ?? '', ...props },
  };
}

/** Keys are not guaranteed unique upstream (a NAVAID id repeats per type); a suffix keeps feature ids unique. */
function uniqueKeys(): (key: string, ...alts: string[]) => string {
  const seen = new Set<string>();
  return (key, ...alts) => {
    let k = key;
    for (const a of alts) {
      if (!seen.has(k)) break;
      k = `${k}/${a}`;
    }
    for (let i = 2; seen.has(k); i++) k = `${key}/${i}`;
    seen.add(k);
    return k;
  };
}

/** APT_BASE.csv: tower flag, use and elevation. Joined to ArcGIS airports on ident = ARPT_ID. */
export function normalizeApt(csv: string): Feature[] {
  const unique = uniqueKeys();
  // 19.5k rows by ~100 columns: keeping only what is read halves the memory of the largest parse.
  return parseCsv(csv, ['ARPT_ID', 'SITE_NO', 'ARPT_NAME', 'SITE_TYPE_CODE', 'ICAO_ID', 'CITY', 'STATE_CODE', 'ELEV', 'FACILITY_USE_CODE', 'OWNERSHIP_TYPE_CODE', 'TWR_TYPE_CODE', 'ARPT_STATUS', 'RESP_ARTCC_ID'])
    .filter((r) => r.ARPT_ID)
    .map((r) => {
      const attrs: Attrs = {};
      put(attrs, 'icao', r.ICAO_ID);
      put(attrs, 'city', r.CITY);
      put(attrs, 'state', r.STATE_CODE);
      put(attrs, 'elevFt', num(r.ELEV));
      put(attrs, 'use', r.FACILITY_USE_CODE);
      put(attrs, 'ownership', r.OWNERSHIP_TYPE_CODE);
      const tower = r.TWR_TYPE_CODE.trim();
      put(attrs, 'towerType', tower);
      attrs.towered = tower !== '' && tower !== 'NON-ATCT' ? 1 : 0;
      put(attrs, 'status', r.ARPT_STATUS);
      put(attrs, 'artcc', r.RESP_ARTCC_ID);
      return makeFeature('nasr/apt', unique(r.ARPT_ID, r.SITE_NO), null, {
        ident: r.ARPT_ID,
        name: r.ARPT_NAME,
        type: r.SITE_TYPE_CODE,
        attrs,
      });
    });
}

const FRQ_SITE_TYPES = new Set(['AIRPORT', 'HELIPORT', 'SEAPLANE BASE', 'ULTRALIGHT', 'GLIDERPORT', 'BALLOONPORT']);
/** FREQ_USE prefix -> attrs key. Everything else (STAR/DP names, class B/C, emergency, ramp, military) is dropped. */
const FRQ_USES: [RegExp, string][] = [
  [/^CTAF/, 'ctaf'],
  [/^UNICOM/, 'unicom'],
  [/^LCL/, 'tower'],
  [/^GND/, 'ground'],
  [/^CD(\/|$)/, 'clearance'],
  [/^(D-)?ATIS/, 'atis'],
  [/^APCH/, 'approach'],
  [/^DEP/, 'departure'],
];
/** Above this MHz the frequency is UHF military; pilots of light aircraft cannot use it. */
const MAX_CIVIL_MHZ = 200;

/** FRQ.csv: one feature per serviced airport, frequencies grouped by use ("118.75, 119.1"). */
export function normalizeFrq(csv: string): Feature[] {
  const byApt = new Map<string, { name: string; groups: Map<string, string[]> }>();
  for (const r of parseCsv(csv)) {
    const apt = r.SERVICED_FACILITY;
    if (!apt || !FRQ_SITE_TYPES.has(r.SERVICED_SITE_TYPE)) continue;
    const mhz = num(r.FREQ);
    if (mhz == null || mhz >= MAX_CIVIL_MHZ) continue;
    const use = r.FREQ_USE.trim().toUpperCase();
    const key = FRQ_USES.find(([re]) => re.test(use))?.[1];
    if (!key) continue;
    let e = byApt.get(apt);
    if (!e) byApt.set(apt, (e = { name: r.SERVICED_FAC_NAME, groups: new Map() }));
    const list = e.groups.get(key) ?? [];
    if (!list.includes(r.FREQ)) list.push(r.FREQ);
    e.groups.set(key, list);
  }
  return [...byApt].map(([apt, e]) => {
    const attrs: Attrs = {};
    for (const [k, list] of e.groups) attrs[k] = list.join(', ');
    return makeFeature('nasr/frq', apt, null, { ident: apt, name: e.name, type: 'FRQ', attrs });
  });
}

/** NAV_BASE.csv: frequency, channel, status. Joined on ident = NAV_ID (not unique: a VOR/DME and its VOT can share one). */
export function normalizeNav(csv: string): Feature[] {
  const unique = uniqueKeys();
  return parseCsv(csv)
    .filter((r) => r.NAV_ID)
    .map((r) => {
      const attrs: Attrs = {};
      put(attrs, 'navType', r.NAV_TYPE);
      put(attrs, 'status', r.NAV_STATUS);
      put(attrs, 'freq', r.FREQ);
      put(attrs, 'channel', r.CHAN);
      put(attrs, 'elevFt', num(r.ELEV));
      put(attrs, 'city', r.CITY);
      put(attrs, 'state', r.STATE_CODE);
      put(attrs, 'artcc', r.HIGH_ALT_ARTCC_ID || r.LOW_ALT_ARTCC_ID);
      put(attrs, 'ndbClass', r.NDB_CLASS_CODE);
      return makeFeature('nasr/nav', unique(r.NAV_ID, r.NAV_TYPE, r.STATE_CODE), null, {
        ident: r.NAV_ID,
        name: r.NAME,
        type: r.NAV_TYPE,
        attrs,
      });
    });
}

/** Only VR routes: ArcGIS MTRSegment already has the IR and SR routes (PLAN 3.2). */
const MTR_ROUTE_TYPES = new Set(['VR']);

/** MTR_BASE + MTR_PT: the centerline of each route as LineString (MultiLineString where a route branches). No altitudes: NASR keeps them in free text. */
export function normalizeMtr(baseCsv: string, ptCsv: string): Feature[] {
  const routes = new Map<string, { type: string; id: string; artcc: string; timeOfUse: string }>();
  for (const r of parseCsv(baseCsv)) {
    if (MTR_ROUTE_TYPES.has(r.ROUTE_TYPE_CODE)) routes.set(r.ROUTE_TYPE_CODE + r.ROUTE_ID, { type: r.ROUTE_TYPE_CODE, id: r.ROUTE_ID, artcc: r.ARTCC, timeOfUse: r.TIME_OF_USE });
  }
  interface Pt {
    seq: number;
    id: string;
    next: string;
    pos: [number, number];
  }
  const points = new Map<string, Pt[]>();
  for (const r of parseCsv(ptCsv)) {
    const key = r.ROUTE_TYPE_CODE + r.ROUTE_ID;
    const lat = num(r.LAT_DECIMAL);
    const lon = num(r.LONG_DECIMAL);
    if (!routes.has(key) || lat == null || lon == null) continue;
    const list = points.get(key) ?? [];
    list.push({ seq: Number(r.ROUTE_PT_SEQ), id: r.ROUTE_PT_ID, next: r.NEXT_ROUTE_PT_ID, pos: [unwrapLon(lon), lat] });
    points.set(key, list);
  }
  const features: Feature[] = [];
  for (const [key, list] of points) {
    list.sort((a, b) => a.seq - b.seq);
    // Chain consecutive point->next segments into lines; a route that forks (or repeats a point id) starts a new line.
    const lines: [number, number][][] = [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p.next) continue;
      const q = list[i + 1]?.id === p.next ? list[i + 1] : list.find((c) => c.id === p.next && c.seq > p.seq);
      if (!q) continue;
      const last = lines[lines.length - 1];
      const end = last?.[last.length - 1];
      if (last && end![0] === p.pos[0] && end![1] === p.pos[1]) last.push(q.pos);
      else lines.push([p.pos, q.pos]);
    }
    if (!lines.length) continue;
    const route = routes.get(key)!;
    const attrs: Attrs = {};
    put(attrs, 'artcc', route.artcc);
    put(attrs, 'timeOfUse', route.timeOfUse);
    const geometry: FeatureGeometry = lines.length === 1 ? { type: 'LineString', coordinates: lines[0] } : { type: 'MultiLineString', coordinates: lines };
    features.push(makeFeature('nasr/mtr', key, geometry, { ident: key, name: key, type: route.type, attrs }));
  }
  return features;
}

/** Used when PJA_RADIUS is blank (the FAA publishes a 3 NM default for those). `attrs.radiusDefaulted` marks them. */
export const PJA_DEFAULT_RADIUS_NM = 3;

/** PJA_BASE.csv: one Point per drop zone, `attrs.radiusNm`, and its altitude ceiling. */
export function normalizePja(csv: string): Feature[] {
  const unique = uniqueKeys();
  const out: Feature[] = [];
  for (const r of parseCsv(csv)) {
    const lat = num(r.LAT_DECIMAL);
    const lon = num(r.LONG_DECIMAL);
    if (!r.PJA_ID || lat == null || lon == null) continue;
    const radius = num(r.PJA_RADIUS);
    const attrs: Attrs = { radiusNm: radius ?? PJA_DEFAULT_RADIUS_NM };
    if (radius == null) attrs.radiusDefaulted = 1;
    put(attrs, 'city', r.CITY);
    put(attrs, 'state', r.STATE_CODE);
    put(attrs, 'airport', r.ARPT_ID);
    put(attrs, 'timeOfUse', r.TIME_OF_USE);
    put(attrs, 'use', r.PJA_USE);
    put(attrs, 'user', r.PJA_USER);
    put(attrs, 'description', r.DESCRIPTION);
    put(attrs, 'remark', r.REMARK);
    const code = r.MAX_ALTITUDE_TYPE_CODE.trim().toUpperCase();
    const upper: Limit =
      code === 'UNR' || num(r.MAX_ALTITUDE) == null
        ? { ft: null, ref: 'UNL', raw: code || 'UNR' }
        : makeLimit({ value: r.MAX_ALTITUDE, uom: 'FT', code: code === 'AGL' ? 'AGL' : 'MSL' }, 'upper');
    out.push(
      makeFeature('nasr/pja', unique(r.PJA_ID), { type: 'Point', coordinates: [unwrapLon(lon), lat] }, {
        ident: r.PJA_ID,
        name: r.DROP_ZONE_NAME || r.CITY,
        type: 'PJA',
        lower: { ft: 0, ref: 'SFC', raw: '0 FT SFC' },
        upper,
        attrs,
      }),
    );
  }
  return out;
}

/** Zip entries each product needs; everything else in the archive is never inflated. */
const ENTRIES: Record<NasrProduct, string[]> = {
  apt: ['APT_BASE.csv'],
  frq: ['FRQ.csv'],
  nav: ['NAV_BASE.csv'],
  mtr: ['MTR_BASE.csv', 'MTR_PT.csv'],
  pja: ['PJA_BASE.csv'],
};

/** Zip bytes -> features. Exported so tests (and fixtures) need no network. */
export function normalizeNasrZip(product: NasrProduct, zip: Uint8Array): Feature[] {
  const f = readZipEntries(zip, ENTRIES[product]);
  switch (product) {
    case 'apt':
      return normalizeApt(f['APT_BASE.csv']);
    case 'frq':
      return normalizeFrq(f['FRQ.csv']);
    case 'nav':
      return normalizeNav(f['NAV_BASE.csv']);
    case 'mtr':
      return normalizeMtr(f['MTR_BASE.csv'], f['MTR_PT.csv']);
    case 'pja':
      return normalizePja(f['PJA_BASE.csv']);
  }
}

export const nasrSource: PieceSource<NasrParams> = {
  name: 'nasr',
  host: NASR_HOST,
  match(pieceId) {
    const m = /^nasr\/(apt|frq|nav|mtr|pja)$/.exec(pieceId);
    return m ? { product: m[1] as NasrProduct } : null;
  },
  checkIntervalMs: () => 6 * 3600_000,
  async version(p: NasrParams, ctx: SourceContext): Promise<string | null> {
    return resolveCycle(p.product, ctx);
  },
  async load(p: NasrParams, ctx: SourceContext): Promise<PieceBody> {
    const cycle = await resolveCycle(p.product, ctx);
    const res = await fetchUpstream(ctx, nasrZipUrl(cycle, p.product));
    const length = Number(res.headers.get('Content-Length'));
    if (length > MAX_ZIP_BYTES) {
      await res.body?.cancel();
      throw new UpstreamError(`NASR ${p.product} zip is ${length} bytes (limit ${MAX_ZIP_BYTES})`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_ZIP_BYTES) throw new UpstreamError(`NASR ${p.product} zip is ${bytes.length} bytes (limit ${MAX_ZIP_BYTES})`);
    const features = normalizeNasrZip(p.product, bytes);
    if (!features.length) throw new Error(`NASR ${p.product} ${cycle} produced no features`);
    return { piece: `nasr/${p.product}`, version: cycle, fetchedAt: ctx.now().toISOString(), features };
  },
};

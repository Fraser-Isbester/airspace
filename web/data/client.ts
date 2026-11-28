/**
 * Data client. Owner: W9.
 *
 * Implements `DataClientFactory` (web/types.ts): fetch the manifest; for each enabled layer fetch the
 * pieces in its zoom window (shared/zoom.ts `pieceActiveAtZoom`); tiled templates (`tileDeg`) request at most
 * `maxTilesPerLayer` (24) tiles in view, SW corners snapped with `Math.floor(v / tileDeg) * tileDeg`,
 * ids from `fillTemplate` (shared/layers.ts), else status 'zoom-in'; 202 and 503 poll with backoff
 * (honour `retryAfterMs`, never hammer); 200 caches by id+version.
 *
 * Joins (D13, all pure rules in shared/): fill `groundFt` from the `airports` piece
 * (`airportGroundIndex`, `groundFtFor`); enrich pieces merge into `enriched[pieceId]` by the PieceRef
 * `joinKey` (SUA through `suaJoinKey`; one-to-many rows become `windows`); a loaded `tfr/detail/<id>` replaces
 * the outline for that `notamId` (`fromDetail: true`). Geometry layers never wait for enrichment.
 * Emits `manifest`, `status`, `data` events; `LayerData.revision` increases on every change.
 * Tests run against a mock `fetch` for 200, 202-then-200 and 503.
 */
import {
  API_PREFIX,
  HEADER_FETCHED_AT,
  HEADER_STALE,
  HEADER_VERSION,
  type Feature,
  type Limit,
  type LayerDef,
  type Manifest,
  type PieceBody,
  type PieceRef,
} from '../../shared/contract';
import { airportGroundIndex, groundFtFor } from '../../shared/join';
import { suaJoinKey } from '../../shared/keys';
import { fillTemplate } from '../../shared/layers';
import { trafficCircleFor, trafficPieceKey } from '../../shared/traffic';
import type { TimeWindow } from '../../shared/time';
import { pieceActiveAtZoom } from '../../shared/zoom';
import type {
  DataClient,
  DataClientFactory,
  DataClientOptions,
  DataEvents,
  JoinedFeature,
  JoinedProps,
  LayerData,
  LayerLoadState,
  LayerStatus,
  PieceStatusInfo,
  Viewport,
} from '../types';

const MAX_CONCURRENT = 6;
const MIN_DELAY_MS = 500;
const MAX_DELAY_MS = 60_000;
const STALE_RECHECK_MS = 30_000;
/** Live feeds (TTL of 1-5 minutes upstream) are re-requested this often while a layer wants them. */
const LIVE_REFRESH_MS = 3 * 60_000;
/** Aircraft positions: polled while the layer is on and the tile is in view. */
const TRAFFIC_REFRESH_MS = 10_000;
const isTraffic = (id: string): boolean => id.startsWith('traffic/');
const liveRefreshMs = (id: string): number => (isTraffic(id) ? TRAFFIC_REFRESH_MS : LIVE_REFRESH_MS);
const isLivePiece = (id: string): boolean => isTraffic(id) || id === 'tfr/index' || id === 'sua/schedule' || id.startsWith('wx/') || id.startsWith('tfr/detail/');
const NOT_FOUND_RETRY_MS = 300_000;
const NETWORK_BASE_MS = 2_000;

interface PieceRec {
  id: string;
  /** 'loading' covers queued, in flight and waiting for a poll. */
  state: 'loading' | 'ready' | 'failed';
  body?: PieceBody;
  version?: string;
  fetchedAt?: string;
  /** Client clock time of the last 200, for live-feed refresh. */
  loadedAtMs?: number;
  stale?: boolean;
  retryAtMs?: number;
  /** Consecutive non-200 answers, drives the backoff. */
  attempts: number;
  timer?: unknown;
  queued?: boolean;
  inflight?: boolean;
  waiters: { resolve: () => void; reject: (e: Error) => void }[];
}

interface Selection {
  /** Concrete piece ids and their refs, in layer order. */
  pieces: { id: string; ref: PieceRef }[];
  zoomIn: boolean;
  outsideZoom: boolean;
}

interface LayerRec {
  def: LayerDef;
  enabled: boolean;
  selection: Selection;
  revision: number;
  data: LayerData;
  status: LayerStatus;
  /** Signature of the ready inputs behind `data`, so unchanged inputs never bump the revision. */
  sig: string;
}

/** Tile SW corners (lat, lon) covering the viewport, nearest the centre first, or null when over `max`. */
export function selectTileCorners(vp: Viewport, deg: number, max: number): { lat: number; lon: number }[] | null {
  const south = Math.max(-90, vp.south);
  const north = Math.min(90, vp.north);
  const lat0 = Math.floor(south / deg);
  const lat1 = Math.max(lat0, Math.ceil(north / deg) - 1);
  const lon0 = Math.floor(vp.west / deg);
  const lon1 = Math.max(lon0, Math.ceil(vp.east / deg) - 1);
  const count = (lat1 - lat0 + 1) * (lon1 - lon0 + 1);
  if (!Number.isFinite(count) || count > max) return null;
  const cLat = (vp.south + vp.north) / 2;
  const cLon = (vp.west + vp.east) / 2;
  const out: { lat: number; lon: number; d: number }[] = [];
  for (let a = lat0; a <= lat1; a++) {
    for (let o = lon0; o <= lon1; o++) {
      const lat = Math.min(a * deg, 90 - deg);
      const lon = o * deg;
      if (lat < -90) continue;
      out.push({ lat, lon: lon >= 20 ? lon - 360 : lon, d: Math.hypot(lat + deg / 2 - cLat, lon + deg / 2 - cLon) });
    }
  }
  out.sort((x, y) => x.d - y.d);
  return out.map(({ lat, lon }) => ({ lat, lon }));
}

export const createDataClient: DataClientFactory = (options: DataClientOptions = {}): DataClient => {
  const baseUrl = (options.baseUrl ?? API_PREFIX).replace(/\/$/, '');
  const doFetch: typeof fetch = options.fetch ?? ((...a) => fetch(...a));
  const setT = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = options.now ?? (() => Date.now());
  const maxTiles = options.maxTilesPerLayer ?? 24;

  let manifest: Manifest | null = null;
  let viewport: Viewport | null = null;
  let disposed = false;
  const layers = new Map<string, LayerRec>();
  const pieces = new Map<string, PieceRec>();
  const detailWanted = new Set<string>();
  const queue: string[] = [];
  let running = 0;
  const listeners: { [K in keyof DataEvents]: Set<(p: DataEvents[K]) => void> } = {
    manifest: new Set(),
    status: new Set(),
    data: new Set(),
  };

  function emit<K extends keyof DataEvents>(event: K, payload: DataEvents[K]): void {
    for (const cb of [...listeners[event]] as ((p: DataEvents[K]) => void)[]) cb(payload);
  }

  const emptyStatus = (layerId: string, state: LayerLoadState, message?: string): LayerStatus => ({
    layerId,
    state,
    featureCount: 0,
    pieces: [],
    ...(message ? { message } : {}),
  });

  // ------------------------------------------------------------------ selection

  /** The traffic piece currently on screen. */
  let lastTrafficId: string | undefined;

  function select(def: LayerDef): Selection {
    const sel: Selection = { pieces: [], zoomIn: false, outsideZoom: false };
    if (!viewport) return sel;
    const zoom = viewport.zoom;
    if (!pieceActiveAtZoom(zoom, def, {})) {
      sel.outsideZoom = true;
      return sel;
    }
    for (const ref of def.pieces) {
      if (ref.role === 'detail' || !pieceActiveAtZoom(zoom, {}, ref)) continue;
      if (isTraffic(ref.id)) {
        // One circle around what the camera looks at: never a grid of tiles out to the horizon.
        const lat = viewport.centerLat ?? (viewport.south + viewport.north) / 2;
        const lon = viewport.centerLon ?? (viewport.west + viewport.east) / 2;
        const id = fillTemplate(ref.id, { key: trafficPieceKey(trafficCircleFor(lat, lon, zoom, viewport.widthPx, viewport.heightPx)) });
        sel.pieces.push({ id, ref });
        // Keep showing the previous circle until the new one has loaded, so panning does not blank the layer.
        if (lastTrafficId && lastTrafficId !== id && pieces.get(id)?.state !== 'ready' && pieces.get(lastTrafficId)?.state === 'ready') {
          sel.pieces.push({ id: lastTrafficId, ref });
        }
      } else if (ref.tileDeg) {
        const corners = selectTileCorners(viewport, ref.tileDeg, maxTiles);
        if (!corners) {
          sel.zoomIn = true;
          continue;
        }
        for (const c of corners) sel.pieces.push({ id: fillTemplate(ref.id, c), ref });
      } else {
        sel.pieces.push({ id: ref.id, ref });
      }
    }
    return sel;
  }

  function detailRef(def: LayerDef): PieceRef | undefined {
    return def.pieces.find((p) => p.role === 'detail');
  }

  function detailIds(def: LayerDef): string[] {
    const ref = detailRef(def);
    return ref ? [...detailWanted].filter((id) => matchesTemplate(ref.id, id)) : [];
  }

  function matchesTemplate(template: string, id: string): boolean {
    const prefix = template.slice(0, template.indexOf('{'));
    return id.startsWith(prefix);
  }

  function neededIds(): Set<string> {
    const s = new Set<string>(detailWanted);
    for (const l of layers.values()) {
      if (!l.enabled || !l.def.enabled) continue;
      for (const p of l.selection.pieces) s.add(p.id);
    }
    return s;
  }

  // ------------------------------------------------------------------ fetching

  function rec(id: string): PieceRec {
    let r = pieces.get(id);
    if (!r) {
      r = { id, state: 'loading', attempts: 0, waiters: [] };
      pieces.set(id, r);
    }
    return r;
  }

  function schedule(r: PieceRec, delayMs: number): void {
    if (r.timer !== undefined) clearT(r.timer);
    const d = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, delayMs));
    r.timer = setT(() => {
      r.timer = undefined;
      if (disposed) return;
      // Polling stops for pieces nothing wants any more; the record stays so a later request resumes.
      if (!neededIds().has(r.id)) return;
      enqueue(r);
    }, d);
  }

  function enqueue(r: PieceRec): void {
    if (r.queued || r.inflight) return;
    r.queued = true;
    queue.push(r.id);
    pump();
  }

  function pump(): void {
    while (!disposed && running < MAX_CONCURRENT && queue.length) {
      const id = queue.shift()!;
      const r = pieces.get(id)!;
      r.queued = false;
      running++;
      r.inflight = true;
      void fetchPiece(r).finally(() => {
        running--;
        r.inflight = false;
        pump();
      });
    }
  }

  /** Makes sure a needed piece is on its way, without refetching, hammering or duplicating. */
  function ensure(id: string): void {
    const r = rec(id);
    if (r.state === 'ready') {
      if (r.timer === undefined && !r.inflight && !r.queued) {
        if (r.stale) schedule(r, STALE_RECHECK_MS);
        else if (isLivePiece(id)) schedule(r, (r.loadedAtMs ?? now()) + liveRefreshMs(id) - now());
      }
      return;
    }
    if (r.timer !== undefined || r.inflight || r.queued) return;
    const wait = (r.retryAtMs ?? 0) - now();
    if (wait > 0) schedule(r, wait);
    else enqueue(r);
  }

  async function readJson<T>(res: Response): Promise<Partial<T>> {
    try {
      return (await res.json()) as Partial<T>;
    } catch {
      return {};
    }
  }

  async function fetchPiece(r: PieceRec): Promise<void> {
    let touched = false;
    try {
      let res: Response;
      try {
        res = await doFetch(`${baseUrl}/pieces/${r.id}`);
      } catch {
        if (disposed) return;
        r.attempts++;
        const delay = Math.min(MAX_DELAY_MS, NETWORK_BASE_MS * 2 ** (r.attempts - 1));
        fail(r, now() + delay, 'network error');
        schedule(r, delay);
        touched = true;
        return;
      }
      if (disposed) return;
      if (res.status === 200) {
        const body = (await res.json()) as PieceBody;
        r.body = body;
        r.version = res.headers.get(HEADER_VERSION) ?? body.version;
        r.fetchedAt = res.headers.get(HEADER_FETCHED_AT) ?? body.fetchedAt;
        r.stale = res.headers.get(HEADER_STALE) === '1';
        r.state = 'ready';
        r.loadedAtMs = now();
        r.attempts = 0;
        r.retryAtMs = undefined;
        for (const w of r.waiters.splice(0)) w.resolve();
        if (r.stale) schedule(r, STALE_RECHECK_MS);
        else if (isLivePiece(r.id)) schedule(r, liveRefreshMs(r.id));
        touched = true;
        return;
      }
      r.attempts++;
      if (res.status === 202) {
        const b = await readJson<{ retryAfterMs: number }>(res);
        if (!r.body) r.state = 'loading'; // a piece already on screen stays on screen while it refreshes
        // Mild growth on repeated 202s so a slow load is not polled at the server's minimum forever.
        const delay = Math.min(MAX_DELAY_MS, (b.retryAfterMs ?? 2000) * 1.5 ** Math.min(r.attempts - 1, 6));
        r.retryAtMs = undefined;
        schedule(r, delay);
      } else if (res.status === 503) {
        const b = await readJson<{ retryAfterMs: number; retryAtMs: number }>(res);
        const delay = Math.max(b.retryAfterMs ?? 10_000, (b.retryAtMs ?? 0) - now());
        fail(r, now() + delay, 'upstream load failed');
        schedule(r, delay);
      } else {
        const delay = res.status === 404 ? NOT_FOUND_RETRY_MS : Math.min(MAX_DELAY_MS, NETWORK_BASE_MS * 2 ** (r.attempts - 1));
        fail(r, now() + delay, `HTTP ${res.status}`);
        schedule(r, delay);
      }
      touched = true;
    } catch {
      // A body that would not parse is treated like a failed load.
      if (disposed) return;
      r.attempts++;
      const delay = Math.min(MAX_DELAY_MS, NETWORK_BASE_MS * 2 ** (r.attempts - 1));
      fail(r, now() + delay, 'bad response');
      schedule(r, delay);
      touched = true;
    } finally {
      if (touched && !disposed) refreshAffected(r.id);
    }
  }

  function fail(r: PieceRec, retryAtMs: number, reason: string): void {
    // Keep old data when a refresh fails: the piece stays usable, just stale.
    if (r.body) {
      r.stale = true;
      r.state = 'ready';
      return;
    }
    r.state = 'failed';
    r.retryAtMs = retryAtMs;
    for (const w of r.waiters.splice(0)) w.reject(new Error(reason));
  }

  // ------------------------------------------------------------------ joins

  function toWindow(f: Feature): TimeWindow | null {
    const t = f.properties.times;
    if (!t || (!t.start && !t.end)) return null;
    return { ...(t.start ? { start: t.start } : {}), ...(t.end ? { end: t.end } : {}) };
  }

  function geometryKey(props: Feature['properties'], ref: PieceRef): string | undefined {
    if (ref.id === 'sua/schedule' && ref.joinKey !== 'notamId') {
      const n = props.ident ?? props.name;
      return n ? suaJoinKey(n) : undefined;
    }
    const v = props[ref.joinKey as keyof Feature['properties']];
    return v === undefined || v === null ? undefined : String(v);
  }

  function scheduleKey(props: Feature['properties']): string | undefined {
    if (props.notamId) return `n:${props.notamId}`;
    const n = props.ident ?? props.name;
    return n ? `s:${suaJoinKey(n, props.type)}` : undefined;
  }

  /** "VR025": NASR idents already carry the route type, ArcGIS keeps it in ROUTETYPE beside a bare IDENT. */
  const mtrKey = (pieceId: string, p: Feature['properties']): string =>
    `${pieceId === 'nasr/mtr' ? '' : (p.attrs?.routeType ?? '')}${p.ident ?? ''}`.toUpperCase();
  /** "uas-nsr/35/-110#12" and "uas-nsr/35/-105#12" are one upstream row: key on the family and OBJECTID. */
  const tileDedupeKey = (id: string): string | null => /^((?:uas-nsr|obstacles\/\d+)\/)-?\d+\/-?\d+(#.+)$/.exec(id)?.slice(1).join('') ?? null;

  function buildLayer(l: LayerRec): JoinedFeature[] {
    const def = l.def;
    const geom: { rec: PieceRec; ref: PieceRef }[] = [];
    const enrich: { rec: PieceRec; ref: PieceRef }[] = [];
    for (const p of l.selection.pieces) {
      const r = pieces.get(p.id);
      if (!r || r.state !== 'ready' || !r.body) continue;
      (p.ref.role === 'geometry' ? geom : enrich).push({ rec: r, ref: p.ref });
    }
    if (def.id === 'traffic' && geom.length) {
      // The wanted circle comes first; once it is ready the previous one is dropped and stops being polled.
      geom.length = 1;
      lastTrafficId = geom[0].rec.id;
      if (l.selection.pieces[0]?.id === lastTrafficId) l.selection.pieces.length = 1;
    }

    let ground: Map<string, number> | null = null;
    const windowsByKey = new Map<string, TimeWindow[]>();
    const bandByKey = new Map<string, { lower: Limit; upper: Limit }>();
    const rowsByPiece: { id: string; ref: PieceRef; rows: Map<string, Record<string, string | number>> }[] = [];
    for (const { rec: r, ref } of enrich) {
      if (r.id === 'airports') {
        ground = airportGroundIndex(r.body!.features);
        continue;
      }
      if (r.id === 'sua/schedule') {
        for (const f of r.body!.features) {
          const k = scheduleKey(f.properties);
          const w = toWindow(f);
          if (!k || !w) continue;
          // Altitude band: the widest one among the key's rows that has a real ceiling (placeholders are UNL).
          const { lower, upper } = f.properties;
          if (lower && upper && upper.ft !== null) {
            const prev = bandByKey.get(k);
            if (!prev || upper.ft > (prev.upper.ft ?? 0)) bandByKey.set(k, { lower, upper });
          }
          const list = windowsByKey.get(k) ?? [];
          if (!list.some((x) => x.start === w.start && x.end === w.end)) list.push(w);
          windowsByKey.set(k, list);
        }
        continue;
      }
      const rows = new Map<string, Record<string, string | number>>();
      for (const f of r.body!.features) {
        const k = f.properties[ref.joinKey as 'ident'];
        if (k === undefined || !f.properties.attrs) continue;
        const key = String(k);
        rows.set(key, { ...f.properties.attrs, ...rows.get(key) });
      }
      rowsByPiece.push({ id: r.id, ref, rows });
    }

    const scheduleRef = enrich.find((e) => e.rec.id === 'sua/schedule')?.ref;

    const join = (f: Feature, r: PieceRec, fromDetail: boolean): JoinedFeature => {
      const props: JoinedProps = {
        ...f.properties,
        source: {
          pieceId: r.id,
          version: r.version ?? r.body!.version,
          fetchedAt: r.fetchedAt ?? r.body!.fetchedAt,
          ...(r.body!.partial ? { partial: r.body!.partial } : {}),
        },
      };
      if (fromDetail) props.fromDetail = true;
      if (ground && props.groundFt === undefined) {
        const g = groundFtFor(props, ground);
        if (g !== undefined) props.groundFt = g;
      }
      if (scheduleRef) {
        const k = geometryKey(props, scheduleRef);
        const prefix = scheduleRef.joinKey === 'notamId' ? 'n:' : 's:';
        const w = k ? windowsByKey.get(prefix + k) : undefined;
        if (w) props.windows = [...w];
        // A TFR outline carries no altitudes; take the schedule's band so it is not drawn as a 60,000 ft column.
        const band = k && prefix === 'n:' ? bandByKey.get(prefix + k) : undefined;
        if (band && !fromDetail && props.lower === undefined && props.upper === undefined) {
          props.lower = band.lower;
          props.upper = band.upper;
        }
      }
      for (const e of rowsByPiece) {
        const k = geometryKey(props, e.ref);
        const row = k ? e.rows.get(k) : undefined;
        if (row) (props.enriched ??= {})[e.id] = row;
      }
      return { ...f, properties: props } as JoinedFeature;
    };

    const detailReady = new Map<string, PieceRec>();
    for (const id of detailIds(def)) {
      const r = pieces.get(id);
      if (r?.state === 'ready' && r.body) detailReady.set(id, r);
    }
    const replaced = new Set<string>();
    for (const r of detailReady.values()) for (const f of r.body!.features) if (f.properties.notamId) replaced.add(f.properties.notamId);

    // MTR routes present in both sources: keep the ArcGIS one (it has widths and altitudes).
    const arcgisMtr = new Set<string>();
    for (const { rec: r } of geom) {
      if (r.id === 'mtr/arcgis') for (const f of r.body!.features) arcgisMtr.add(mtrKey(r.id, f.properties));
    }
    const seen = new Set<string>();
    const out: JoinedFeature[] = [];
    for (const { rec: r } of geom) {
      for (const f of r.body!.features) {
        if (f.properties.notamId && replaced.has(f.properties.notamId)) continue;
        // The schedule feed's TFR rows already draw in the tfr layer.
        if (def.id === 'sua-scheduled' && f.properties.attrs?.typeClass === 'TFR') continue;
        if (r.id === 'nasr/mtr' && arcgisMtr.has(mtrKey(r.id, f.properties))) continue;
        // A tiled polygon or point that crosses a tile edge is returned by both tiles under different ids.
        const dk = tileDedupeKey(String(f.id ?? f.properties.id));
        if (dk) {
          if (seen.has(dk)) continue;
          seen.add(dk);
        }
        out.push(join(f, r, false));
      }
    }
    for (const r of detailReady.values()) for (const f of r.body!.features) out.push(join(f, r, true));
    return out;
  }

  function signature(l: LayerRec): string {
    const parts: string[] = [];
    for (const p of l.selection.pieces) {
      const r = pieces.get(p.id);
      if (r?.state === 'ready') parts.push(`${p.id}@${r.version}|${r.fetchedAt}|${p.ref.role}`);
    }
    for (const id of detailIds(l.def)) {
      const r = pieces.get(id);
      if (r?.state === 'ready') parts.push(`${id}@${r.version}|${r.fetchedAt}|detail`);
    }
    return parts.join(',');
  }

  function computeStatus(l: LayerRec, featureCount: number): LayerStatus {
    const id = l.def.id;
    if (!l.def.enabled) return emptyStatus(id, 'unavailable', 'Not available: a required data source is not configured.');
    if (!l.enabled) return { ...emptyStatus(id, 'off'), featureCount };
    if (l.selection.outsideZoom) return emptyStatus(id, 'idle', 'Not drawn at this zoom level.');

    const infos: PieceStatusInfo[] = [];
    const wanted = [
      ...l.selection.pieces.map((p) => ({ id: p.id, role: p.ref.role })),
      ...detailIds(l.def).map((d) => ({ id: d, role: 'detail' as const })),
    ];
    let ready = 0;
    let loading = 0;
    let failed = 0;
    let stale = false;
    let partial: string | undefined;
    let dataDate: string | undefined;
    let geometryTotal = 0;
    for (const w of wanted) {
      const r = pieces.get(w.id);
      const info: PieceStatusInfo = { pieceId: w.id, state: r?.state ?? 'loading' };
      if (r?.version) info.version = r.version;
      if (r?.fetchedAt) info.fetchedAt = r.fetchedAt;
      if (r?.stale) info.stale = true;
      if (r?.body?.partial) info.partial = r.body.partial;
      if (r?.state === 'failed' && r.retryAtMs) info.retryAtMs = r.retryAtMs;
      infos.push(info);
      if (w.role !== 'geometry') continue;
      geometryTotal++;
      if (r?.state === 'ready') {
        ready++;
        if (r.stale) stale = true;
        if (r.body?.partial) partial = r.body.partial;
        if (r.fetchedAt && (!dataDate || r.fetchedAt > dataDate)) dataDate = r.fetchedAt;
      } else if (r?.state === 'failed') failed++;
      else loading++;
    }
    const base = { layerId: id, featureCount, pieces: infos, ...(dataDate ? { dataDate } : {}) };
    if (l.selection.zoomIn) {
      return { ...base, state: 'zoom-in', message: 'Zoom in to load this layer.' };
    }
    if (geometryTotal === 0) return { ...base, state: 'idle' };
    if (ready === geometryTotal) {
      if (partial) return { ...base, state: 'partial', message: partial };
      if (stale) return { ...base, state: 'stale', message: 'Showing older data while it refreshes.' };
      return { ...base, state: 'ready' };
    }
    if (ready === 0) {
      return failed > 0 && loading === 0
        ? { ...base, state: 'failed', message: 'Could not load this layer; retrying.' }
        : { ...base, state: 'loading' };
    }
    return { ...base, state: 'partial', message: `${ready} of ${geometryTotal} pieces loaded.` };
  }

  /** Re-derives one layer: selection, requests, data (only when inputs changed) and status. */
  function refreshLayer(l: LayerRec, reselect: boolean): void {
    if (reselect) l.selection = l.enabled && l.def.enabled ? select(l.def) : { pieces: [], zoomIn: false, outsideZoom: false };
    if (l.enabled && l.def.enabled) {
      for (const p of l.selection.pieces) ensure(p.id);
      for (const id of detailIds(l.def)) ensure(id);
    }
    const sig = l.enabled && l.def.enabled ? signature(l) : l.sig;
    let dataChanged = false;
    if (l.enabled && l.def.enabled && sig !== l.sig) {
      l.sig = sig;
      l.revision += 1;
      l.data = { layerId: l.def.id, revision: l.revision, features: buildLayer(l) };
      dataChanged = true;
    }
    const status = computeStatus(l, l.data.features.length);
    const changed = JSON.stringify(status) !== JSON.stringify(l.status);
    l.status = status;
    if (dataChanged) emit('data', l.data);
    if (changed) emit('status', status);
  }

  /** Piece state changed: refresh every layer that uses it (cheap pieces first check is the signature). */
  function refreshAffected(pieceId: string): void {
    for (const l of layers.values()) {
      if (l.selection.pieces.some((p) => p.id === pieceId) || detailIds(l.def).includes(pieceId)) refreshLayer(l, false);
    }
  }

  // ------------------------------------------------------------------ public API

  function makeLayer(def: LayerDef): LayerRec {
    return {
      def,
      enabled: false,
      selection: { pieces: [], zoomIn: false, outsideZoom: false },
      revision: 0,
      data: { layerId: def.id, revision: 0, features: [] },
      status: emptyStatus(def.id, def.enabled ? 'off' : 'unavailable'),
      sig: '',
    };
  }

  const client: DataClient = {
    async init() {
      const res = await doFetch(`${baseUrl}/manifest`);
      if (!res.ok) throw new Error(`manifest: HTTP ${res.status}`);
      const m = (await res.json()) as Manifest;
      manifest = m;
      const previous = new Map(layers);
      layers.clear();
      for (const g of m.groups) {
        for (const def of g.layers) {
          const old = previous.get(def.id);
          const l = makeLayer(def);
          if (old) l.enabled = old.enabled;
          layers.set(def.id, l);
        }
      }
      emit('manifest', m);
      for (const l of layers.values()) {
        l.status = computeStatus(l, 0);
        emit('status', l.status);
        if (l.enabled) refreshLayer(l, true);
      }
      return m;
    },
    manifest: () => manifest,
    setLayerEnabled(layerId, enabled) {
      const l = layers.get(layerId);
      if (!l || l.enabled === enabled) return;
      l.enabled = enabled;
      refreshLayer(l, true);
    },
    setViewport(vp) {
      viewport = vp;
      for (const l of layers.values()) if (l.enabled) refreshLayer(l, true);
    },
    data: (layerId) => layers.get(layerId)?.data ?? { layerId, revision: 0, features: [] },
    status: (layerId) => layers.get(layerId)?.status ?? emptyStatus(layerId, 'unavailable'),
    loadTfrDetail(notamId) {
      const l = [...layers.values()].find((x) => detailRef(x.def));
      const ref = l && detailRef(l.def);
      if (!l || !ref) return Promise.reject(new Error('no layer with a detail piece'));
      const id = fillTemplate(ref.id, { key: notamId });
      detailWanted.add(id);
      const r = rec(id);
      const done =
        r.state === 'ready'
          ? Promise.resolve()
          : new Promise<void>((resolve, reject) => {
              r.waiters.push({ resolve, reject });
            });
      ensure(id);
      refreshLayer(l, false);
      return done;
    },
    on(event, cb) {
      const set = listeners[event] as Set<typeof cb>;
      set.add(cb);
      return () => set.delete(cb);
    },
    dispose() {
      disposed = true;
      for (const r of pieces.values()) {
        if (r.timer !== undefined) clearT(r.timer);
        r.timer = undefined;
        for (const w of r.waiters.splice(0)) w.reject(new Error('disposed'));
      }
      queue.length = 0;
      for (const s of Object.values(listeners)) s.clear();
    },
  };
  return client;
};

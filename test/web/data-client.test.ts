import { describe, expect, it } from 'vitest';
import { drawRange } from '../../shared/join';
import { buildManifest } from '../../shared/layers';
import type { Manifest, PieceBody } from '../../shared/contract';
import { createDataClient, selectTileCorners } from '../../web/data/client';
import type { LayerStatus, Viewport } from '../../web/types';
import airports from '../fixtures/pieces/airports.json';
import classB from '../fixtures/pieces/class/b.json';
import moa from '../fixtures/pieces/sua/moa.json';
import schedule from '../fixtures/pieces/sua/schedule.json';
import tfrIndex from '../fixtures/pieces/tfr/index.json';
import tfrDetail from '../fixtures/pieces/tfr/detail/6_9661.json';

const vp = (o: Partial<Viewport> = {}): Viewport => ({
  west: -106, south: 38, east: -103, north: 40, zoom: 8, widthPx: 1000, heightPx: 800, ...o,
});
const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const ok = (b: unknown) => {
  const body = b as PieceBody;
  return json(200, body, { 'X-Airspace-Version': body.version, 'X-Airspace-Fetched-At': body.fetchedAt, 'X-Airspace-Stale': '0' });
};

function harness(routes: Record<string, () => Response>, manifest: Manifest = buildManifest({ notam: false } as never)) {
  const calls: string[] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  let t = 1_000_000;
  const fetchMock = (async (url: string) => {
    calls.push(url);
    if (url.endsWith('/manifest')) return json(200, manifest);
    const id = url.split('/pieces/')[1]!;
    const r = routes[id];
    return r ? r() : json(404, { error: 'unknown' });
  }) as unknown as typeof fetch;
  const client = createDataClient({
    baseUrl: '/api',
    fetch: fetchMock,
    setTimeout: (fn, ms) => {
      const e = { fn, ms, live: true };
      timers.push(e);
      return e;
    },
    clearTimeout: (h) => void ((h as { live: boolean }).live = false),
    now: () => t,
  });
  const fire = async () => {
    const due = timers.filter((x) => x.live);
    for (const x of due) {
      x.live = false;
      t += x.ms;
      x.fn();
    }
    await settle();
  };
  return { client, calls, timers, fire, pieceCalls: (id: string) => calls.filter((c) => c.endsWith('/pieces/' + id)).length };
}

describe('tile selection', () => {
  it('snaps SW corners and caps the count', () => {
    const c = selectTileCorners(vp({ west: -106, east: -103, south: 38, north: 40 }), 1, 24)!;
    expect(c).toHaveLength(6);
    expect(c.every((t) => Number.isInteger(t.lat) && Number.isInteger(t.lon))).toBe(true);
    expect(selectTileCorners(vp({ west: -130, east: -60, south: 20, north: 50 }), 1, 24)).toBeNull();
    const five = selectTileCorners(vp({ west: -103.5, east: -101, south: 37.2, north: 38 }), 5, 24)!;
    expect(five).toEqual([{ lat: 35, lon: -105 }, { lat: 35, lon: -100 }].filter((t) => five.some((f) => f.lat === t.lat && f.lon === t.lon)));
    expect(five.every((t) => t.lat % 5 === 0 && t.lon % 5 === 0)).toBe(true);
  });
  it('wraps positive longitudes the way D9 does', () => {
    const c = selectTileCorners(vp({ west: 144, east: 146, south: 13, north: 14 }), 5, 24)!;
    expect(c[0]!.lon).toBe(-220);
  });
});

describe('data client', () => {
  it('loads 200 pieces, fills groundFt from airports and reports ready', async () => {
    const h = harness({ 'class/b': () => ok(classB), airports: () => ok(airports) });
    const events: string[] = [];
    await h.client.init();
    h.client.on('data', (d) => events.push(`data:${d.layerId}:${d.revision}`));
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    const st = h.client.status('class-b');
    expect(st.state).toBe('ready');
    expect(st.dataDate).toBeTruthy();
    const data = h.client.data('class-b');
    expect(data.features.length).toBe(classB.features.length);
    expect(data.features[0]!.properties.source.pieceId).toBe('class/b');
    const withGround = data.features.filter((f) => f.properties.groundFt !== undefined);
    const expected = classB.features.filter((f) => airports.features.some((a) => a.properties.ident === f.properties.ident));
    expect(withGround.length).toBe(expected.length);
    expect(events.at(-1)).toMatch(/data:class-b:\d+/);
    expect(data.revision).toBeGreaterThan(0);
  });

  it('geometry does not wait for enrichment', async () => {
    const h = harness({ 'class/b': () => ok(classB), airports: () => json(202, { status: 'loading', retryAfterMs: 1000 }) });
    await h.client.init();
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    expect(h.client.status('class-b').state).toBe('ready');
    expect(h.client.data('class-b').features.length).toBeGreaterThan(0);
  });

  it('polls 202 then 200 honouring retryAfterMs, without refetching meanwhile', async () => {
    let n = 0;
    const h = harness({
      'class/b': () => (++n < 3 ? json(202, { status: 'loading', retryAfterMs: 4000 }) : ok(classB)),
      airports: () => ok(airports),
    });
    await h.client.init();
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    expect(h.client.status('class-b').state).toBe('loading');
    h.client.setViewport(vp({ west: -105.9 })); // same pieces: no new request
    await settle();
    expect(h.pieceCalls('class/b')).toBe(1);
    const pending = h.timers.filter((t) => t.live);
    expect(pending.length).toBe(1);
    expect(pending[0]!.ms).toBeGreaterThanOrEqual(4000);
    await h.fire();
    expect(h.client.status('class-b').state).toBe('loading');
    await h.fire();
    expect(h.client.status('class-b').state).toBe('ready');
    expect(h.pieceCalls('class/b')).toBe(3);
  });

  it('503 reports failed, backs off, then recovers', async () => {
    let n = 0;
    const h = harness({
      'class/b': () => (++n < 2 ? json(503, { status: 'failed', retryAfterMs: 60000, retryAtMs: 1_060_000 }) : ok(classB)),
      airports: () => ok(airports),
    });
    await h.client.init();
    const states: string[] = [];
    h.client.on('status', (s: LayerStatus) => states.push(s.state));
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    expect(h.client.status('class-b').state).toBe('failed');
    expect(h.pieceCalls('class/b')).toBe(1);
    expect(h.timers.some((t) => t.live && t.ms >= 60000)).toBe(true);
    await h.fire();
    expect(h.client.status('class-b').state).toBe('ready');
    expect(states).toContain('failed');
  });

  it('stops polling when the layer is disabled and resumes when re-enabled', async () => {
    const h = harness({ 'class/b': () => json(202, { status: 'loading', retryAfterMs: 1000 }), airports: () => ok(airports) });
    await h.client.init();
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    h.client.setLayerEnabled('class-b', false);
    expect(h.client.status('class-b').state).toBe('off');
    await h.fire();
    expect(h.pieceCalls('class/b')).toBe(1);
    h.client.setLayerEnabled('class-b', true);
    await settle();
    expect(h.pieceCalls('class/b')).toBe(2);
  });

  it('keeps cached pieces across disable/enable', async () => {
    const h = harness({ 'class/b': () => ok(classB), airports: () => ok(airports) });
    await h.client.init();
    h.client.setViewport(vp());
    h.client.setLayerEnabled('class-b', true);
    await settle();
    h.client.setLayerEnabled('class-b', false);
    h.client.setLayerEnabled('class-b', true);
    await settle();
    expect(h.pieceCalls('class/b')).toBe(1);
    expect(h.client.status('class-b').state).toBe('ready');
  });

  it('reports unavailable for disabled layers, idle outside the layer zoom window', async () => {
    const h = harness({});
    await h.client.init();
    expect(h.client.status('notam').state).toBe('unavailable');
    h.client.setViewport(vp({ zoom: 3 }));
    h.client.setLayerEnabled('class-d', true); // minZoom 5
    await settle();
    expect(h.client.status('class-d').state).toBe('idle');
    expect(h.calls.filter((c) => c.includes('/pieces/'))).toHaveLength(0);
  });

  it('answers zoom-in instead of requesting more than 24 tiles', async () => {
    const m = buildManifest();
    const h = harness({}, m);
    await h.client.init();
    h.client.setViewport(vp({ west: -125, east: -66, south: 24, north: 50, zoom: 8.5 }));
    h.client.setLayerEnabled('uas-nsr', true);
    await settle();
    expect(h.client.status('uas-nsr').state).toBe('zoom-in');
    expect(h.calls.filter((c) => c.includes('/pieces/'))).toHaveLength(0);
    h.client.setViewport(vp({ zoom: 8.5 }));
    await settle();
    const ids = h.calls.filter((c) => c.includes('/pieces/uas-nsr/'));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThanOrEqual(24);
    expect(h.client.status('uas-nsr').state).not.toBe('zoom-in'); // unknown pieces 404 in this harness
  });

  it('joins SUA schedule windows by normalized name and keeps unmatched static SUA', async () => {
    const h = harness({ 'sua/moa': () => ok(moa), 'sua/schedule': () => ok(schedule) });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    h.client.setLayerEnabled('sua-moa', true);
    await settle();
    const feats = h.client.data('sua-moa').features;
    expect(feats.length).toBe(moa.features.length);
    const names = new Set(schedule.features.map((f) => f.properties.ident));
    const joined = feats.filter((f) => f.properties.windows);
    expect(joined.length).toBeGreaterThan(0);
    for (const f of joined) {
      expect(names.has(f.properties.ident as string)).toBe(true);
      expect(f.properties.windows![0]!.start).toBeTruthy();
    }
    expect(feats.some((f) => !f.properties.windows)).toBe(true);
  });

  it('merges multiple schedule rows into several windows (W72A has 3)', async () => {
    const h = harness({
      'sua/w': () => ok({ piece: 'sua/w', version: '1', fetchedAt: '2026-11-28T00:00:00Z', features: [{ type: 'Feature', geometry: null, properties: { id: 'sua/w#1', layer: 'sua-w', ident: 'W-72A', name: 'W-72A' } }] }),
      'sua/schedule': () => ok(schedule),
    });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    h.client.setLayerEnabled('sua-w', true);
    await settle();
    expect(h.client.data('sua-w').features[0]!.properties.windows!.length).toBe(
      new Set(schedule.features.filter((f) => f.properties.ident === 'W72A').map((f) => f.properties.times?.start + '|' + f.properties.times?.end)).size,
    );
  });

  it('TFR: schedule joins by notamId, detail replaces the outline', async () => {
    const h = harness({
      'tfr/index': () => ok(tfrIndex),
      'sua/schedule': () => ok(schedule),
      'tfr/detail/6/9661': () => ok(tfrDetail),
    });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    h.client.setLayerEnabled('tfr', true);
    await settle();
    const before = h.client.data('tfr');
    expect(before.features).toHaveLength(tfrIndex.features.length);
    const sched = schedule.features.find((f) => f.properties.notamId === '6/9856')!;
    expect(sched).toBeTruthy();
    const f9856 = before.features.find((f) => f.properties.notamId === '6/9856');
    if (f9856) expect(f9856.properties.windows).toBeTruthy();
    await h.client.loadTfrDetail('6/9661');
    const after = h.client.data('tfr');
    expect(after.revision).toBeGreaterThan(before.revision);
    const detail = after.features.filter((f) => f.properties.fromDetail);
    expect(detail).toHaveLength(tfrDetail.features.length);
    expect(after.features.filter((f) => f.properties.notamId === '6/9661')).toHaveLength(tfrDetail.features.length);
    expect(after.features).toHaveLength(tfrIndex.features.length - 1 + tfrDetail.features.length);
  });

  it('TFR outline takes its altitude band from the schedule row, so it is not a 60,000 ft column', async () => {
    const out = { type: 'Polygon', coordinates: [[[-90, 30], [-89, 30], [-89, 31], [-90, 30]]] };
    const index = {
      piece: 'tfr/index', version: 'v', fetchedAt: '2026-11-28T00:00:00Z',
      features: [{ type: 'Feature', id: 'tfr/index#6/1', geometry: out, properties: { id: 'tfr/index#6/1', layer: 'tfr', notamId: '6/1', name: 'X', type: 'HAZARDS' } }],
    };
    const row = (id: string, upper: unknown) => ({
      type: 'Feature', id, geometry: null,
      properties: { id, layer: 'sua-scheduled', notamId: '6/1', name: '6/1', type: 'SEC', lower: { ft: 0, ref: 'SFC', raw: '0' }, upper, times: { start: '2026-11-28T00:00:00Z' }, attrs: { typeClass: 'TFR' } },
    });
    const sched = {
      piece: 'sua/schedule', version: 's', fetchedAt: '2026-11-28T00:00:00Z',
      features: [row('sua/schedule#1', { ft: null, ref: 'UNL', raw: '0 (hundreds of ft)' }), row('sua/schedule#2', { ft: 2000, ref: 'AGL', raw: '20 AGL (hundreds of ft)' })],
    };
    const h = harness({ 'tfr/index': () => ok(index), 'sua/schedule': () => ok(sched) });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    h.client.setLayerEnabled('tfr', true);
    await settle();
    const f = h.client.data('tfr').features[0]!;
    expect(drawRange(f.properties)).toEqual({ floorFt: 0, ceilFt: 2000 });
    // The same TFR rows must not also draw as scheduled SUA.
    h.client.setLayerEnabled('sua-scheduled', true);
    await settle();
    expect(h.client.data('sua-scheduled').features).toHaveLength(0);
  });

  it('dedupes tiled features that straddle a tile edge, and nasr/mtr routes ArcGIS already has', async () => {
    const line = { type: 'LineString', coordinates: [[-100, 35], [-99, 35]] };
    const feat = (id: string, layer: string, extra: object, geometry: unknown = line) => ({ type: 'Feature', id, geometry, properties: { id, layer, ...extra } });
    const body = (piece: string, features: unknown[]) => ({ piece, version: '1', fetchedAt: '2026-11-28T00:00:00Z', features });
    const h = harness({
      'mtr/arcgis': () => ok(body('mtr/arcgis', [feat('mtr/arcgis#1', 'mtr', { ident: '025', attrs: { routeType: 'VR' } })])),
      'nasr/mtr': () => ok(body('nasr/mtr', [feat('nasr/mtr#VR025', 'mtr', { ident: 'VR025', type: 'VR' }), feat('nasr/mtr#VR999', 'mtr', { ident: 'VR999', type: 'VR' })])),
    });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 8 }));
    h.client.setLayerEnabled('mtr', true);
    await settle();
    expect(h.client.data('mtr').features.map((f) => f.id)).toEqual(['mtr/arcgis#1', 'nasr/mtr#VR999']);
  });

  it('draws a uas-nsr polygon once when two 5-degree tiles both return it', async () => {
    const view = vp({ west: -106, east: -103, south: 37, north: 39, zoom: 9 });
    const tiles = selectTileCorners(view, 5, 24)!;
    expect(tiles.length).toBeGreaterThan(1);
    const poly = { type: 'Polygon', coordinates: [[[-105, 38], [-104, 38], [-104, 39], [-105, 38]]] };
    const routes: Record<string, () => Response> = {};
    for (const t of tiles) {
      const id = `uas-nsr/${t.lat}/${t.lon}`;
      routes[id] = () => ok({ piece: id, version: '1', fetchedAt: '2026-11-28T00:00:00Z', features: [{ type: 'Feature', id: `${id}#12`, geometry: poly, properties: { id: `${id}#12`, layer: 'uas-nsr' } }] });
    }
    const h = harness(routes);
    await h.client.init();
    h.client.setViewport(view);
    h.client.setLayerEnabled('uas-nsr', true);
    await settle();
    expect(h.client.data('uas-nsr').features).toHaveLength(1);
  });

  it('re-requests live feeds on their cadence while the layer is on, and keeps the data on screen while it does', async () => {
    let n = 0;
    const h = harness({ 'tfr/index': () => (++n === 2 ? json(202, { status: 'loading', retryAfterMs: 1000 }) : ok(tfrIndex)) });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    h.client.setLayerEnabled('tfr', true);
    await settle();
    expect(h.pieceCalls('tfr/index')).toBe(1);
    await h.fire();
    expect(h.pieceCalls('tfr/index')).toBe(2);
    expect(h.client.data('tfr').features).toHaveLength(tfrIndex.features.length); // a 202 on refresh does not blank the layer
    await h.fire();
    await h.fire();
    expect(h.pieceCalls('tfr/index')).toBeGreaterThanOrEqual(3);
  });

  it('loadTfrDetail rejects on a failed load', async () => {
    const h = harness({ 'tfr/index': () => ok(tfrIndex), 'tfr/detail/6/9661': () => json(503, { status: 'failed', retryAfterMs: 60000, retryAtMs: 2e6 }) });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 5 }));
    await expect(h.client.loadTfrDetail('6/9661')).rejects.toThrow();
  });

  it('enriches airports from nasr/apt by ident', async () => {
    const h = harness({
      airports: () => ok(airports),
      'nasr/apt': () => ok({ piece: 'nasr/apt', version: '1', fetchedAt: '2026-11-28T00:00:00Z', features: [{ type: 'Feature', geometry: null, properties: { id: 'nasr/apt#ADK', layer: 'airports', ident: 'ADK', attrs: { towered: 1 } } }] }),
      'nasr/frq': () => json(202, { status: 'loading', retryAfterMs: 1000 }),
    });
    await h.client.init();
    h.client.setViewport(vp({ zoom: 6 }));
    h.client.setLayerEnabled('airports', true);
    await settle();
    const f = h.client.data('airports').features.find((x) => x.properties.ident === 'ADK')!;
    expect(f.properties.enriched?.['nasr/apt']).toEqual({ towered: 1 });
    expect(h.client.status('airports').state).toBe('ready');
  });

  it('survives a network error with backoff', async () => {
    let n = 0;
    const calls: string[] = [];
    const timers: { fn: () => void; live: boolean }[] = [];
    const client = createDataClient({
      baseUrl: '/api',
      fetch: (async (u: string) => {
        calls.push(u);
        if (u.endsWith('/manifest')) return json(200, buildManifest());
        if (++n === 1) throw new TypeError('offline');
        return ok(classB);
      }) as unknown as typeof fetch,
      setTimeout: (fn) => { const e = { fn, live: true }; timers.push(e); return e; },
      clearTimeout: () => {},
    });
    await client.init();
    client.setViewport(vp({ zoom: 6 }));
    client.setLayerEnabled('class-b', true);
    await settle();
    expect(client.status('class-b').state).toBe('failed');
    timers.splice(0).forEach((t) => t.fn());
    await settle();
    expect(client.status('class-b').state).toBe('ready');
  });
});

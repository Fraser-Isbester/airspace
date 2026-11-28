import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { SourceContext } from '../../worker/pieces/source';
import { UpstreamError } from '../../worker/sources/http';
import {
  arcgisSource,
  fetchQueryRows,
  loadArcgis,
  matchArcgis,
  queriesFor,
  tileEnvelopes,
  validatePage,
  type ArcgisParams,
} from '../../worker/sources/arcgis';
import rawClassB from '../fixtures/raw/arcgis-class-b.geojson?raw';
import classB from '../fixtures/pieces/class/b.json';

const NOW = new Date('2026-11-28T12:00:00Z');
const FAST = { retryDelayMs: 0 };

type Handler = (url: URL) => Response | Promise<Response> | undefined;

function ctxWith(handler: Handler, log: URL[] = []): SourceContext {
  return {
    env: {} as Env,
    now: () => NOW,
    fetch: async (input) => {
      const url = new URL(typeof input === 'string' ? input : (input as Request).url);
      log.push(url);
      const res = await handler(url);
      return res ?? new Response('no handler', { status: 500 });
    },
  };
}
const json = (o: unknown): Response => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });

function point(id: number) {
  return {
    type: 'Feature',
    id,
    geometry: { type: 'Point', coordinates: [-100 + id / 1000, 40] },
    properties: { OBJECTID: id, IDENT: `A${id}`, NAME: `Airport ${id}`, COUNTRY: 'UNITED STATES', ELEVATION: 1 },
  };
}

/** A fake layer server: meta, count and offset paging that honours resultRecordCount up to `serverMax`. */
function layerServer(all: object[], opts: { serverMax?: number; date?: number } = {}): Handler {
  const serverMax = opts.serverMax ?? 1000;
  return (url) => {
    if (!url.pathname.endsWith('/query')) return json({ name: 'x', editingInfo: { dataLastEditDate: opts.date ?? 1793277226047 } });
    if (url.searchParams.get('returnCountOnly') === 'true') return json({ count: all.length });
    const offset = Number(url.searchParams.get('resultOffset') ?? 0);
    const size = Math.min(Number(url.searchParams.get('resultRecordCount') ?? serverMax), serverMax);
    const features = all.slice(offset, offset + size);
    const body: Record<string, unknown> = { type: 'FeatureCollection', features };
    if (offset + size < all.length) body.properties = { exceededTransferLimit: true };
    return json(body);
  };
}

const params = (id: string): ArcgisParams => {
  const p = matchArcgis(id);
  if (!p) throw new Error(id);
  return p;
};

describe('arcgis source: version', () => {
  it('is the layer dataLastEditDate as a string', async () => {
    const v = await arcgisSource.version(params('class/b'), ctxWith(layerServer([], { date: 1793274474770 })));
    expect(v).toBe('1793274474770');
  });
  it('joins both services for uas-nsr, in the order load() uses', async () => {
    const dates: Record<string, number> = { DoD_Mar_13: 11, Part_Time_National_Security_UAS_Flight_Restrictions: 22 };
    const ctx = ctxWith((url) => json({ editingInfo: { dataLastEditDate: dates[url.pathname.split('/')[5]] } }));
    expect(await arcgisSource.version(params('uas-nsr/30/-80'), ctx)).toBe('11-22');
  });
  it('fails when the metadata has no edit date', async () => {
    await expect(arcgisSource.version(params('class/b'), ctxWith(() => json({ name: 'x' })))).rejects.toThrow(/dataLastEditDate/);
  });
});

describe('arcgis source: paging and requests', () => {
  it('pages by resultOffset ordered by OBJECTID until the count is reached', async () => {
    const all = Array.from({ length: 2500 }, (_, i) => point(i + 1));
    const log: URL[] = [];
    const body = await loadArcgis(params('airports'), ctxWith(layerServer(all), log), FAST);
    expect(body.features).toHaveLength(2500);
    expect(new Set(body.features.map((f) => f.id)).size).toBe(2500);
    expect(body.version).toBe('1793277226047');
    expect(body.piece).toBe('airports');
    expect(body.fetchedAt).toBe(NOW.toISOString());
    expect(body.partial).toBeUndefined();
    const pages = log.filter((u) => u.searchParams.has('resultOffset'));
    expect(pages.map((u) => u.searchParams.get('resultOffset'))).toEqual(['0', '1000', '2000']);
    expect(pages.every((u) => u.searchParams.get('orderByFields') === 'OBJECTID')).toBe(true);
  });
  it('advances by what the server returned when it caps pages below the requested size', async () => {
    const all = Array.from({ length: 700 }, (_, i) => point(i + 1));
    const log: URL[] = [];
    const body = await loadArcgis(params('airports'), ctxWith(layerServer(all, { serverMax: 300 }), log), FAST);
    expect(body.features).toHaveLength(700);
    expect(log.filter((u) => u.searchParams.has('resultOffset')).map((u) => u.searchParams.get('resultOffset'))).toEqual(['0', '300', '600']);
  });
  it('always sends generalization, SR and trimmed fields (D7), and a generic User-Agent', async () => {
    const log: URL[] = [];
    const headers: Headers[] = [];
    const ctx = ctxWith(layerServer([classFeature(1)]), log);
    const inner = ctx.fetch;
    ctx.fetch = (i, init) => {
      headers.push(new Headers(init?.headers));
      return inner(i, init);
    };
    await loadArcgis(params('class/b'), ctx, FAST);
    const page = log.find((u) => u.searchParams.has('resultOffset'))!;
    expect(page.pathname).toContain('/Class_Airspace/FeatureServer/0/query');
    expect(page.searchParams.get('where')).toBe("LOCAL_TYPE='CLASS_B'");
    expect(page.searchParams.get('maxAllowableOffset')).toBe('0.001');
    expect(page.searchParams.get('geometryPrecision')).toBe('3');
    expect(page.searchParams.get('outSR')).toBe('4326');
    expect(page.searchParams.get('f')).toBe('geojson');
    expect(page.searchParams.get('outFields')).not.toBe('*');
    expect(headers.every((h) => h.get('user-agent') === 'Mozilla/5.0 (compatible; airspace-viewer)')).toBe(true);
  });
  it('class/b from the captured sample normalizes to the fixture', async () => {
    const sample = JSON.parse(rawClassB) as { features: object[] };
    const body = await loadArcgis(params('class/b'), ctxWith(layerServer(sample.features, { date: 1793274474770 })), FAST);
    expect(body.version).toBe('1793274474770');
    expect(body.features).toEqual(classB.features);
  });
  it('airways come back grouped by IDENT after all pages are in', async () => {
    const seg = (id: number, ident: string) => ({
      type: 'Feature',
      id,
      geometry: { type: 'LineString', coordinates: [[-100 + id, 40], [-99 + id, 40.5]] },
      properties: { OBJECTID: id, IDENT: ident, TYPE_CODE: 'CONV', LEVEL_: 'L', MAA_VAL: 17500 },
    });
    const all = [seg(1, 'V1'), seg(2, 'V2'), seg(3, 'V1')];
    const body = await loadArcgis(params('airways/low'), ctxWith(layerServer(all)), FAST);
    expect(body.features.map((f) => [f.id, f.properties.attrs?.segments])).toEqual([['airways/low#V1', 2], ['airways/low#V2', 1]]);
  });
  it('drops foreign rows but keeps the piece', async () => {
    const all = [point(1), { ...point(2), properties: { ...point(2).properties, COUNTRY: 'Canada' } }];
    const body = await loadArcgis(params('airports'), ctxWith(layerServer(all)), FAST);
    expect(body.features.map((f) => f.id)).toEqual(['airports#1']);
  });
});

function classFeature(id: number) {
  return {
    type: 'Feature',
    id,
    geometry: { type: 'Polygon', coordinates: [[[-105, 40], [-104, 40], [-104, 39], [-105, 40]]] },
    properties: { OBJECTID: id, LOCAL_TYPE: 'CLASS_B', NAME: 'X', LOWER_VAL: 0, LOWER_UOM: 'FT', LOWER_CODE: 'SFC', UPPER_VAL: 10000, UPPER_UOM: 'FT', UPPER_CODE: 'MSL', COUNTRY: '' },
  };
}

describe('arcgis source: validation and failure', () => {
  it('rejects a 200 with an error object', () => {
    expect(() => validatePage({ error: { code: 400, message: 'Invalid field' } }, 'u')).toThrow(/Invalid field/);
  });
  it('rejects a body with no features array', () => {
    expect(() => validatePage({ type: 'FeatureCollection' }, 'u')).toThrow(UpstreamError);
  });
  it('a 250-byte non-JSON 200 fails the load (after retries)', async () => {
    const junk = () => new Response('<html>' + ' '.repeat(240) + '</html>', { status: 200 });
    await expect(loadArcgis(params('class/b'), ctxWith(junk), FAST)).rejects.toThrow(/not JSON|HTTP/);
  });
  it('a national piece with zero features is a failure; a tile with zero is data', async () => {
    await expect(loadArcgis(params('class/b'), ctxWith(layerServer([])), FAST)).rejects.toThrow(/no features/);
    const tile = await loadArcgis(params('obstacles/200/39/-105'), ctxWith(layerServer([])), FAST);
    expect(tile.features).toEqual([]);
    expect(tile.version).toBe('1793277226047');
  });
  it('fails when the server stops flagging truncation before the count is reached', async () => {
    const all = Array.from({ length: 10 }, (_, i) => point(i + 1));
    const lying: Handler = (url) => {
      if (url.searchParams.get('returnCountOnly')) return json({ count: 10 });
      if (!url.pathname.endsWith('/query')) return json({ editingInfo: { dataLastEditDate: 1 } });
      return json({ type: 'FeatureCollection', features: all.slice(0, 4) });
    };
    await expect(loadArcgis(params('airports'), ctxWith(lying), FAST)).rejects.toThrow(/4 of 10/);
  });
  it('fails on an empty page that is still flagged as truncated (no infinite loop)', async () => {
    const stuck: Handler = (url) => {
      if (url.searchParams.get('returnCountOnly')) return json({ count: 5 });
      return json({ type: 'FeatureCollection', features: [], properties: { exceededTransferLimit: true } });
    };
    await expect(fetchQueryRows(queriesFor(params('airports'))[0], ctxWith(stuck), FAST)).rejects.toThrow(/empty page/);
  });
  it('retries a transient 503 on a page', async () => {
    const all = Array.from({ length: 3 }, (_, i) => point(i + 1));
    const inner = layerServer(all);
    let failed = false;
    const flaky: Handler = (url) => {
      if (url.searchParams.has('resultOffset') && !failed) {
        failed = true;
        return new Response('', { status: 503 });
      }
      return inner(url);
    };
    const body = await loadArcgis(params('airports'), ctxWith(flaky), FAST);
    expect(body.features).toHaveLength(3);
  });
  it('gives up after repeated failures', async () => {
    await expect(loadArcgis(params('airports'), ctxWith(() => new Response('', { status: 503 })), FAST)).rejects.toThrow(/HTTP 503/);
  });
  it('stops at maxPages and says so', async () => {
    const all = Array.from({ length: 2500 }, (_, i) => point(i + 1));
    const body = await loadArcgis(params('airports'), ctxWith(layerServer(all)), { ...FAST, maxPages: 1 });
    expect(body.features).toHaveLength(1000);
    expect(body.partial).toBeTruthy();
  });
});

describe('arcgis source: query table', () => {
  it('has a query for every piece the registry can match', () => {
    const ids = [
      ...['b', 'c', 'd', 'e2', 'e3', 'e4', 'e6', 'e5-700', 'e5-other', 'modec'].map((s) => `class/${s}`),
      ...['p', 'r', 'w', 'a', 'moa'].map((s) => `sua/${s}`),
      ...['adiz', 'nsa', 'sata', 'def', 'artcc-l', 'artcc-h', 'fir', 'cta'].map((s) => `boundary/${s}`),
      ...['low', 'high', 'ocean'].map((s) => `airways/${s}`),
      'mtr/arcgis', 'holds', 'airports', 'runways', 'navaids', 'fixes', 'obstacles/1000', 'obstacles/500/30/-100', 'obstacles/200/39/-105', 'uas-nsr/35/-80',
    ];
    for (const id of ids) {
      const qs = queriesFor(params(id));
      expect(qs.length, id).toBeGreaterThan(0);
      for (const q of qs) {
        expect(q.where, id).toBeTruthy();
        expect(q.outFields, id).toContain('OBJECTID');
        // polygons and lines are always generalized (D7)
        if (/^(class|sua|boundary|airways|mtr|runways|uas-nsr)/.test(id)) expect(q.maxAllowableOffset, id).toBeGreaterThan(0);
      }
    }
  });
  it('splits Class E5 at 700 ft with a null-safe complement', () => {
    expect(queriesFor(params('class/e5-700'))[0].where).toBe("LOCAL_TYPE='CLASS_E5' AND LOWER_VAL=700");
    expect(queriesFor(params('class/e5-other'))[0].where).toContain('LOWER_VAL IS NULL');
    expect(queriesFor(params('class/modec'))[0].where).toBe("TYPE_CODE='MODE-C'");
  });
  it('obstacle tiers are cumulative thresholds', () => {
    expect(queriesFor(params('obstacles/1000'))[0].where).toBe('AGL>=1000');
    expect(queriesFor(params('obstacles/500/30/-100'))[0].where).toBe('AGL>=500');
    expect(queriesFor(params('obstacles/200/39/-105'))[0].where).toBe('AGL>=200');
  });
  it('tile envelopes re-wrap unwrapped longitudes and split at 180', () => {
    expect(tileEnvelopes(39, -105, 1)).toEqual([[-105, 39, -104, 40]]);
    expect(tileEnvelopes(10, -220, 10)).toEqual([[140, 10, 150, 20]]);
    expect(tileEnvelopes(50, -185, 10)).toEqual([[175, 50, 180, 60], [-180, 50, -175, 60]]);
  });
  it('a tile query sends its envelope', async () => {
    const log: URL[] = [];
    await loadArcgis(params('obstacles/200/39/-105'), ctxWith(layerServer([]), log), FAST);
    const q = log.find((u) => u.searchParams.has('resultOffset'))!;
    expect(q.searchParams.get('geometry')).toBe('-105,39,-104,40');
    expect(q.searchParams.get('geometryType')).toBe('esriGeometryEnvelope');
  });
  it('uas-nsr merges two services and prefixes the part-time ids', async () => {
    const dod = { type: 'Feature', id: 1, geometry: { type: 'Polygon', coordinates: [[[-78, 34], [-77, 34], [-77, 35], [-78, 34]]] }, properties: { OBJECTID: 1, FAA_ID: 'A', Facility: 'A', Floor: 'Surface', Ceiling: "400' AGL" } };
    const handler: Handler = (url) => {
      const service = url.pathname.split('/')[5];
      const date = service === 'DoD_Mar_13' ? 11 : 22;
      return layerServer([dod], { date })(url);
    };
    const body = await loadArcgis(params('uas-nsr/30/-80'), ctxWith(handler), FAST);
    expect(body.version).toBe('11-22');
    expect(body.features.map((f) => f.id)).toEqual(['uas-nsr/30/-80#1', 'uas-nsr/30/-80#pt1']);
  });
});

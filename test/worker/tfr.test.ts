import { describe, expect, it } from 'vitest';
import multiXml from '../fixtures/raw/tfr-detail-multi-6_9661.xml?raw';
import singleXml from '../fixtures/raw/tfr-detail-single-6_9880.xml?raw';
import list from '../fixtures/raw/tfr-list.json';
import wfs from '../fixtures/raw/tfr-wfs-v_tfr_loc.json';
import expectedIndex from '../fixtures/pieces/tfr/index.json';
import expected9880 from '../fixtures/pieces/tfr/detail/6_9880.json';
import expected9661 from '../fixtures/pieces/tfr/detail/6_9661.json';
import type { Env } from '../../worker/env';
import type { SourceContext } from '../../worker/pieces/source';
import { parseXnotam, tfrDetailSource, tfrIndexSource } from '../../worker/sources/tfr';

const NOW = new Date('2026-11-27T22:10:00.000Z');

function ctx(routes: Record<string, string | (() => Response)>, calls: string[] = []): SourceContext {
  return {
    env: {} as Env,
    now: () => NOW,
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const key = Object.keys(routes).find((k) => url.includes(k));
      if (!key) return new Response('nope', { status: 404 });
      const r = routes[key];
      return typeof r === 'function' ? r() : new Response(r);
    }) as typeof fetch,
  };
}

const json = (x: unknown): string => JSON.stringify(x);

describe('tfr/index', () => {
  const routes = {
    getTfrList: json(list),
    noShapeTfrList: json([{ notam_id: '6/3366', cns_location_id: 'FDC', title: 'x', legal: 'SECURITY', state: 'USA', last_modification_datetime: '1' }]),
    V_TFR_LOC: json(wfs),
  };
  it('matches the fixture: joined outlines, multi-area as MultiPolygon, shape-less with null geometry', async () => {
    const body = await tfrIndexSource.load({}, ctx(routes));
    // The fixture keeps the feed's leading spaces on shape-less titles; the source trims them.
    const trimmed = { ...expectedIndex, features: expectedIndex.features.map((f) => ({ ...f, properties: { ...f.properties, name: f.properties.name.trim() } })) };
    expect(body).toEqual(trimmed);
    const noShape = body.features.filter((f) => f.geometry === null);
    expect(noShape.map((f) => f.properties.notamId)).toEqual(['6/3366', '5/3402', '1/5060']);
  });
  it('survives a failing noShape feed but not a failing list or outline feed', async () => {
    const r2 = { ...routes, noShapeTfrList: () => new Response('x', { status: 500 }) };
    expect((await tfrIndexSource.load({}, ctx(r2))).features).toHaveLength(8);
    await expect(tfrIndexSource.load({}, ctx({ ...routes, V_TFR_LOC: () => new Response('<html>', { status: 200 }) }))).rejects.toThrow();
    await expect(tfrIndexSource.load({}, ctx({ ...routes, getTfrList: () => new Response('x', { status: 503 }) }))).rejects.toThrow();
  });
});

describe('tfr/detail', () => {
  it('parses the single-area XNOTAM to the fixture', () => {
    const body = parseXnotam(singleXml, '6/9880', 'SECURITY', '202611271857', '2026-11-27T22:10:00.000Z');
    expect(body).toEqual(expected9880);
  });
  it('parses the multi-area XNOTAM (circles) to the fixture, each area with its own times', () => {
    const body = parseXnotam(multiXml, '6/9661', 'VIP', '202611240318', '2026-11-27T22:10:00.000Z');
    expect(body).toEqual(expected9661);
    expect(body.features.map((f) => f.properties.times)).toHaveLength(3);
  });
  it('densifies arcs and circles when no merged outline exists', () => {
    const xml = (avx: string): string => `<XNOTAM-Update><Group><Add><Not><dateEffective>2026-01-01T00:00:00</dateEffective><dateExpire>2026-01-02T00:00:00</dateExpire><TfrNot><TFRAreaGroup>
      <aseTFRArea><AseUid><codeId>1</codeId></AseUid><txtName>Area A</txtName><codeDistVerUpper>ALT</codeDistVerUpper><valDistVerUpper>18000</valDistVerUpper><uomDistVerUpper>FT</uomDistVerUpper>
      <codeDistVerLower>SFC</codeDistVerLower><valDistVerLower>0</valDistVerLower><uomDistVerLower>FT</uomDistVerLower></aseTFRArea>
      <Aac><AacUid><AseUidChi><codeId>1</codeId></AseUidChi><AseUidPar><codeId>2</codeId></AseUidPar></AacUid></Aac>
      <aseShapes><AseUid><codeId>2</codeId></AseUid><Abd>${avx}</Abd></aseShapes></TFRAreaGroup></TfrNot></Not></Add></Group></XNOTAM-Update>`;
    const circle = parseXnotam(xml('<Avx><codeType>CIR</codeType><geoLat>40.0N</geoLat><geoLong>100.0W</geoLong><valRadiusArc>10</valRadiusArc><uomRadiusArc>NM</uomRadiusArc></Avx>'), '1/1', 'X', 'v', 'f');
    const f = circle.features[0];
    expect(f.geometry?.type).toBe('Polygon');
    expect((f.geometry as { coordinates: number[][][] }).coordinates[0].length).toBe(37);
    expect(f.properties.attrs?.circleRadiusNm).toBe(10);
    expect(f.properties.upper).toMatchObject({ ft: 18000, ref: 'MSL' });
    // A half circle: two points 10 NM either side of the centre joined by a clockwise arc, then a straight closing leg.
    const arc = parseXnotam(
      xml(
        '<Avx><codeType>GRC</codeType><geoLat>40.0N</geoLat><geoLong>100.0W</geoLong></Avx>' +
          '<Avx><codeType>CWA</codeType><geoLat>40.0N</geoLat><geoLong>099.7W</geoLong><geoLatArc>40.0N</geoLatArc><geoLongArc>099.85W</geoLongArc></Avx>' +
          '<Avx><codeType>GRC</codeType><geoLat>39.9N</geoLat><geoLong>099.85W</geoLong></Avx>',
      ),
      '1/1', 'X', 'v', 'f',
    );
    const ring = (arc.features[0].geometry as { coordinates: number[][][] }).coordinates[0];
    expect(ring.length).toBeGreaterThan(8);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    const lats = ring.map((p) => p[1]);
    expect(Math.max(...lats)).toBeGreaterThan(40.05); // clockwise from west goes over the top
  });
  it('expands an arc vertex that carries only its centre: previous vertex to next vertex around the centre', () => {
    const xml = `<XNOTAM-Update><Group><Add><Not><TfrNot><TFRAreaGroup>
      <aseTFRArea><AseUid><codeId>1</codeId></AseUid><txtName>Area A</txtName></aseTFRArea>
      <Aac><AacUid><AseUidChi><codeId>1</codeId></AseUidChi><AseUidPar><codeId>2</codeId></AseUidPar></AacUid></Aac>
      <aseShapes><AseUid><codeId>2</codeId></AseUid><Abd>
        <Avx><codeType>GRC</codeType><geoLat>40.0N</geoLat><geoLong>100.0W</geoLong></Avx>
        <Avx><codeType>CWA</codeType><geoLatArc>40.0N</geoLatArc><geoLongArc>099.85W</geoLongArc><valRadiusArc>6.9</valRadiusArc><uomRadiusArc>NM</uomRadiusArc></Avx>
        <Avx><codeType>GRC</codeType><geoLat>40.0N</geoLat><geoLong>099.7W</geoLong></Avx>
        <Avx><codeType>GRC</codeType><geoLat>39.9N</geoLat><geoLong>099.85W</geoLong></Avx>
      </Abd></aseShapes></TFRAreaGroup></TfrNot></Not></Add></Group></XNOTAM-Update>`;
    const f = parseXnotam(xml, '1/1', 'X', 'v', 'f').features[0];
    const ring = (f.geometry as { coordinates: number[][][] }).coordinates[0];
    expect(ring.length).toBeGreaterThan(20); // a 180 degree sweep at 7.5 degrees a step, not a chord
    const nm = (p: number[]): number => Math.hypot((p[0] + 99.85) * Math.cos((40 * Math.PI) / 180), p[1] - 40) * 60;
    const arcMax = Math.max(...ring.map(nm));
    const start = nm([-100, 40]);
    expect(Math.abs(arcMax - start) / start).toBeLessThan(0.02);
    expect(Math.max(...ring.map((p) => p[1]))).toBeGreaterThan(40.05); // clockwise from the west goes over the top
  });
  it('a valid XNOTAM with no usable boundary is cached empty with a reason, not thrown', () => {
    const xml = `<XNOTAM-Update><Group><Add><Not><TfrNot><TFRAreaGroup>
      <aseTFRArea><AseUid><codeId>1</codeId></AseUid><txtName>Area A</txtName></aseTFRArea></TFRAreaGroup></TfrNot></Not></Add></Group></XNOTAM-Update>`;
    const body = parseXnotam(xml, '1/1', 'X', 'v', 'f');
    expect(body.features).toEqual([]);
    expect(body.partial).toBe('no boundary published');
  });
  it('bounds the detail id and shares the list across jobs with different fetch closures', async () => {
    expect(tfrDetailSource.match('tfr/detail/6/9880')).toBeTruthy();
    expect(tfrDetailSource.match('tfr/detail/123/9880')).toBeNull();
    expect(tfrDetailSource.match('tfr/detail/6/12345678')).toBeNull();
    const env = {} as Env;
    const calls: string[] = [];
    const a = { ...ctx({ getTfrList: json(list) }, calls), env };
    const b = { ...ctx({ getTfrList: json(list) }, calls), env }; // a new fetch closure, as the loader makes per job
    await tfrDetailSource.version({ notamId: '6/9880' }, a);
    await tfrDetailSource.version({ notamId: '6/9661' }, b);
    expect(calls.filter((u) => u.includes('getTfrList'))).toHaveLength(1);
  });
  it('rejects a body that is not a TFR XNOTAM', () => {
    expect(() => parseXnotam('<html><body>Access denied</body></html>', '1/1', 'X', 'v', 'f')).toThrow();
    expect(() => parseXnotam(singleXml.slice(0, 3000), '6/9880', 'X', 'v', 'f')).toThrow();
  });
  it('versions by the list mod_abs_time and loads the detail file', async () => {
    const calls: string[] = [];
    const c = ctx({ getTfrList: json(list), 'detail_6_9880.xml': singleXml }, calls);
    expect(tfrDetailSource.match('tfr/detail/6/9880')).toEqual({ notamId: '6/9880' });
    expect(await tfrDetailSource.version({ notamId: '6/9880' }, c)).toBe('202611271857');
    const body = await tfrDetailSource.load({ notamId: '6/9880' }, c);
    expect(body.version).toBe('202611271857');
    expect(body.piece).toBe('tfr/detail/6/9880');
    expect(calls.filter((u) => u.includes('getTfrList'))).toHaveLength(1); // shared within a few seconds
    await expect(tfrDetailSource.version({ notamId: '9/9999' }, ctx({ getTfrList: json(list) }))).rejects.toThrow(/not in the current list/);
  });
});

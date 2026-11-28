import { describe, expect, it } from 'vitest';
import gairmet from '../fixtures/raw/wx-gairmet.json';
import airsigmet from '../fixtures/raw/wx-airsigmet.json';
import cwa from '../fixtures/raw/wx-cwa.json';
import { defaultContext } from '../../worker/pieces/source';
import { normalizeWx, wxSource } from '../../worker/sources/wx';
import type { Env } from '../../worker/env';

const NOW = '2026-11-28T15:00:00.000Z';
const ctxWith = (fetchImpl: typeof fetch) => ({ ...defaultContext({} as Env), fetch: fetchImpl, now: () => new Date(NOW) });

describe('wx normalize', () => {
  it('gairmet: areal features with limits, lines dropped and counted', () => {
    const b = normalizeWx('gairmet', gairmet, NOW);
    expect(b.piece).toBe('wx/gairmet');
    expect(b.features.length).toBe((gairmet.features as any[]).filter((f) => f.geometry.type === 'Polygon').length);
    expect(b.partial).toMatch(/non-areal/);
    const ids = b.features.map((f) => f.properties.id);
    expect(new Set(ids).size).toBe(ids.length);
    const turb = b.features.find((f) => f.properties.type === 'TURB-LO')!.properties;
    expect(turb.layer).toBe('wx-gairmet');
    expect(turb.lower).toMatchObject({ ft: 0, ref: 'SFC' });
    expect(turb.upper).toMatchObject({ ft: 18000, ref: 'STD' });
    expect(turb.times!.end).toBe('2026-11-28T21:00:00.000Z');
    const ice = b.features.find((f) => f.properties.type === 'ICE')!.properties;
    // base FZL: lower is the bottom of the freezing-level range (fzlbase)
    expect(ice.lower!.ft === 0 || ice.lower!.ft! % 100 === 0).toBe(true);
    expect(ice.upper!.ft).toBe(12000);
    const ifr = b.features.find((f) => f.properties.type === 'IFR')!.properties;
    expect(ifr.lower).toMatchObject({ ft: 0, ref: 'SFC' });
    expect(ifr.upper).toMatchObject({ ft: null, ref: 'UNL' });
  });
  it('airsigmet: feet become flight levels from 18000', () => {
    const b = normalizeWx('airsigmet', airsigmet, NOW);
    const p = b.features[0].properties;
    expect(p.layer).toBe('wx-airsigmet');
    expect(p.name).toBe('SIGMET ROMEO 7');
    expect(p.lower).toMatchObject({ ft: 24000, ref: 'STD' });
    expect(p.upper).toMatchObject({ ft: 37000, ref: 'STD' });
    expect(p.times).toEqual({ start: '2026-11-28T15:21:00.000Z', end: '2026-11-28T19:20:00.000Z' });
    expect(b.partial).toBeUndefined();
  });
  it('cwa: base/top in feet', () => {
    const b = normalizeWx('cwa', cwa, NOW);
    const p = b.features[0].properties;
    expect(p.ident).toBe('ZHU');
    expect(p.lower).toMatchObject({ ft: 20000 });
    expect(p.upper).toMatchObject({ ft: 40000 });
  });
  it('rejects a body that is not a FeatureCollection', () => {
    expect(() => normalizeWx('cwa', { error: 'x' }, NOW)).toThrow();
  });
  it('unwraps longitudes east of the antimeridian', () => {
    const b = normalizeWx('cwa', { features: [{ properties: { hazard: 'TURB' }, geometry: { type: 'Polygon', coordinates: [[[179, 50], [-179, 50], [-179, 51], [179, 50]]] } }] }, NOW);
    const xs = (b.features[0].geometry as any).coordinates[0].map((c: number[]) => c[0]);
    expect(Math.max(...xs)).toBeLessThanOrEqual(180);
    expect(xs).toContain(-181);
  });
});

describe('wxSource', () => {
  it('matches ids and is a ttl source', async () => {
    expect(wxSource.match('wx/gairmet')).toEqual({ product: 'gairmet' });
    expect(wxSource.match('wx/other')).toBeNull();
    expect(await wxSource.version({ product: 'cwa' }, ctxWith(fetch))).toBeNull();
  });
  it('loads from the right URL; 204 is an empty piece; junk throws', async () => {
    const urls: string[] = [];
    const ok = ctxWith((async (u: string) => (urls.push(u), new Response(JSON.stringify(cwa)))) as any);
    const body = await wxSource.load({ product: 'cwa' }, ok);
    expect(urls[0]).toBe('https://aviationweather.gov/api/data/cwa?format=geojson');
    expect(body.version).toBe(NOW);
    const empty = await wxSource.load({ product: 'cwa' }, ctxWith((async () => new Response(null, { status: 204 })) as any));
    expect(empty.features).toEqual([]);
    await expect(wxSource.load({ product: 'cwa' }, ctxWith((async () => new Response('<html>')) as any))).rejects.toThrow();
    await expect(wxSource.load({ product: 'cwa' }, ctxWith((async () => new Response('x', { status: 500 })) as any))).rejects.toThrow();
  });
});

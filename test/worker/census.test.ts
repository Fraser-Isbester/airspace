import { describe, expect, it } from 'vitest';
import raw from '../fixtures/raw/census-outline-20m.json';
import { defaultContext } from '../../worker/pieces/source';
import { censusSource, normalizeCensus } from '../../worker/sources/census';
import type { Env } from '../../worker/env';

const NOW = '2026-11-28T15:00:00.000Z';
/** The fixture holds 4 states; pad to a full-size answer so the truncation guard is satisfied. */
function full() {
  const feats = [...raw.features];
  for (let i = 0; feats.length < 52; i++) {
    const c = structuredClone(raw.features[1]) as any;
    c.properties.GEOID = `x${i}`;
    feats.push(c);
  }
  return { ...raw, features: feats };
}

describe('census normalize', () => {
  const body = normalizeCensus('20m', full(), NOW);
  it('one feature per state with the outline layer id', () => {
    expect(body.features.length).toBe(52);
    const co = body.features.find((f) => f.properties.ident === 'CO')!;
    expect(co.properties).toMatchObject({ layer: 'outline-states', type: 'STATE', name: 'Colorado', id: 'outline/20m#08' });
    expect(new Set(body.features.map((f) => f.properties.id)).size).toBe(52);
    expect(body.version).toBe(NOW);
  });
  it('keeps Alaska contiguous across 180 (unwrapped)', () => {
    const ak = body.features.find((f) => f.properties.ident === 'AK')!;
    const xs = JSON.stringify((ak.geometry as any).coordinates).match(/\[(-?[\d.]+),/g)!.map((s) => Number(s.slice(1, -1)));
    expect(Math.min(...xs)).toBeLessThan(-180);
    expect(Math.max(...xs)).toBeLessThanOrEqual(0);
  });
  it('rounds to 5 decimals', () => {
    const c = (body.features[0].geometry as any).coordinates.flat(3) as number[];
    for (const n of c) expect(Math.abs(n * 1e5 - Math.round(n * 1e5))).toBeLessThan(1e-6);
  });
  it('rejects truncated and malformed answers', () => {
    expect(() => normalizeCensus('20m', raw, NOW)).toThrow(/only 4/);
    expect(() => normalizeCensus('20m', { error: { code: 400 } }, NOW)).toThrow();
    expect(() => normalizeCensus('20m', { ...full(), exceededTransferLimit: true }, NOW)).toThrow();
  });
});

describe('censusSource', () => {
  it('matches, is a year ttl, queries the right sublayer', async () => {
    expect(censusSource.match('outline/5m')).toEqual({ resolution: '5m' });
    expect(censusSource.match('outline/1m')).toBeNull();
    expect(censusSource.checkIntervalMs({ resolution: '20m' })).toBe(365 * 24 * 3600_000);
    const urls: string[] = [];
    const ctx = { ...defaultContext({} as Env), now: () => new Date(NOW), fetch: (async (u: string) => (urls.push(u), new Response(JSON.stringify(full())))) as any };
    await censusSource.load({ resolution: '5m' }, ctx);
    await censusSource.load({ resolution: '20m' }, ctx);
    expect(urls[0]).toContain('/MapServer/8/query');
    expect(urls[1]).toContain('/MapServer/9/query');
    expect(urls[0]).toContain('outSR=4326');
  });
});

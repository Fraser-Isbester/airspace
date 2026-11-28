import { describe, expect, it } from 'vitest';
import raw from '../fixtures/raw/sua-schedule.json';
import expected from '../fixtures/pieces/sua/schedule.json';
import type { Env } from '../../worker/env';
import type { SourceContext } from '../../worker/pieces/source';
import { normalizeScheduleRow, suaScheduleSource } from '../../worker/sources/sua-schedule';

const NOW = new Date('2026-11-27T22:10:00.000Z');
const ctx = (body: unknown, urls: string[] = []): SourceContext => ({
  env: {} as Env,
  now: () => NOW,
  fetch: (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body));
  }) as typeof fetch,
});

describe('sua/schedule', () => {
  it('matches the fixture, joining SUA on ident and TFR rows on notamId', async () => {
    const urls: string[] = [];
    const body = await suaScheduleSource.load({}, ctx({ ...raw, totalFeatures: raw.features.length }, urls));
    expect(body).toEqual(expected);
    expect(urls[0]).toContain('CQL_FILTER=start_time%20IS%20NOT%20NULL');
    const tfr = body.features.find((f) => f.properties.notamId === '6/9880');
    expect(tfr?.properties.ident).toBeUndefined();
    expect(body.features.find((f) => f.properties.ident === 'R3804A')).toBeTruthy();
  });
  it('reads an upper of 0 (the TFR placeholder) as unspecified, not a zero-height ceiling', async () => {
    const row = { geometry: null, properties: { id: 1, airspace_name: '6/3366', airspace_type: 'SEC', type_class: 'TFR', start_time: '2026-01-01T00:00:00Z', low_altitude: 0, low_altitude_agl: 1, high_altitude: 0, high_altitude_agl: 1 } };
    const f = normalizeScheduleRow(row);
    expect(f?.properties.upper).toMatchObject({ ft: null, ref: 'UNL' });
    expect(f?.properties.lower).toMatchObject({ ft: 0, ref: 'SFC' });
    const real = normalizeScheduleRow({ ...row, properties: { ...row.properties, high_altitude: 20 } });
    expect(real?.properties.upper).toMatchObject({ ft: 2000, ref: 'AGL' });
  });
  it('never carries status_id', async () => {
    const body = await suaScheduleSource.load({}, ctx({ ...raw, totalFeatures: raw.features.length }));
    expect(JSON.stringify(body)).not.toContain('status');
  });
  it('rejects truncated and empty responses', async () => {
    await expect(suaScheduleSource.load({}, ctx(raw))).rejects.toThrow(/truncated/); // sample says 299, holds 18
    await expect(suaScheduleSource.load({}, ctx({ features: [] }))).rejects.toThrow();
    await expect(suaScheduleSource.load({}, ctx({ nope: 1 }))).rejects.toThrow();
  });
});

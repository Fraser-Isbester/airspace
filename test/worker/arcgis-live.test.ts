/**
 * Live smoke against the FAA ADDS ArcGIS host. Skipped unless VITE_ARCGIS_LIVE=1:
 *   VITE_ARCGIS_LIVE=1 npx vitest run test/worker/arcgis-live.test.ts
 * Makes about 6 requests: class/b whole, then one page of airports.
 */
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import { defaultContext } from '../../worker/pieces/source';
import { fetchQueryRows, loadArcgis, matchArcgis, queriesFor } from '../../worker/sources/arcgis';
import { normalizeArcgisRows } from '../../worker/normalize/geometry';

const live = Boolean((import.meta.env as Record<string, string | undefined>).VITE_ARCGIS_LIVE);
const ctx = defaultContext({} as Env);

describe.skipIf(!live)('live ArcGIS smoke', () => {
  it('loads class/b whole (about 369 features)', async () => {
    const body = await loadArcgis(matchArcgis('class/b')!, ctx);
    console.log(`class/b: ${body.features.length} features, version ${body.version}, ${JSON.stringify(body).length} bytes`);
    expect(body.features.length).toBeGreaterThan(330);
    expect(body.features.length).toBeLessThan(420);
    const f = body.features[0];
    expect(f.properties.layer).toBe('class-b');
    expect(f.properties.lower).toBeDefined();
    expect(body.version).toMatch(/^\d{13}$/);
  }, 120_000);

  it('loads one airports page', async () => {
    const p = matchArcgis('airports')!;
    const { rows, complete } = await fetchQueryRows(queriesFor(p)[0], ctx, { maxPages: 1 });
    const features = normalizeArcgisRows('airports', rows);
    console.log(`airports page: ${rows.length} rows, ${features.length} kept, complete=${complete}`);
    expect(rows.length).toBe(1000);
    expect(complete).toBe(false);
    expect(features.length).toBeGreaterThan(900);
    expect(features[0].geometry?.type).toBe('Point');
  }, 120_000);
});

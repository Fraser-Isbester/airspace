/// <reference types="vite/client" />
import { zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../worker/env';
import type { SourceContext } from '../../worker/pieces/source';
import {
  currentCycle,
  nasrSource,
  nasrZipUrl,
  normalizeApt,
  normalizeFrq,
  normalizeMtr,
  normalizeNasrZip,
  normalizeNav,
  normalizePja,
  parseCsv,
  parseCurrentCycleLink,
  readZipEntries,
  shiftCycle,
  MAX_ENTRY_BYTES,
  MAX_ZIP_BYTES,
  resetNasrCaches,
} from '../../worker/sources/nasr';
import aptCsv from '../fixtures/raw/nasr-apt-base.csv?raw';
import mtrBase from '../fixtures/raw/nasr-mtr-base-sample.csv?raw';
import mtrPt from '../fixtures/raw/nasr-mtr-pt-sample.csv?raw';
import navCsv from '../fixtures/raw/nasr-nav-base-sample.csv?raw';
import pjaCsv from '../fixtures/raw/nasr-pja-base-sample.csv?raw';
import aptExpected from '../fixtures/pieces/nasr/apt.json';

const utf8 = (s: string) => new TextEncoder().encode(s);

describe('cycle dates', () => {
  it('anchors on 2026-11-26 and steps 28 days', () => {
    expect(currentCycle(new Date('2026-11-26T00:00:00Z'))).toBe('2026-11-26');
    expect(currentCycle(new Date('2026-11-28T12:00:00Z'))).toBe('2026-11-26');
    expect(currentCycle(new Date('2026-12-23T23:59:59Z'))).toBe('2026-11-26');
    expect(currentCycle(new Date('2026-12-24T00:00:00Z'))).toBe('2026-12-24');
    expect(currentCycle(new Date('2027-01-21T00:00:00Z'))).toBe('2027-01-21');
  });
  it('goes backwards before the anchor', () => {
    expect(currentCycle(new Date('2026-11-25T23:00:00Z'))).toBe('2026-10-29');
    expect(currentCycle(new Date('2026-01-01T00:00:00Z'))).toBe('2025-12-25');
    expect(shiftCycle('2026-11-26', -1)).toBe('2026-10-29');
  });
  it('builds the zip URL', () => {
    expect(nasrZipUrl('2026-11-26', 'nav')).toBe('https://nfdc.faa.gov/webContent/28DaySub/extra/26_Nov_2026_NAV_CSV.zip');
    expect(nasrZipUrl('2027-01-21', 'apt')).toBe('https://nfdc.faa.gov/webContent/28DaySub/extra/21_Jan_2027_APT_CSV.zip');
  });
  it('scrapes the Current link, not the upcoming one', () => {
    const html = `<a href="./../NASR_Subscription/2026-12-24">next</a><h2>Current</h2>\n<ul><li><a href="./../NASR_Subscription/2026-11-26">x</a></li></ul><h2>Archives</h2><a href="./../NASR_Subscription/2026-10-29">`;
    expect(parseCurrentCycleLink(html)).toBe('2026-11-26');
    expect(parseCurrentCycleLink('<p>nothing</p>')).toBeNull();
  });
});

describe('csv', () => {
  it('handles quotes, escapes, embedded newlines and empty cells', () => {
    const rows = parseCsv('A,B,C\r\n"x,1","he said ""hi""\nbye",\n,2,3\n"last",,');
    expect(rows).toEqual([
      { A: 'x,1', B: 'he said "hi"\nbye', C: '' },
      { A: '', B: '2', C: '3' },
      { A: 'last', B: '', C: '' },
    ]);
  });
});

describe('zip', () => {
  it('reads one entry without inflating the others', () => {
    const zip = zipSync({ 'BAD.csv': utf8('x'.repeat(2000)), 'APT_BASE.csv': utf8('A\n1\n') });
    // Corrupt BAD.csv's deflate stream (first entry: 30 byte header + name). Inflating it would throw.
    const bad = zip.slice();
    bad.fill(0xff, 30 + 'BAD.csv'.length, 30 + 'BAD.csv'.length + 6);
    expect(readZipEntries(bad, ['APT_BASE.csv'])).toEqual({ 'APT_BASE.csv': 'A\n1\n' });
    expect(() => readZipEntries(zip, ['MISSING.csv'])).toThrow(/no entry/);
  });
});

describe('apt', () => {
  it('matches the hand-checked fixture', () => {
    const features = normalizeApt(aptCsv);
    expect(features).toEqual(aptExpected.features);
  });
  it('runs through a zip with other entries', () => {
    const zip = zipSync({ 'APT_BASE.csv': utf8(aptCsv), 'APT_RWY.csv': utf8('junk') });
    expect(normalizeNasrZip('apt', zip)).toEqual(aptExpected.features);
  });
});

describe('nav', () => {
  const features = normalizeNav(navCsv);
  it('is table-only, with unique ids even when a NAV_ID repeats', () => {
    expect(features.every((f) => f.geometry === null && f.properties.layer === 'navaids')).toBe(true);
    const ids = features.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(features.filter((f) => f.properties.ident === 'DEN').length).toBe(2);
  });
  it('carries frequency and channel', () => {
    const den = features.find((f) => f.properties.ident === 'DEN' && f.properties.type === 'VOR/DME')!;
    expect(den.properties.attrs).toMatchObject({ navType: 'VOR/DME', freq: '117.9', channel: '126X', elevFt: 5452.1, state: 'CO', artcc: 'ZDV' });
  });
});

describe('frq', () => {
  const csv = [
    'EFF_DATE,FACILITY,FAC_NAME,FACILITY_TYPE,ARTCC_OR_FSS_ID,CPDLC,TOWER_HRS,SERVICED_FACILITY,SERVICED_FAC_NAME,SERVICED_SITE_TYPE,LAT_DECIMAL,LONG_DECIMAL,SERVICED_CITY,SERVICED_STATE,SERVICED_COUNTRY,TOWER_OR_COMM_CALL,PRIMARY_APPROACH_RADIO_CALL,FREQ,SECTORIZATION,FREQ_USE,REMARK',
    ...[
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '118.75', '', 'CD/P'],
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '124.3', 'RWY 17R/35L', 'LCL/P'],
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '124.3', 'RWY 17R/35L', 'LCL/P'],
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '322.45', 'RWY 17R/35L', 'LCL/P'],
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '125.6', 'ARR', 'D-ATIS'],
      ['DEN', 'ATCT', 'DEN', 'DENVER', 'AIRPORT', '121.5', '', 'EMERG'],
      ['D01', 'TRACON', 'DEN', 'DENVER', 'AIRPORT', '119.3', 'NORTH', 'APCH/P IC'],
      ['D01', 'TRACON', 'DEN', 'DENVER', 'AIRPORT', '119.3', '', 'FLATI STAR'],
      ['DEN', 'NAVAID', 'DEN', 'DENVER', 'VOR/DME', '117.9/126X', '', 'DEN VOR/DME'],
      ['00C', 'NON-ATCT', '00C', 'ANIMAS AIR PARK', 'AIRPORT', '122.8', '', 'CTAF'],
      ['00C', 'NON-ATCT', '00C', 'ANIMAS AIR PARK', 'AIRPORT', '122.8', '', 'UNICOM'],
      ['XXX', 'NON-ATCT', 'XXX', 'ONLY EMERG', 'AIRPORT', '121.5', '', 'EMERG'],
    ].map((r) => `"2026/11/26","${r[0]}","","${r[1]}","","","","${r[2]}","${r[3]}","${r[4]}",,,"","","US","","","${r[5]}","${r[6]}","${r[7]}",""`),
  ].join('\n');
  const features = normalizeFrq(csv);
  it('groups civil frequencies per airport and drops the noise', () => {
    expect(features.map((f) => f.properties.ident)).toEqual(['DEN', '00C']);
    expect(features[0].geometry).toBeNull();
    expect(features[0].properties.layer).toBe('airports');
    expect(features[0].properties.attrs).toEqual({ clearance: '118.75', tower: '124.3', atis: '125.6', approach: '119.3' });
    expect(features[1].properties.attrs).toEqual({ ctaf: '122.8', unicom: '122.8' });
  });
});

describe('mtr', () => {
  const features = normalizeMtr(mtrBase, mtrPt);
  it('emits only VR routes as lines', () => {
    expect(features.map((f) => f.properties.ident).sort()).toEqual(['VR025', 'VR097']);
    for (const f of features) {
      expect(f.properties.layer).toBe('mtr');
      expect(['LineString', 'MultiLineString']).toContain(f.geometry!.type);
    }
  });
  it('starts at the first point of the route', () => {
    const vr97 = features.find((f) => f.properties.ident === 'VR097')!;
    const first = parseCsv(mtrPt).find((r) => r.ROUTE_TYPE_CODE === 'VR' && r.ROUTE_ID === '097' && r.ROUTE_PT_SEQ === '10')!;
    const g = vr97.geometry!;
    const firstCoord = g.type === 'LineString' ? g.coordinates[0] : g.type === 'MultiLineString' ? g.coordinates[0][0] : null;
    expect(firstCoord).toEqual([Number(first.LONG_DECIMAL), Number(first.LAT_DECIMAL)]);
  });
});

describe('pja', () => {
  const features = normalizePja(pjaCsv);
  it('is a point with a radius, defaulted when blank', () => {
    expect(features.length).toBeGreaterThanOrEqual(2);
    const blank = features.find((f) => f.properties.ident === 'PAK002')!;
    expect(blank.geometry).toEqual({ type: 'Point', coordinates: [-146.96549241, 64.75728119] });
    expect(blank.properties.attrs).toMatchObject({ radiusNm: 3, radiusDefaulted: 1 });
    expect(blank.properties.upper).toEqual({ ft: 3500, ref: 'MSL', raw: '3500 FT MSL' });
    const set = features.find((f) => f.properties.ident === 'PAK004')!;
    expect(set.properties.attrs).toMatchObject({ radiusNm: 3 });
    expect(set.properties.attrs!.radiusDefaulted).toBeUndefined();
    expect(features.every((f) => f.properties.layer === 'pja')).toBe(true);
  });
});

describe('source', () => {
  const env = {} as Env;
  const now = new Date('2026-11-28T00:00:00Z');
  const mk = (handler: (url: string, init?: RequestInit) => Response): { ctx: SourceContext; urls: string[] } => {
    resetNasrCaches();
    const urls: string[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      return handler(String(input), init);
    }) as typeof fetch;
    return { ctx: { env, fetch: f, now: () => now }, urls };
  };
  const params = nasrSource.match('nasr/pja')!;

  it('matches only the five products', () => {
    expect(nasrSource.match('nasr/apt')).toEqual({ product: 'apt' });
    expect(nasrSource.match('nasr/xyz')).toBeNull();
  });

  it('version probes with a ranged GET and returns the computed cycle', async () => {
    const { ctx, urls } = mk(() => new Response('P', { status: 206 }));
    expect(await nasrSource.version(params, ctx)).toBe('2026-11-26');
    expect(urls).toEqual(['https://nfdc.faa.gov/webContent/28DaySub/extra/26_Nov_2026_PJA_CSV.zip']);
  });

  it('falls back to the index page when the computed zip 404s', async () => {
    const { ctx, urls } = mk((url, init) => {
      if (url.includes('26_Nov_2026')) return new Response('', { status: 404 });
      if (url.includes('NASR_Subscription')) return new Response('<h2>Current</h2><a href="./../NASR_Subscription/2026-10-29">');
      expect((init?.headers as Headers).get('Range')).toBe('bytes=0-0');
      return new Response('P', { status: 206 });
    });
    expect(await nasrSource.version(params, ctx)).toBe('2026-10-29');
    expect(urls.length).toBe(3);
  });

  it('propagates non-404 failures without scraping', async () => {
    const { ctx, urls } = mk(() => new Response('', { status: 503 }));
    await expect(nasrSource.version(params, ctx)).rejects.toThrow(/503/);
    expect(urls.length).toBe(1);
  });

  it('probes once for the cycle across version() and load(), and scrapes the index at most once', async () => {
    const zip = zipSync({ 'PJA_BASE.csv': utf8(pjaCsv) });
    const { ctx, urls } = mk((u, init) => {
      if (u.includes('NASR_Subscription')) return new Response('<h2>Current</h2><a href="/NASR_Subscription/2026-10-29">x</a>');
      if (u.includes('26_Nov_2026')) return new Response('', { status: 404 });
      return (init?.headers as Headers).has('Range') ? new Response('P', { status: 206 }) : new Response(zip);
    });
    await nasrSource.version(params, ctx);
    await nasrSource.load(params, ctx);
    expect(urls.filter((u) => u.includes('NASR_Subscription'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('Range') || u.includes('29_Oct_2026_PJA')).length).toBe(2); // one ranged probe, one download
    expect(urls.filter((u) => u.includes('26_Nov_2026'))).toHaveLength(1);
  });

  it('refuses a zip whose entry would inflate past the cap, and an oversize download', async () => {
    const big = zipSync({ 'APT_BASE.csv': new Uint8Array(MAX_ENTRY_BYTES + 1) });
    expect(() => readZipEntries(big, ['APT_BASE.csv'])).toThrow(/limit/);
    const { ctx } = mk((_u, init) => ((init?.headers as Headers).has('Range') ? new Response('P', { status: 206 }) : new Response('x', { headers: { 'Content-Length': String(MAX_ZIP_BYTES + 1) } })));
    await expect(nasrSource.load(params, ctx)).rejects.toThrow(/limit/);
  });

  it('load downloads the zip and returns a PieceBody', async () => {
    const zip = zipSync({ 'PJA_BASE.csv': utf8(pjaCsv), 'PJA_CON.csv': utf8('x') });
    const { ctx } = mk((_u, init) => ((init?.headers as Headers).has('Range') ? new Response('P', { status: 206 }) : new Response(zip)));
    const body = await nasrSource.load(params, ctx);
    expect(body).toMatchObject({ piece: 'nasr/pja', version: '2026-11-26', fetchedAt: now.toISOString() });
    expect(body.features.length).toBeGreaterThanOrEqual(2);
  });
});

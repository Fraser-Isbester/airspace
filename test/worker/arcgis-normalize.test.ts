import { describe, expect, it } from 'vitest';
import type { Feature, FeatureGeometry, PieceBody } from '../../shared/contract';
import { arcgisLimits, keepForCountry, limitFromText } from '../../worker/normalize/limits';
import {
  buildPieceBody,
  groupAirways,
  normalizeArcgisRow,
  normalizeArcgisRows,
  normalizeGeometry,
  type ArcgisRow,
} from '../../worker/normalize/geometry';
import airports from '../fixtures/pieces/airports.json';
import airwaysLow from '../fixtures/pieces/airways/low.json';
import adiz from '../fixtures/pieces/boundary/adiz.json';
import classB from '../fixtures/pieces/class/b.json';
import e5Other from '../fixtures/pieces/class/e5-other.json';
import e5700 from '../fixtures/pieces/class/e5-700.json';
import suaMoa from '../fixtures/pieces/sua/moa.json';
import rawAirports from '../fixtures/raw/arcgis-airports.geojson?raw';
import rawAts from '../fixtures/raw/arcgis-ats-low.geojson?raw';
import rawAdiz from '../fixtures/raw/arcgis-boundary-adiz.geojson?raw';
import rawClassB from '../fixtures/raw/arcgis-class-b.geojson?raw';
import rawE5Other from '../fixtures/raw/arcgis-class-e5-other.geojson?raw';
import rawE5700 from '../fixtures/raw/arcgis-class-e5-700.geojson?raw';
import rawMoa from '../fixtures/raw/arcgis-sua-moa.geojson?raw';
import rawFixes from '../fixtures/raw/arcgis-fixes.json';
import rawHolds from '../fixtures/raw/arcgis-holds.json';
import rawMtr from '../fixtures/raw/arcgis-mtr.json';
import rawNavaids from '../fixtures/raw/arcgis-navaids.json';
import rawObstacles from '../fixtures/raw/arcgis-obstacles.json';
import rawRunways from '../fixtures/raw/arcgis-runways.json';
import rawUas from '../fixtures/raw/arcgis-uas-nsr.json';

interface RawCollection {
  features: { geometry: FeatureGeometry | null; properties: ArcgisRow['attributes'] }[];
}
function rows(raw: unknown): ArcgisRow[] {
  const j = (typeof raw === 'string' ? JSON.parse(raw) : raw) as RawCollection;
  return j.features.map((f) => ({ geometry: f.geometry, attributes: f.properties }));
}

describe('fixtures: raw upstream to the hand-checked pieces', () => {
  const cases: [string, string, PieceBody][] = [
    ['class/b', rawClassB, classB as PieceBody],
    ['class/e5-700', rawE5700, e5700 as PieceBody],
    ['class/e5-other', rawE5Other, e5Other as PieceBody],
    ['sua/moa', rawMoa, suaMoa as PieceBody],
    ['boundary/adiz', rawAdiz, adiz as PieceBody],
    ['airways/low', rawAts, airwaysLow as PieceBody],
    ['airports', rawAirports, airports as PieceBody],
  ];
  for (const [pieceId, raw, expected] of cases) {
    it(`${pieceId} matches the fixture exactly`, () => {
      expect(normalizeArcgisRows(pieceId, rows(raw))).toEqual(expected.features);
    });
  }
});

describe('arcgisLimits (PLAN section 5)', () => {
  it('maps SFC, MSL and string values', () => {
    expect(arcgisLimits({ LOWER_VAL: 0, LOWER_UOM: 'FT', LOWER_CODE: 'SFC', UPPER_VAL: '13000', UPPER_UOM: 'FT', UPPER_CODE: 'MSL' })).toEqual({
      lower: { ft: 0, ref: 'SFC', raw: '0 FT SFC' },
      upper: { ft: 13000, ref: 'MSL', raw: '13000 FT MSL' },
    });
  });
  it('treats SFC with a value as AGL, HEI as AGL, ALT as MSL', () => {
    const l = arcgisLimits({ LOWER_VAL: 1200, LOWER_UOM: 'FT', LOWER_CODE: 'SFC', UPPER_VAL: 6000, UPPER_UOM: 'FT', UPPER_CODE: 'ALT' });
    expect(l.lower).toMatchObject({ ft: 1200, ref: 'AGL' });
    expect(l.upper).toMatchObject({ ft: 6000, ref: 'MSL' });
    expect(arcgisLimits({ LOWER_VAL: 500, LOWER_UOM: 'FT', LOWER_CODE: 'HEI', UPPER_VAL: 1 }).lower).toMatchObject({ ft: 500, ref: 'AGL' });
  });
  it('FL is hundreds of feet on the standard datum, and padded codes are trimmed', () => {
    expect(arcgisLimits({ LOWER_VAL: 0, LOWER_CODE: 'SFC', UPPER_VAL: '180', UPPER_UOM: 'FL ', UPPER_CODE: 'STD ' }).upper).toEqual({
      ft: 18000,
      ref: 'STD',
      raw: '180 FL STD',
    });
  });
  it('-9998 and 999999 are unspecified: upper UNL, lower SFC', () => {
    expect(arcgisLimits({ LOWER_VAL: 700, LOWER_UOM: 'FT', LOWER_CODE: 'SFC', UPPER_VAL: -9998 }).upper).toEqual({ ft: null, ref: 'UNL', raw: '-9998' });
    expect(arcgisLimits({ LOWER_VAL: 999999, UPPER_VAL: 5000, UPPER_UOM: 'FT', UPPER_CODE: 'MSL' }).lower).toMatchObject({ ft: null, ref: 'SFC' });
  });
  it('returns nothing when neither side is specified (ARTCC, FIR, ADIZ)', () => {
    expect(arcgisLimits({ LOWER_VAL: -9998, UPPER_VAL: -9998 })).toEqual({});
    expect(arcgisLimits({})).toEqual({});
  });
});

describe('limitFromText', () => {
  it('parses the UAS restriction floor and ceiling text', () => {
    expect(limitFromText('Surface', 'lower')).toEqual({ ft: 0, ref: 'SFC', raw: 'Surface' });
    expect(limitFromText("400' AGL", 'upper')).toEqual({ ft: 400, ref: 'AGL', raw: "400' AGL" });
    expect(limitFromText('1,200 ft MSL', 'upper')).toMatchObject({ ft: 1200, ref: 'MSL' });
    expect(limitFromText('see remarks', 'upper')).toEqual({ ft: null, ref: 'UNL', raw: 'see remarks' });
  });
});

describe('keepForCountry', () => {
  it('keeps blank and United States spellings and territories, drops the rest', () => {
    const k = (c: string | null | undefined, piece = 'airports') => keepForCountry({ COUNTRY: c }, piece);
    for (const c of ['', null, undefined, 'UNITED STATES', 'United States', 'US', 'GU', 'GUAM', '--PUERTO RICO', 'AMERICAN SAMOA']) expect(k(c), String(c)).toBe(true);
    for (const c of ['Canada', 'Mexico', 'CANADA', 'BERMUDA', 'VIRGIN ISLANDS, BRIT', 'Russia']) expect(k(c), c).toBe(false);
  });
  it('keeps every country on ADIZ, FIR and CTA only', () => {
    expect(keepForCountry({ COUNTRY: 'Canada' }, 'boundary/adiz')).toBe(true);
    expect(keepForCountry({ COUNTRY: 'Cuba' }, 'boundary/fir')).toBe(true);
    expect(keepForCountry({ COUNTRY: 'Mexico' }, 'boundary/cta')).toBe(true);
    expect(keepForCountry({ COUNTRY: 'Mexico' }, 'boundary/nsa')).toBe(false);
    expect(keepForCountry({ COUNTRY: 'Canada' }, 'sua/moa')).toBe(false);
  });
  it('drops foreign rows through normalizeArcgisRow, and reads the Country spelling on obstacles', () => {
    const geometry: FeatureGeometry = { type: 'Point', coordinates: [-100, 40] };
    expect(normalizeArcgisRow('navaids', { geometry, attributes: { OBJECTID: 1, IDENT: 'X', COUNTRY: 'Canada' } })).toBeNull();
    expect(normalizeArcgisRow('obstacles/1000', { geometry, attributes: { OBJECTID: 1, Country: 'CA' } })).toBeNull();
  });
});

describe('normalizeGeometry', () => {
  it('unwraps longitudes (D9) and rounds to 5 decimals', () => {
    expect(normalizeGeometry({ type: 'Point', coordinates: [144.733333333, 13.4444444444] })).toEqual({ type: 'Point', coordinates: [-215.26667, 13.44444] });
    expect(normalizeGeometry({ type: 'Point', coordinates: [-157.9, 21.3] })).toEqual({ type: 'Point', coordinates: [-157.9, 21.3] });
  });
  it('keeps an antimeridian-crossing ring contiguous', () => {
    const g = normalizeGeometry({ type: 'Polygon', coordinates: [[[170, 60], [-170, 60], [-170, 55], [170, 55], [170, 60]]] });
    expect(g).toEqual({ type: 'Polygon', coordinates: [[[-190, 60], [-170, 60], [-170, 55], [-190, 55], [-190, 60]]] });
  });
  it('closes open rings, drops repeated points, and drops degenerate geometry', () => {
    expect(normalizeGeometry({ type: 'Polygon', coordinates: [[[0, 0], [0, 0], [1, 0], [1, 1]]] })).toEqual({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] });
    expect(normalizeGeometry({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [0, 0]]] })).toBeNull();
    expect(normalizeGeometry({ type: 'LineString', coordinates: [[1, 1], [1, 1]] })).toBeNull();
    expect(normalizeGeometry(null)).toBeNull();
  });
  it('drops a degenerate hole but keeps the exterior', () => {
    const g = normalizeGeometry({ type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 4], [0, 0]], [[1, 1], [1, 1], [1, 1]]] });
    expect(g).toEqual({ type: 'Polygon', coordinates: [[[0, 0], [4, 0], [4, 4], [0, 0]]] });
  });
});

describe('piece mapping', () => {
  it('Class E5 keeps the unspecified ceiling and has no ident', () => {
    const f = normalizeArcgisRows('class/e5-700', rows(rawE5700))[0];
    expect(f.properties.ident).toBeUndefined();
    expect(f.properties.upper).toEqual({ ft: null, ref: 'UNL', raw: '-9998' });
    expect(f.properties.layer).toBe('class-e5-700');
  });
  it('ADIZ has no limits at all', () => {
    const f = normalizeArcgisRows('boundary/adiz', rows(rawAdiz))[0];
    expect('lower' in f.properties).toBe(false);
    expect('upper' in f.properties).toBe(false);
  });
  it('airways group by IDENT into one MultiLineString with a segment count', () => {
    const segs = normalizeArcgisRows('airways/low', rows(rawAts).slice(0, 3));
    expect(segs).toHaveLength(1);
    expect(segs[0].id).toBe('airways/low#V1');
    expect(segs[0].properties.attrs?.segments).toBe(3);
    expect(groupAirways('airways/low', [])).toEqual([]);
  });
  it('fixes with null geometry get a point from the DMS strings (and unwrap)', () => {
    const out = normalizeArcgisRows('fixes', rows(rawFixes));
    expect(out).toHaveLength(2);
    expect(out[0].geometry).toEqual({ type: 'Point', coordinates: [-86.25891, 31.89479] });
    expect(out[0].properties).toMatchObject({ id: 'fixes#1', layer: 'fixes', ident: 'FULTY', type: 'RPT' });
    expect(out[0].properties.attrs).toMatchObject({ mraFt: 4000, structure: 'ENROUTE LOW' });
    const guam = normalizeArcgisRow('fixes', { geometry: null, attributes: { OBJECTID: 9, IDENT: 'GUAMX', LATITUDE: '13-30-00.000N', LONGITUDE: '144-45-00.000E', COUNTRY: 'UNITED STATES' } });
    expect(guam?.geometry).toEqual({ type: 'Point', coordinates: [-215.25, 13.5] });
  });
  it('a row with no geometry and no DMS is dropped', () => {
    expect(normalizeArcgisRow('fixes', { geometry: null, attributes: { OBJECTID: 3, IDENT: 'NOPE' } })).toBeNull();
  });
  it('MTR segments keep lines, per-segment limits and widths', () => {
    const f = normalizeArcgisRows('mtr/arcgis', rows(rawMtr))[0];
    expect(f.geometry?.type).toBe('LineString');
    expect(f.properties.lower).toEqual({ ft: 500, ref: 'AGL', raw: '500 FT HEI' });
    expect(f.properties.upper).toEqual({ ft: 6000, ref: 'MSL', raw: '6000 FT ALT' });
    expect(f.properties.attrs).toMatchObject({ routeType: 'N', mtrType: 0, widthLeftNm: 5, widthRightNm: 5 });
    expect(f.properties.layer).toBe('mtr');
  });
  it('holds keep the hold fix and its courses', () => {
    const f = normalizeArcgisRows('holds', rows(rawHolds))[0];
    expect(f.geometry?.type).toBe('Point');
    expect(f.properties).toMatchObject({ name: 'ACOVE INT*NY*K6', ident: 'ACOVE', layer: 'holds' });
    expect(f.properties.attrs).toMatchObject({ crsIn: 211, crsOut: 31, turn: 'R' });
  });
  it('navaids and runways', () => {
    const n = normalizeArcgisRows('navaids', rows(rawNavaids))[0];
    expect(n.properties).toMatchObject({ ident: 'ADK', name: 'MOUNT MOFFETT', type: 'HW/DME', layer: 'navaids' });
    const r = normalizeArcgisRows('runways', rows(rawRunways))[0];
    expect(r.geometry?.type).toBe('Polygon');
    expect(r.properties).toMatchObject({ name: '05/23', layer: 'runways' });
    expect(r.properties.attrs).toMatchObject({ lengthFt: 7790, widthFt: 200, surface: 'ASPH' });
  });
  it('obstacles trim the padded type and keep both heights', () => {
    const f = normalizeArcgisRows('obstacles/200/30/-90', rows(rawObstacles))[0];
    expect(f.id).toBe('obstacles/200/30/-90#1');
    expect(f.properties).toMatchObject({ ident: '01-001307', type: 'RIG', layer: 'obstacles' });
    expect(f.properties.attrs).toEqual({ aglFt: 236, amslFt: 236, lighting: 'R', state: 'AL' });
  });
  it('uas-nsr parses the text limits; part-time rows carry times and a prefixed id', () => {
    const f = normalizeArcgisRows('uas-nsr/30/-80', rows(rawUas))[0];
    expect(f.properties.lower).toEqual({ ft: 0, ref: 'SFC', raw: 'Surface' });
    expect(f.properties.upper).toEqual({ ft: 400, ref: 'AGL', raw: "400' AGL" });
    expect(f.properties.layer).toBe('uas-nsr');
    expect(f.properties.attrs).toMatchObject({ base: 'Marine Corps Air Station New River', state: 'NC' });
    const part = normalizeArcgisRow('uas-nsr/30/-80', {
      geometry: { type: 'Point', coordinates: [-78, 34] },
      attributes: { OBJECTID: 'pt4', FAA_ID: 'X', Floor: 'Surface', Ceiling: "400' AGL", ACTIVETIME: 1796101200000, ENDTIME: 1796273999000 },
    });
    expect(part?.id).toBe('uas-nsr/30/-80#pt4');
    expect(part?.properties.times).toEqual({ start: '2026-12-01T05:00:00.000Z', end: '2026-12-03T04:59:59.000Z' });
  });
  it('buildPieceBody omits partial unless given', () => {
    const f: Feature[] = [];
    expect(buildPieceBody('holds', '1', 't', f)).toEqual({ piece: 'holds', version: '1', fetchedAt: 't', features: [] });
    expect(buildPieceBody('holds', '1', 't', f, 'why').partial).toBe('why');
  });
  it('rejects an id that is not an ArcGIS piece', () => {
    expect(() => normalizeArcgisRow('nasr/apt', { geometry: null, attributes: { OBJECTID: 1 } })).toThrow();
  });
});

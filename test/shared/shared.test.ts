import { describe, expect, it } from 'vitest';
import { CLASS_E_DRAW_CAP_FT, type Props } from '../../shared/contract';
import { circleRing, geometryBBox, isLargePolygon, parseCoord, unwrapGeometry, unwrapLon } from '../../shared/geo';
import { airportGroundIndex, drawRange, groundFtFor, UNLIMITED_DRAW_FT } from '../../shared/join';
import { fileKeyToNotamId, notamIdToFileKey, parseTileId, suaJoinKey } from '../../shared/keys';
import { fillTemplate, layerIdForPiece, templateToRegExp } from '../../shared/layers';
import { makeLimit } from '../../shared/limit';
import {
  altitudeToZ,
  createFrame,
  fromWorld,
  lonLatToMercator,
  lonLatToTile,
  mercatorToLonLat,
  tileBoundsMercator,
  toWorld,
  WORLD_HALF_M,
  wrapTileX,
} from '../../shared/mercator';
import { anyWindowActiveAt, windowActiveAt } from '../../shared/time';
import { inZoomWindow, pieceActiveAtZoom } from '../../shared/zoom';

describe('limits (PLAN section 5)', () => {
  it('maps the sentinels', () => {
    expect(makeLimit({ value: -9998, uom: null, code: null }, 'upper')).toEqual({ ft: null, ref: 'UNL', raw: '-9998' });
    expect(makeLimit({ value: 999999 }, 'upper').ft).toBeNull();
    expect(makeLimit({ value: -9998 }, 'lower')).toMatchObject({ ft: null, ref: 'SFC' });
  });
  it('treats FL as hundreds of feet, STD', () => {
    expect(makeLimit({ value: 180, uom: 'FL', code: 'STD' }, 'upper')).toEqual({ ft: 18000, ref: 'STD', raw: '180 FL STD' });
  });
  it('reads SFC with a value as AGL and zero as the surface', () => {
    expect(makeLimit({ value: 1200, uom: 'FT', code: 'SFC' }, 'lower')).toEqual({ ft: 1200, ref: 'AGL', raw: '1200 FT SFC' });
    expect(makeLimit({ value: 0, uom: 'FT', code: 'SFC' }, 'lower')).toEqual({ ft: 0, ref: 'SFC', raw: '0 FT SFC' });
  });
  it('coerces strings and trims padded codes; HEI is AGL, ALT is MSL', () => {
    expect(makeLimit({ value: ' 4999 ', uom: 'FT', code: 'HEI ' }, 'upper')).toMatchObject({ ft: 4999, ref: 'AGL' });
    expect(makeLimit({ value: '12000', uom: 'FT', code: 'ALT' }, 'upper')).toMatchObject({ ft: 12000, ref: 'MSL' });
  });
});

describe('mercator', () => {
  it('round-trips, including 172E and Guam in the unwrapped range', () => {
    for (const [lon, lat] of [[-98, 39], [-190, 52], [-216.4, 13.5], [-157.9, 21.3], [-179.99, 65]]) {
      const [x, y] = lonLatToMercator(lon, lat);
      const [lo, la] = mercatorToLonLat(x, y);
      expect(lo).toBeCloseTo(lon, 9);
      expect(la).toBeCloseTo(lat, 9);
    }
    expect(lonLatToMercator(172, 52)[0]).toBeCloseTo(lonLatToMercator(-188, 52)[0], 6);
  });
  it('world frame round-trips and the origin is at zero', () => {
    const f = createFrame();
    const [x, y] = toWorld(f, -98, 39);
    expect(Math.hypot(x, y)).toBeLessThan(1e-6);
    const [lo, la] = fromWorld(f, ...toWorld(f, -216, 13.4));
    expect([lo, la]).toEqual([expect.closeTo(-216, 9), expect.closeTo(13.4, 9)]);
  });
  it('tile corners project to known Mercator coordinates', () => {
    expect(tileBoundsMercator(0, 0, 0)).toEqual({ minX: -WORLD_HALF_M, maxX: WORLD_HALF_M, minY: -WORLD_HALF_M, maxY: WORLD_HALF_M });
    const t = tileBoundsMercator(1, 0, 0);
    expect(t).toEqual({ minX: -WORLD_HALF_M, maxX: 0, minY: 0, maxY: WORLD_HALF_M });
    // x west of the antimeridian wraps for the URL
    expect(tileBoundsMercator(2, -1, 1).minX).toBe(-WORLD_HALF_M * 1.5);
    expect(wrapTileX(2, -1)).toBe(3);
    expect(wrapTileX(3, 8)).toBe(0);
    const p = lonLatToTile(-98, 39, 4);
    expect(Math.floor(p.x)).toBe(3);
    expect(Math.floor(p.y)).toBe(6);
  });
  it('scales altitude by exaggeration and 1/cos(lat)', () => {
    expect(altitudeToZ(1000, 0, 1)).toBeCloseTo(304.8, 6);
    expect(altitudeToZ(1000, 60, 1)).toBeCloseTo(609.6, 6);
    expect(altitudeToZ(1000, -60, 15)).toBeCloseTo(609.6 * 15, 6);
  });
});

describe('geo', () => {
  it('unwraps (D9)', () => {
    expect(unwrapLon(172)).toBe(-188);
    expect(unwrapLon(-98)).toBe(-98);
    const g = unwrapGeometry({ type: 'LineString', coordinates: [[179, 51], [-179, 51]] });
    expect(g.coordinates).toEqual([[-181, 51], [-179, 51]]);
  });
  it('parses coordinate spellings', () => {
    expect(parseCoord('51-53-00.8980N')).toBeCloseTo(51.883583, 5);
    expect(parseCoord('097.62972222W')).toBeCloseTo(-97.62972222, 8);
    expect(parseCoord('nonsense')).toBeNull();
  });
  it('keeps circles near Guam in the unwrapped range', () => {
    const ring = circleRing(-216.4, 13.5, 10);
    expect(ring.every(([lon]) => lon < -200 && lon > -230)).toBe(true);
    expect(ring[0]).toEqual(ring[ring.length - 1]);
  });
  it('detects state-sized polygons by bbox', () => {
    const big = { type: 'Polygon' as const, coordinates: [[[-106, 26], [-93, 26], [-93, 36], [-106, 36], [-106, 26]]] };
    const small = { type: 'Polygon' as const, coordinates: [[[-97, 28], [-96, 28], [-96, 29], [-97, 29], [-97, 28]]] };
    expect(isLargePolygon(big)).toBe(true);
    expect(isLargePolygon(small)).toBe(false);
    expect(geometryBBox(null)).toBeNull();
  });
});

describe('keys', () => {
  it('normalizes SUA names on both sides', () => {
    expect(suaJoinKey('R-5303A')).toBe('R5303A');
    expect(suaJoinKey('5303A', 'R')).toBe('R5303A');
    expect(suaJoinKey('W-72A')).toBe(suaJoinKey('72A', 'W'));
    expect(suaJoinKey('Kingsville 1  MOA')).toBe('KINGSVILLE 1 MOA');
  });
  it('maps NOTAM ids to file keys', () => {
    expect(notamIdToFileKey('6/9880')).toBe('6_9880');
    expect(fileKeyToNotamId('6_9880')).toBe('6/9880');
  });
  it('parses only aligned tile ids', () => {
    expect(parseTileId('obstacles/200/39/-105', 'obstacles/200', 1)).toEqual({ lat: 39, lon: -105 });
    expect(parseTileId('uas-nsr/35/-100', 'uas-nsr', 5)).toEqual({ lat: 35, lon: -100 });
    expect(parseTileId('uas-nsr/36/-100', 'uas-nsr', 5)).toBeNull();
    expect(parseTileId('uas-nsr/35/-100/x', 'uas-nsr', 5)).toBeNull();
    expect(parseTileId('uas-nsr/35/abc', 'uas-nsr', 5)).toBeNull();
  });
  it('rejects aligned tile ids that are nowhere near US territory', () => {
    expect(parseTileId('obstacles/200/0/0', 'obstacles/200', 1)).toBeNull();
    expect(parseTileId('obstacles/200/39/105', 'obstacles/200', 1)).toBeNull(); // China, and the lon 105 = -255 alias
    expect(parseTileId('obstacles/200/39/255', 'obstacles/200', 1)).toBeNull();
    expect(parseTileId('uas-nsr/-90/-360', 'uas-nsr', 5)).toBeNull();
    // CONUS, Alaska incl. the Aleutians across the date line, Hawaii, Puerto Rico, Guam all stay valid.
    for (const [id, deg] of [['uas-nsr/35/-100', 5], ['uas-nsr/60/-150', 5], ['uas-nsr/50/-190', 5], ['uas-nsr/15/-160', 5], ['uas-nsr/15/-70', 5], ['uas-nsr/10/-220', 5], ['obstacles/200/13/-216', 1]] as const) {
      expect(parseTileId(id, id.startsWith('uas') ? 'uas-nsr' : 'obstacles/200', deg), id).not.toBeNull();
    }
  });
});

describe('layers helpers', () => {
  it('fills and matches templates', () => {
    const id = fillTemplate('obstacles/200/{lat}/{lon}', { lat: 39, lon: -105 });
    expect(id).toBe('obstacles/200/39/-105');
    expect(templateToRegExp('obstacles/200/{lat}/{lon}').test(id)).toBe(true);
    expect(templateToRegExp('tfr/detail/{key}').test('tfr/detail/6/9880')).toBe(true);
  });
  it('assigns a piece to the layer it is geometry of', () => {
    expect(layerIdForPiece('class/b')).toBe('class-b');
    expect(layerIdForPiece('airports')).toBe('airports');
    expect(layerIdForPiece('sua/schedule')).toBe('sua-scheduled');
    expect(layerIdForPiece('nasr/apt')).toBe('airports');
    expect(layerIdForPiece('tfr/detail/6/9880')).toBe('tfr');
    expect(layerIdForPiece('nope/x')).toBeUndefined();
  });
});

describe('zoom windows are half-open', () => {
  it('the obstacle tiers meet with exactly one active', () => {
    const tiers = [{ maxZoom: 7 }, { minZoom: 7, maxZoom: 10 }, { minZoom: 10 }];
    for (const z of [0, 6.99, 7, 9.99, 10, 14]) expect(tiers.filter((t) => inZoomWindow(z, t))).toHaveLength(1);
    expect(pieceActiveAtZoom(5, { minZoom: 6 }, {})).toBe(false);
  });
});

describe('time', () => {
  it('half-open windows; no windows means always', () => {
    const w = { start: '2026-11-28T10:00:00Z', end: '2026-11-28T12:00:00Z' };
    expect(windowActiveAt(w, new Date('2026-11-28T10:00:00Z'))).toBe(true);
    expect(windowActiveAt(w, new Date('2026-11-28T12:00:00Z'))).toBe(false);
    expect(anyWindowActiveAt(undefined, new Date())).toBe(true);
    expect(anyWindowActiveAt([w], new Date('2026-11-28T13:00:00Z'))).toBe(false);
  });
});

describe('join and draw range (D12)', () => {
  const base = { id: 'x', layer: 'class-b' } as const;
  it('uses airport elevation as ground for AGL limits and 0 otherwise', () => {
    const idx = airportGroundIndex([
      { type: 'Feature', geometry: null, properties: { ...base, ident: 'DEN', attrs: { elevFt: 5433.8 } } },
    ]);
    const p: Props = { ...base, ident: 'DEN', lower: { ft: 700, ref: 'AGL', raw: '700 FT SFC' }, upper: { ft: 12000, ref: 'MSL', raw: '' } };
    p.groundFt = groundFtFor(p, idx);
    expect(drawRange(p)).toEqual({ floorFt: 6133.8, ceilFt: 12000 });
    expect(groundFtFor({ ...base, ident: 'ZZZ' }, idx)).toBeUndefined();
    expect(drawRange({ ...base, lower: { ft: 700, ref: 'AGL', raw: '' } }).floorFt).toBe(700);
  });
  it('caps unlimited uppers', () => {
    expect(drawRange({ ...base, type: 'CLASS_E5', upper: { ft: null, ref: 'UNL', raw: '' } }).ceilFt).toBe(CLASS_E_DRAW_CAP_FT);
    expect(drawRange({ ...base, type: 'MOA', upper: { ft: null, ref: 'UNL', raw: '' } }).ceilFt).toBe(UNLIMITED_DRAW_FT);
  });
});

import { describe, expect, it } from 'vitest';
import { aircraftModel } from '../../web/layers/points';
import { createTrailStore, TRAIL_FORGET_MS, TRAIL_MAX_POINTS } from '../../web/layers/trail';
import type { JoinedFeature } from '../../web/types';

const ac = (hex: string, lon: number, lat: number, altFt = 5000): JoinedFeature =>
  ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { id: `t#${hex}`, layer: 'traffic', attrs: { hex, altFt } } }) as unknown as JoinedFeature;

describe('aircraft icons', () => {
  it('uses the emitter category, then the type designator', () => {
    expect(aircraftModel('A1', 'C172').shape).toBe('prop');
    expect(aircraftModel('', 'C172').shape).toBe('prop');
    expect(aircraftModel('', 'SR22').shape).toBe('prop');
    expect(aircraftModel('A7', '').shape).toBe('heli');
    expect(aircraftModel('', 'R44').shape).toBe('heli');
    expect(aircraftModel('A3', 'B738').shape).toBe('plane');
    expect(aircraftModel('A5', 'B772').sizePx).toBeGreaterThan(aircraftModel('A3', 'B738').sizePx);
    expect(aircraftModel('', 'B77W').sizePx).toBe(aircraftModel('A5', '').sizePx);
    expect(aircraftModel('A3', 'B738').sizePx).toBeGreaterThan(aircraftModel('A2', 'C56X').sizePx);
    expect(aircraftModel('', '').shape).toBe('dart');
  });
});

describe('trail store', () => {
  it('records movement, skips repeats, caps length and forgets lost aircraft', () => {
    const s = createTrailStore();
    s.record([ac('a1', -122, 37)], 0);
    s.record([ac('a1', -122, 37)], 10_000); // not moved
    s.record([ac('a1', -122.1, 37.1, 5500), ac('b2', -100, 40)], 20_000);
    expect(s.get('a1').map((p) => [p.lon, p.lat, p.altFt])).toEqual([[-122, 37, 5000], [-122.1, 37.1, 5500]]);
    expect(s.get('nope')).toEqual([]);
    for (let i = 0; i < TRAIL_MAX_POINTS + 50; i++) s.record([ac('a1', -122 + i * 0.001, 37)], 30_000 + i);
    expect(s.get('a1').length).toBe(TRAIL_MAX_POINTS);
    s.record([ac('a1', -121, 37)], 30_000 + TRAIL_FORGET_MS + 1);
    expect(s.get('b2')).toEqual([]);
    expect(s.size()).toBe(1);
  });
});

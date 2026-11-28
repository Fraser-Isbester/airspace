import { describe, expect, it } from 'vitest';
import { defaultContext } from '../../worker/pieces/source';
import { sourceHosts } from '../../worker/pieces/registry';
import { normalizeTraffic, tileRadiusNm, TRAFFIC_HOST, trafficSource } from '../../worker/sources/traffic';
import type { Env } from '../../worker/env';

const NOW = new Date('2026-11-28T21:00:00.000Z');
const RAW = {
  ac: [
    { hex: 'aac8a4', flight: 'UAL34   ', r: 'N794UA', t: 'B772', lat: 37.4, lon: -124.9, alt_baro: 31000, alt_geom: 31600, gs: 531.2, track: 94.4, baro_rate: -768, seen_pos: 0.4 },
    { hex: 'a00001', lat: 37.6, lon: -122.4, alt_baro: 'ground', gs: 4, seen_pos: 1 },
    { hex: 'a00002', flight: 'OUTSIDE', lat: 41, lon: -122, alt_baro: 5000 }, // north of the tile
    { hex: 'a00003', flight: 'OLD', lat: 36, lon: -122, alt_baro: 5000, seen_pos: 300 },
    { hex: 'a00004', flight: 'NOPOS' },
  ],
};

describe('traffic source', () => {
  it('matches only 5 degree tiles', () => {
    expect(trafficSource.match('traffic/35/-125')).toEqual({ lat: 35, lon: -125 });
    expect(trafficSource.match('traffic/36/-125')).toBeNull();
    expect(trafficSource.match('traffic/35/-125/x')).toBeNull();
    expect(trafficSource.match('wx/cwa')).toBeNull();
  });

  it('keeps aircraft inside the tile with a recent position', () => {
    const b = normalizeTraffic('traffic/35/-125', { lat: 35, lon: -125 }, RAW, NOW);
    expect(b.features.map((f) => f.properties.ident)).toEqual(['UAL34', 'a00001']);
    const p = b.features[0].properties;
    expect(p.id).toBe('traffic/35/-125#aac8a4');
    expect(p.layer).toBe('traffic');
    expect(p.type).toBe('B772');
    expect(p.attrs).toMatchObject({ altFt: 31600, trackDeg: 94, groundSpeedKt: 531, verticalFpm: -768, onGround: 0 });
    expect(b.features[1].properties.attrs).toMatchObject({ altFt: 0, onGround: 1 });
    expect(b.fetchedAt).toBe(NOW.toISOString());
  });

  it('throws on a body without an aircraft list', () => {
    expect(() => normalizeTraffic('traffic/35/-125', { lat: 35, lon: -125 }, { msg: 'rate limited' }, NOW)).toThrow();
  });

  it('asks for one circle around the tile centre, within the API radius cap', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: RequestInfo | URL) => (urls.push(String(u)), Response.json(RAW))) as typeof fetch;
    const body = await trafficSource.load({ lat: 35, lon: -125 }, { ...defaultContext({} as Env), fetch: fetchImpl, now: () => NOW });
    expect(urls).toEqual([`https://${TRAFFIC_HOST}/v2/point/37.5/-122.5/${tileRadiusNm(35)}`]);
    expect(body.features.length).toBe(2);
    for (const lat of [15, 25, 45, 65]) expect(tileRadiusNm(lat)).toBeLessThanOrEqual(250);
    expect(tileRadiusNm(25)).toBeGreaterThanOrEqual(Math.hypot(150, 150 * Math.cos((25 * Math.PI) / 180)));
  });

  it('is never refreshed by the cron', () => {
    expect(sourceHosts()).not.toContain(TRAFFIC_HOST);
  });
});

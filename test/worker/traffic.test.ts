import { describe, expect, it } from 'vitest';
import { parseTrafficPiece, trafficCircleFor, trafficPieceKey, viewRadiusNm } from '../../shared/traffic';
import { defaultContext } from '../../worker/pieces/source';
import { sourceHosts } from '../../worker/pieces/registry';
import { normalizeTraffic, TRAFFIC_HOST, trafficSource } from '../../worker/sources/traffic';
import type { Env } from '../../worker/env';

const NOW = new Date('2026-11-28T21:00:00.000Z');
const RAW = {
  ac: [
    { hex: 'aac8a4', flight: 'UAL34   ', r: 'N794UA', t: 'B772', lat: 37.4, lon: -124.9, alt_baro: 31000, alt_geom: 31600, gs: 531.2, track: 94.4, baro_rate: -768, seen_pos: 0.4 },
    { hex: 'a00001', lat: 37.6, lon: -122.4, alt_baro: 'ground', gs: 4, seen_pos: 1 },
    { hex: 'a00003', flight: 'OLD', lat: 36, lon: -122, alt_baro: 5000, seen_pos: 300 },
    { hex: 'a00004', flight: 'NOPOS' },
  ],
};

describe('traffic circle for a view', () => {
  it('is one circle that covers the view, snapped so nearby views share it', () => {
    const a = trafficCircleFor(37.61, -122.21, 9, 1400, 900);
    const b = trafficCircleFor(37.63, -122.19, 9, 1400, 900);
    expect(a).toEqual(b);
    expect(a.radiusNm).toBeGreaterThanOrEqual(viewRadiusNm(37.61, 9, 1400, 900));
    // The snapped centre is never further from the real one than the spare radius.
    const offNm = Math.hypot((a.lat8 / 8 - 37.61) * 60, (a.lon8 / 8 + 122.21) * 60 * Math.cos((37.61 * Math.PI) / 180));
    expect(offNm).toBeLessThan(a.radiusNm - viewRadiusNm(37.61, 9, 1400, 900));
    expect(trafficCircleFor(37.6, -122.2, 11, 1400, 900).radiusNm).toBeLessThan(a.radiusNm);
    expect(trafficCircleFor(37.6, -122.2, 5, 1400, 900).radiusNm).toBe(250);
  });

  it('round-trips through the piece id and rejects ids it could not have made', () => {
    const c = trafficCircleFor(37.6, -122.2, 9, 1400, 900);
    expect(parseTrafficPiece(`traffic/${trafficPieceKey(c)}`)).toEqual(c);
    expect(parseTrafficPiece('traffic/296/-976/250')).toEqual({ lat8: 296, lon8: -976, radiusNm: 250 });
    expect(parseTrafficPiece('traffic/297/-976/250')).toBeNull(); // off the 1 degree grid
    expect(parseTrafficPiece('traffic/296/-976/999')).toBeNull();
    expect(parseTrafficPiece('traffic/35/-125')).toBeNull();
    expect(parseTrafficPiece('wx/cwa')).toBeNull();
  });
});

describe('traffic source', () => {
  it('keeps aircraft with a recent position', () => {
    const b = normalizeTraffic('traffic/296/-976/250', RAW, NOW);
    expect(b.features.map((f) => f.properties.ident)).toEqual(['UAL34', 'a00001']);
    const p = b.features[0].properties;
    expect(p.id).toBe('traffic/296/-976/250#aac8a4');
    expect(p.layer).toBe('traffic');
    expect(p.type).toBe('B772');
    expect(p.attrs).toMatchObject({ altFt: 31600, trackDeg: 94, groundSpeedKt: 531, verticalFpm: -768, onGround: 0 });
    expect(b.features[1].properties.attrs).toMatchObject({ altFt: 0, onGround: 1 });
    expect(b.fetchedAt).toBe(NOW.toISOString());
  });

  it('reads the list under either name', () => {
    expect(normalizeTraffic('traffic/296/-976/250', { aircraft: RAW.ac }, NOW).features.length).toBe(2);
  });

  it('throws on a body without an aircraft list', () => {
    expect(() => normalizeTraffic('traffic/296/-976/250', { msg: 'rate limited' }, NOW)).toThrow();
  });

  it('makes exactly one upstream request per piece', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: RequestInfo | URL) => (urls.push(String(u)), Response.json(RAW))) as typeof fetch;
    const params = trafficSource.match('traffic/300/-980/120')!;
    const body = await trafficSource.load(params, { ...defaultContext({} as Env), fetch: fetchImpl, now: () => NOW });
    expect(urls).toEqual([`https://${TRAFFIC_HOST}/api/v2/lat/37.5/lon/-122.5/dist/120`]);
    expect(body.piece).toBe('traffic/300/-980/120');
  });

  it('is never refreshed by the cron', () => {
    expect(sourceHosts()).not.toContain(TRAFFIC_HOST);
  });
});

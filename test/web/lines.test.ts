import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import airways from '../fixtures/pieces/airways/low.json';
import adiz from '../fixtures/pieces/boundary/adiz.json';
import { buildManifest } from '../../shared/layers';
import { toWorld } from '../../shared/mercator';
import { buildSegments, createLineRenderer, geometryPaths } from '../../web/layers/lines';
import type { JoinedFeature, LayerData } from '../../web/types';
import { makeCtx } from './w8-helpers';

const defs = buildManifest({}).groups.flatMap((g) => g.layers);
const def = (id: string) => defs.find((d) => d.id === id)!;

function toJoined(body: { piece: string; version: string; fetchedAt: string; features: unknown[] }): JoinedFeature[] {
  return body.features.map((f) => {
    const feat = f as JoinedFeature;
    return { ...feat, properties: { ...feat.properties, source: { pieceId: body.piece, version: body.version, fetchedAt: body.fetchedAt } } };
  });
}

describe('line renderer', () => {
  it('builds one merged draw call per layer from fixtures', () => {
    const r = createLineRenderer(def('airways-low')) as ReturnType<typeof createLineRenderer> & { stats(): any };
    r.attach(makeCtx(6, { lon: -98, lat: 39 }));
    const features = toJoined(airways as any);
    r.setData({ layerId: 'airways-low', revision: 1, features });
    const st = (r as any).stats();
    expect(st.drawCalls).toBe(1);
    expect(st.features).toBe(features.length);
    expect(st.segments).toBe(buildSegments(features).count);
    expect(st.segments).toBeGreaterThan(0);
    expect(st.dashed).toBe(false);
    r.dispose();
  });

  it('draws ADIZ dashed and keeps Guam longitudes contiguous (unwrapped)', () => {
    const r = createLineRenderer(def('boundary-adiz'));
    r.attach(makeCtx(3, { lon: -150, lat: 40 }));
    const features = toJoined(adiz as any);
    r.setData({ layerId: 'boundary-adiz', revision: 1, features });
    expect((r as any).stats().dashed).toBe(true);
    const guam = features.find((f) => f.properties.name?.startsWith('GUAM'))!;
    const lons = geometryPaths(guam.geometry).flat().map((c) => c[0]);
    expect(Math.min(...lons)).toBeLessThan(-180);
    const built = buildSegments([guam]);
    for (let s = 0; s < built.count; s++) {
      expect(Math.abs(built.segLonLat[s * 6] - built.segLonLat[s * 6 + 3])).toBeLessThan(10);
    }
    r.dispose();
  });

  it('is gated by zoom and visibility', () => {
    const d = def('airways-low');
    const r = createLineRenderer(d);
    r.attach(makeCtx(6, { lon: -98, lat: 39 }));
    r.onViewChange!({ lon: 0, lat: 0, zoom: (d.minZoom ?? 0) - 1, bearingDeg: 0, pitchDeg: 0 }, {} as any);
    expect(r.object.visible).toBe(false);
    r.onViewChange!({ lon: 0, lat: 0, zoom: (d.minZoom ?? 0) + 1, bearingDeg: 0, pitchDeg: 0 }, {} as any);
    expect(r.object.visible).toBe(true);
    r.setVisible(false);
    expect(r.object.visible).toBe(false);
    expect(r.pick(new THREE.Ray())).toEqual([]);
  });

  it('picks the airway whose segment is under the ray, and nothing far away', () => {
    const r = createLineRenderer(def('airways-low'));
    const ctx = makeCtx(8, { lon: -79.5, lat: 33.3 });
    r.attach(ctx);
    const features = toJoined(airways as any);
    r.setData({ layerId: 'airways-low', revision: 1, features });
    const down = (lon: number, lat: number) => {
      const [x, y] = toWorld(ctx.frame, lon, lat);
      return new THREE.Ray(new THREE.Vector3(x, y, 1e5), new THREE.Vector3(0, 0, -1));
    };
    const hits = r.pick(down(-79.841, 33.034));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].feature.properties.ident).toBe('V1');
    expect(hits[0].layerId).toBe('airways-low');
    expect(r.pick(down(-100, 20))).toEqual([]);
  });

  it('only rebuilds when the revision changes', () => {
    const r = createLineRenderer(def('airways-low'));
    r.attach(makeCtx(6, { lon: -98, lat: 39 }));
    const data: LayerData = { layerId: 'airways-low', revision: 1, features: toJoined(airways as any) };
    r.setData(data);
    const first = r.object.children[0];
    r.setData(data);
    expect(r.object.children[0]).toBe(first);
  });
});

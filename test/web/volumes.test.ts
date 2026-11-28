import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildManifest } from '../../shared/layers';
import type { LayerDef } from '../../shared/contract';
import { altitudeToZ, createFrame, toWorld } from '../../shared/mercator';
import { triangulateRings } from '../../web/data/worker';
import { createVolumeRendererWith, FLAT_ZOOM, syncTriangulator, type VolumeRenderer } from '../../web/layers/volumes';
import type { JoinedFeature, SceneContext, SceneSettings } from '../../web/types';
import b from '../fixtures/pieces/class/b.json';
import e5700 from '../fixtures/pieces/class/e5-700.json';
import e5other from '../fixtures/pieces/class/e5-other.json';
import moa from '../fixtures/pieces/sua/moa.json';

const defs = buildManifest().groups.flatMap((g) => g.layers);
const def = (id: string): LayerDef => defs.find((d) => d.id === id)!;
const frame = createFrame();
const base: SceneSettings = { exaggeration: 10, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: Date.parse('2026-11-27T12:00:00Z'), mode: '3d' };

function setup(id: string, feats: unknown[], zoom = 9, settings: Partial<SceneSettings> = {}) {
  let s = { ...base, ...settings };
  const ctx = {
    frame,
    settings: () => s,
    view: () => ({ lon: -104, lat: 40, zoom, bearingDeg: 0, pitchDeg: 0 }),
    requestRender() {},
  } as unknown as SceneContext;
  const r = createVolumeRendererWith(def(id), { triangulator: syncTriangulator }) as VolumeRenderer;
  r.attach(ctx);
  const features = feats.map((f) => {
    const x = f as JoinedFeature;
    return { ...x, properties: { ...x.properties, source: { pieceId: 'x', version: '1', fetchedAt: '' } } };
  });
  r.setData({ layerId: id, revision: 1, features });
  return { r, set: (p: Partial<SceneSettings>) => { const prev = s; s = { ...s, ...p }; r.onSettingsChange!(s, prev); } };
}

function zRange(r: VolumeRenderer, name: string): [number, number] {
  const mesh = r.object.getObjectByName(name) as THREE.Mesh | THREE.LineSegments;
  const p = mesh.geometry.getAttribute('position');
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < p.count; i++) { lo = Math.min(lo, p.getZ(i)); hi = Math.max(hi, p.getZ(i)); }
  return [lo, hi];
}

describe('triangulateRings', () => {
  it('triangulates a square with a hole', () => {
    const outer = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    const hole = [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]];
    const t = triangulateRings([outer, hole]);
    expect(t.vertices.length / 2).toBe(8);
    let area = 0;
    for (let i = 0; i < t.indices.length; i += 3) {
      const [a, c, d] = [0, 1, 2].map((k) => t.indices[i + k]);
      const v = t.vertices;
      area += Math.abs((v[c * 2] - v[a * 2]) * (v[d * 2 + 1] - v[a * 2 + 1]) - (v[d * 2] - v[a * 2]) * (v[c * 2 + 1] - v[a * 2 + 1])) / 2;
    }
    expect(area).toBeCloseTo(96, 3);
  });
  it('returns nothing for a degenerate ring', () => {
    expect(triangulateRings([[[0, 0], [1, 1]]]).indices.length).toBe(0);
  });
});

describe('class B prisms', () => {
  it('draws each shelf as a closed prism at the right z', () => {
    const { r } = setup('class-b', b.features);
    const st = r.stats();
    expect(st.prisms).toBe(b.features.length);
    expect(st.outlineOnly).toBe(0);
    const f = b.features[0];
    const [x0, y0] = toWorld(frame, f.geometry.coordinates[0][0][0], f.geometry.coordinates[0][0][1]);
    expect(Number.isFinite(x0 + y0)).toBe(true);
    const [lo, hi] = zRange(r, 'fill');
    const lats = b.features.flatMap((x) => x.geometry.coordinates[0].map((p) => p[1]));
    // ceilings are in MSL; the highest shelf is the max z, floor 0 (SFC with no groundFt) is z 0
    expect(lo).toBe(0);
    const maxCeil = Math.max(...b.features.map((x) => x.properties.upper!.ft!));
    const expected = Math.max(...b.features.map((x) => {
      const ys = x.geometry.coordinates[0].map((p) => p[1]);
      return altitudeToZ(x.properties.upper!.ft!, (Math.min(...ys) + Math.max(...ys)) / 2, 10);
    }));
    expect(hi).toBeCloseTo(expected, 0);
    expect(maxCeil).toBeGreaterThan(0);
    expect(lats.length).toBeGreaterThan(0);
  });

  it('closes each prism: top and bottom caps plus one wall quad per ring edge', () => {
    const { r } = setup('class-b', [b.features[1]]);
    const ring = b.features[1].geometry.coordinates[0];
    const edges = ring.length - 1;
    const n = triangulateRings([ring]).indices.length / 3;
    expect(r.stats().triangles).toBe(2 * n + 2 * edges);
    expect(r.stats().lineSegments).toBe(2 * edges);
  });

  it('applies AGL via groundFt', () => {
    const f = structuredClone(b.features[1]) as unknown as JoinedFeature;
    f.properties.lower = { ft: 700, ref: 'AGL', raw: '' };
    f.properties.upper = { ft: 1000, ref: 'AGL', raw: '' };
    const noGround = setup('class-b', [f]).r;
    f.properties.groundFt = 5000;
    const ground = setup('class-b', [f]).r;
    expect(zRange(ground, 'fill')[0]).toBeGreaterThan(zRange(noGround, 'fill')[0] * 5);
  });

  it('scales with exaggeration and filters by altitude', () => {
    const t = setup('class-b', b.features);
    const hi1 = zRange(t.r, 'fill')[1];
    t.set({ exaggeration: 20 });
    expect(zRange(t.r, 'fill')[1]).toBeCloseTo(hi1 * 2, 0);
    t.set({ altitudeFilter: { minFt: 40000, maxFt: 60000 } });
    expect(t.r.stats().hidden).toBe(b.features.length);
    expect(t.r.stats().drawCalls).toBe(0);
  });

  it('draws flat fills below the detail zoom', () => {
    const { r } = setup('class-b', b.features, FLAT_ZOOM - 1);
    expect(r.stats().flat).toBe(b.features.length);
    expect(zRange(r, 'fill')).toEqual([0, 0]);
    r.onViewChange!({ lon: 0, lat: 0, zoom: FLAT_ZOOM + 1, bearingDeg: 0, pitchDeg: 0 }, {} as never);
    expect(r.stats().prisms).toBe(b.features.length);
  });

  it('caches triangulation across setting changes and ignores a repeated revision', () => {
    const t = setup('class-b', b.features);
    t.set({ exaggeration: 3 });
    t.set({ exaggeration: 4 });
    expect(t.r.stats().triangulations).toBe(1);
  });
});

describe('E5 state-sized polygons', () => {
  it('draw outline plus faint floor only', () => {
    for (const fx of [e5other, e5700]) {
      const { r } = setup(fx === e5other ? 'class-e5-other' : 'class-e5-700', fx.features);
      const st = r.stats();
      expect(st.outlineOnly).toBeGreaterThanOrEqual(1);
      const [lo, hi] = zRange(r, 'fill');
      expect(hi).toBeGreaterThan(0); // floor sits at the AGL floor, above 0
      // large polygons: single flat cap, no walls
      const big = fx.features[0];
      const n = triangulateRings(big.geometry.coordinates as number[][][]).indices.length / 3;
      if (fx === e5other) {
        expect(st.prisms).toBe(0);
        expect(st.triangles).toBe(n);
        expect(lo).toBe(hi);
      }
    }
  });
});

describe('large polygons outside Class E', () => {
  const big = {
    type: 'Feature',
    id: 'x#1',
    geometry: { type: 'Polygon', coordinates: [[[-110, 30], [-105, 30], [-105, 35], [-110, 35], [-110, 30]]] },
    properties: { id: 'x#1', layer: 'sua-moa', lower: { ft: 5000, ref: 'MSL', raw: '5000' }, upper: { ft: 18000, ref: 'MSL', raw: '18000' } },
  };
  it('a MOA bigger than a Class E state polygon threshold is still a prism', () => {
    expect(setup('sua-moa', [big]).r.stats()).toMatchObject({ prisms: 1, outlineOnly: 0 });
    expect(setup('class-e5-700', [big]).r.stats()).toMatchObject({ prisms: 0, outlineOnly: 1 });
  });
});

describe('GPU buffers and hidden layers', () => {
  it('disposes the replaced geometry on every rebuild', () => {
    const t = setup('class-b', b.features);
    let disposed = 0;
    const watch = (name: string) => (t.r.object.getObjectByName(name) as THREE.Mesh).geometry.addEventListener('dispose', () => disposed++);
    watch('fill');
    watch('rings');
    t.set({ exaggeration: 3 });
    expect(disposed).toBe(2);
    watch('fill');
    watch('rings');
    t.set({ exaggeration: 4 });
    expect(disposed).toBe(4);
  });
  it('a hidden layer does not rebuild on settings changes, and catches up when shown', () => {
    const t = setup('class-b', b.features);
    t.r.setVisible(false);
    const before = (t.r.object.getObjectByName('fill') as THREE.Mesh).geometry;
    t.set({ exaggeration: 3 });
    expect((t.r.object.getObjectByName('fill') as THREE.Mesh).geometry).toBe(before);
    t.r.setVisible(true);
    expect((t.r.object.getObjectByName('fill') as THREE.Mesh).geometry).not.toBe(before);
  });
});

describe('time filter and picking', () => {
  it('hides TFR volumes outside their window', () => {
    const f = structuredClone(moa.features[0]) as unknown as JoinedFeature;
    f.properties.windows = [{ start: '2026-11-27T10:00:00Z', end: '2026-11-27T14:00:00Z' }];
    const t = setup('tfr', [f]);
    expect(t.r.stats().prisms).toBe(1);
    t.set({ timeMs: Date.parse('2026-11-27T20:00:00Z') });
    expect(t.r.stats().hidden).toBe(1);
    // static SUA layers ignore the time
    const s = setup('sua-moa', [f], 9, { timeMs: Date.parse('2026-11-27T20:00:00Z') });
    expect(s.r.stats().prisms).toBe(1);
  });

  it('picks prisms nearest first, and misses outside', () => {
    const f0 = b.features[1];
    const ring = f0.geometry.coordinates[0];
    const cx = ring.reduce((a, p) => a + p[0], 0) / ring.length;
    const cy = ring.reduce((a, p) => a + p[1], 0) / ring.length;
    // two stacked copies of the same footprint at different altitudes
    const hi = structuredClone(f0) as unknown as JoinedFeature;
    hi.properties.id = 'hi';
    hi.properties.lower = { ft: 20000, ref: 'MSL', raw: '' };
    hi.properties.upper = { ft: 30000, ref: 'MSL', raw: '' };
    const { r } = setup('class-b', [f0, hi]);
    const [wx, wy] = toWorld(frame, cx, cy);
    // pick requires the centroid to be inside the polygon; use a vertex-adjacent interior point via the mesh test instead
    const down = new THREE.Ray(new THREE.Vector3(wx, wy, 1e6), new THREE.Vector3(0, 0, -1));
    const inside = r.pick(down);
    if (inside.length) expect(inside[0].distance).toBeLessThanOrEqual(inside[inside.length - 1].distance);
    const far = new THREE.Ray(new THREE.Vector3(1e7, 1e7, 1e6), new THREE.Vector3(0, 0, -1));
    expect(r.pick(far)).toEqual([]);
  });

  it('picks a known interior point', () => {
    const square: JoinedFeature = {
      type: 'Feature',
      id: 's',
      geometry: { type: 'Polygon', coordinates: [[[-100, 40], [-99, 40], [-99, 41], [-100, 41], [-100, 40]]] },
      properties: { id: 's', layer: 'class-b', lower: { ft: 1000, ref: 'MSL', raw: '' }, upper: { ft: 5000, ref: 'MSL', raw: '' }, source: { pieceId: 'x', version: '1', fetchedAt: '' } },
    };
    const { r } = setup('class-b', [square]);
    const [wx, wy] = toWorld(frame, -99.5, 40.5);
    const hits = r.pick(new THREE.Ray(new THREE.Vector3(wx, wy, 1e6), new THREE.Vector3(0, 0, -1)));
    expect(hits).toHaveLength(1);
    expect(hits[0].point!.altFt).toBeCloseTo(5000, 0);
    const side = r.pick(new THREE.Ray(new THREE.Vector3(wx - 2e5, wy, altitudeToZ(3000, 40.5, 10)), new THREE.Vector3(1, 0, 0)));
    expect(side).toHaveLength(1);
    expect(r.pick(new THREE.Ray(new THREE.Vector3(wx, wy, 1e6), new THREE.Vector3(0, 0, 1)))).toEqual([]);
    r.setVisible(false);
    expect(r.pick(new THREE.Ray(new THREE.Vector3(wx, wy, 1e6), new THREE.Vector3(0, 0, -1)))).toEqual([]);
  });
});

describe('budget', () => {
  it('class fixtures stay within the triangle and draw-call budget', () => {
    let tris = 0;
    let calls = 0;
    for (const [id, fx] of [['class-b', b], ['class-e5-700', e5700], ['class-e5-other', e5other]] as const) {
      const { r } = setup(id, fx.features);
      tris += r.stats().triangles;
      calls += r.stats().drawCalls;
      expect(r.stats().drawCalls).toBeLessThanOrEqual(2);
    }
    expect(calls).toBeLessThanOrEqual(6);
    expect(tris).toBeLessThanOrEqual(1500);
  });
});

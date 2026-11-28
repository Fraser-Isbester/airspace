import * as THREE from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import airports from '../fixtures/pieces/airports.json';
import apt from '../fixtures/pieces/nasr/apt.json';
import { buildManifest } from '../../shared/layers';
import { toWorld } from '../../shared/mercator';
import {
  createPointRenderer,
  layoutLabels,
  measureLabel,
  symbolFor,
  type LabelCandidate,
  type PlacedLabel,
} from '../../web/layers/points';
import type { JoinedFeature } from '../../web/types';
import { makeCtx } from './w8-helpers';

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const defs = buildManifest({}).groups.flatMap((g) => g.layers);
const def = (id: string) => defs.find((d) => d.id === id)!;

function joinedAirports(): JoinedFeature[] {
  const byIdent = new Map((apt as any).features.map((f: any) => [f.properties.ident, f.properties.attrs]));
  return (airports as any).features.map((f: any) => ({
    ...f,
    properties: {
      ...f.properties,
      enriched: byIdent.has(f.properties.ident) ? { 'nasr/apt': byIdent.get(f.properties.ident) } : undefined,
      source: { pieceId: 'airports', version: 'v', fetchedAt: 'x' },
    },
  }));
}

function overlaps(a: PlacedLabel, b: PlacedLabel) {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

describe('symbols', () => {
  it('towered airports get the filled disc and outrank untowered ones', () => {
    const fs = joinedAirports();
    const bjc = fs.find((f) => f.properties.ident === 'BJC')!;
    const small = fs.find((f) => f.properties.enriched?.['nasr/apt']?.towered === 0);
    expect(symbolFor('airports', bjc).shape).toBe('disc');
    if (small) {
      expect(symbolFor('airports', small).shape).toBe('ring');
      expect(symbolFor('airports', small).priority).toBeLessThan(symbolFor('airports', bjc).priority);
    }
  });
  it('has a distinct shape per family', () => {
    const f = joinedAirports()[0];
    expect(symbolFor('fixes', f).shape).toBe('triangle');
    expect(symbolFor('navaids', f).shape).toBe('hexagon');
    expect(symbolFor('pja', f).shape).toBe('diamond');
  });
});

describe('label collision', () => {
  const mk = (n: number): LabelCandidate[] =>
    Array.from({ length: n }, (_, i) => ({
      index: i,
      id: `p#${i}`,
      text: `AB${i % 7}`,
      priority: i % 5,
      x: 100 + (i % 20) * 6,
      y: 100 + Math.floor(i / 20) * 5,
      symbolPx: 8,
    }));

  it('never overlaps and stays on screen', () => {
    const placed = layoutLabels(mk(400), 1200, 800);
    expect(placed.length).toBeGreaterThan(0);
    for (let i = 0; i < placed.length; i++) {
      expect(placed[i].left).toBeGreaterThanOrEqual(0);
      for (let j = i + 1; j < placed.length; j++) expect(overlaps(placed[i], placed[j])).toBe(false);
    }
  });

  it('is deterministic regardless of input order', () => {
    const c = mk(300);
    const a = layoutLabels(c, 1200, 800);
    const b = layoutLabels([...c].reverse(), 1200, 800);
    const shuffled = [...c].sort((x, y) => ((x.index * 7919) % 31) - ((y.index * 7919) % 31));
    expect(b).toEqual(a);
    expect(layoutLabels(shuffled, 1200, 800)).toEqual(a);
  });

  it('higher priority wins a contested spot, ties break on text then id', () => {
    const c: LabelCandidate[] = [
      { index: 0, id: 'a', text: 'LOW', priority: 1, x: 100, y: 100, symbolPx: 8 },
      { index: 1, id: 'b', text: 'HIGH', priority: 9, x: 100, y: 100, symbolPx: 8 },
    ];
    const p = layoutLabels(c, 800, 600);
    expect(p[0].text).toBe('HIGH');
    // LOW cannot take the right side, so it is tried on the left; they must not overlap either way.
    if (p.length === 2) expect(overlaps(p[0], p[1])).toBe(false);
    expect(measureLabel('HIGH')).toBeGreaterThan(measureLabel('LOW'));
  });

  it('honours the cap', () => {
    const spread: LabelCandidate[] = Array.from({ length: 50 }, (_, i) => ({
      index: i, id: `s${i}`, text: 'X', priority: 1, x: 20 + (i % 10) * 100, y: 20 + Math.floor(i / 10) * 100, symbolPx: 6,
    }));
    expect(layoutLabels(spread, 1200, 800, 12)).toHaveLength(12);
  });
});

describe('point renderer', () => {
  it('draws the airport fixture as a single instanced call; labels do not collide at national zoom', () => {
    const r = createPointRenderer(def('airports')) as ReturnType<typeof createPointRenderer> & { stats(): any };
    const ctx = makeCtx(6, { lon: -98, lat: 39 }, 1400, 900);
    r.attach(ctx);
    const fs = joinedAirports();
    r.setData({ layerId: 'airports', revision: 1, features: fs });
    const st = r.stats();
    expect(st.points).toBe(fs.filter((f) => f.geometry?.type === 'Point').length);
    expect(st.drawCalls).toBe(1);
    r.onViewChange!(ctx.view(), ctx.viewport());
    const labels = r.stats().labels;
    for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) expect(overlaps(labels[i], labels[j])).toBe(false);
    // Same view again gives the identical set.
    const again = createPointRenderer(def('airports')) as typeof r;
    again.attach(ctx);
    again.setData({ layerId: 'airports', revision: 1, features: [...fs].reverse() });
    expect(again.stats().labels.map((l: { id: string }) => l.id)).toEqual(labels.map((l: { id: string }) => l.id));
  });

  it('shows no labels below their zoom gate', () => {
    const r = createPointRenderer(def('airports')) as any;
    const ctx = makeCtx(2, { lon: -98, lat: 39 });
    r.attach(ctx);
    r.setData({ layerId: 'airports', revision: 1, features: joinedAirports() });
    expect(r.stats().labels).toHaveLength(0);
  });

  it('picks the airport under the ray', () => {
    const r = createPointRenderer(def('airports'));
    const ctx = makeCtx(8, { lon: -105.1, lat: 39.9 });
    r.attach(ctx);
    r.setData({ layerId: 'airports', revision: 1, features: joinedAirports() });
    const [x, y] = toWorld(ctx.frame, -105.1172, 39.90881);
    const hits = r.pick(new THREE.Ray(new THREE.Vector3(x, y, 1e5), new THREE.Vector3(0, 0, -1)));
    expect(hits[0]?.feature.properties.ident).toBe('BJC');
    expect(r.pick(new THREE.Ray(new THREE.Vector3(x + 5e5, y, 1e5), new THREE.Vector3(0, 0, -1)))).toEqual([]);
  });

  it('skips null-geometry features and disposes cleanly', () => {
    const r = createPointRenderer(def('airports')) as any;
    r.attach(makeCtx(6, { lon: -98, lat: 39 }));
    r.setData({ layerId: 'airports', revision: 1, features: [{ type: 'Feature', geometry: null, properties: { id: 'x', layer: 'airports', source: { pieceId: 'a', version: 'v', fetchedAt: 'x' } } }] });
    expect(r.stats().points).toBe(0);
    r.dispose();
  });
});

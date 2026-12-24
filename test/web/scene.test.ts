import { describe, expect, it, vi } from 'vitest';
import {
  cameraPose,
  clampView,
  createSceneController,
  decodeHash,
  encodeHash,
  groundAt,
  panView,
  viewportOf,
  zoomAt,
} from '../../web/scene/camera';
import {
  altitudeToZ,
  createFrame,
  fromWorld,
  lonLatToMercator,
  mercatorToLonLat,
  tileBoundsMercator,
  toWorld,
  WORLD_HALF_M,
} from '../../web/scene/projection';
import { selectTiles, tileUrl } from '../../web/scene/tiles';
import { createRasterRendererWith } from '../../web/layers/raster';
import { RASTER_ORDER_OFFSET } from '../../web/app';
import { buildManifest } from '../../shared/layers';
import type { LayerDef } from '../../shared/contract';
import type { ViewState } from '../../web/types';

const frame = createFrame();
const W = 1000;
const H = 800;
const view = (o: Partial<ViewState> = {}): ViewState => ({ lon: -98, lat: 39, zoom: 5, bearingDeg: 0, pitchDeg: 0, ...o });

describe('projection', () => {
  it('round trips lon/lat including 172E (unwrapped) and Guam', () => {
    for (const [lon, lat] of [[172, -43], [-188, -43], [144.8, 13.5], [-215.2, 13.5], [-98, 39], [-170, 65]] as const) {
      const [x, y] = lonLatToMercator(lon, lat);
      const [lo, la] = mercatorToLonLat(x, y);
      const expectLon = lon > 20 ? lon - 360 : lon;
      expect(lo).toBeCloseTo(expectLon, 9);
      expect(la).toBeCloseTo(lat, 9);
      const [wx, wy] = toWorld(frame, lon, lat);
      const [l2, a2] = fromWorld(frame, wx, wy);
      expect(l2).toBeCloseTo(expectLon, 9);
      expect(a2).toBeCloseTo(lat, 9);
    }
    // 172E sits west of the origin by more than half the world, contiguous with the Aleutians.
    expect(lonLatToMercator(172, 52)[0]).toBeLessThan(lonLatToMercator(-170, 52)[0]);
  });
  it('tile corners project to known Mercator coordinates', () => {
    const w = tileBoundsMercator(0, 0, 0);
    expect(w).toEqual({ minX: -WORLD_HALF_M, maxX: WORLD_HALF_M, minY: -WORLD_HALF_M, maxY: WORLD_HALF_M });
    const q = tileBoundsMercator(1, 1, 0); // NE quadrant
    expect([q.minX, q.minY, q.maxX, q.maxY]).toEqual([0, 0, WORLD_HALF_M, WORLD_HALF_M]);
    const sw = tileBoundsMercator(1, 0, 1);
    expect([sw.minX, sw.minY, sw.maxX, sw.maxY]).toEqual([-WORLD_HALF_M, -WORLD_HALF_M, 0, 0]);
    expect(WORLD_HALF_M).toBeCloseTo(20037508.342789244, 6);
    // The north edge of the world is the Mercator latitude limit.
    expect(mercatorToLonLat(0, WORLD_HALF_M)[1]).toBeCloseTo(85.0511287798, 6);
  });
  it('scales altitude by 1/cos(lat)', () => {
    expect(altitudeToZ(1000, 60, 1)).toBeCloseTo(2 * altitudeToZ(1000, 0, 1), 6);
  });
});

describe('camera', () => {
  it('looks at the view centre and the centre pixel hits it', () => {
    const v = view({ pitchDeg: 40, bearingDeg: 30 });
    const pose = cameraPose(v, H, frame);
    const g = groundAt(pose, W / 2, H / 2, W, H)!;
    expect(g[0]).toBeCloseTo(pose.target[0], 3);
    expect(g[1]).toBeCloseTo(pose.target[1], 3);
    expect(pose.position[2]).toBeGreaterThan(0);
  });
  it('pan keeps the grabbed ground under the cursor', () => {
    const v = view({ pitchDeg: 45, bearingDeg: 20 });
    const from: [number, number] = [300, 400];
    const to: [number, number] = [380, 350];
    const g0 = groundAt(cameraPose(v, H, frame), ...from, W, H)!;
    const moved = panView(v, frame, W, H, from, to);
    const g1 = groundAt(cameraPose(moved, H, frame), ...to, W, H)!;
    expect(g1[0]).toBeCloseTo(g0[0], 2);
    expect(g1[1]).toBeCloseTo(g0[1], 2);
  });
  it('zoom to cursor keeps the ground under the cursor', () => {
    const v = view({ pitchDeg: 30 });
    const at: [number, number] = [800, 200];
    const g0 = groundAt(cameraPose(v, H, frame), ...at, W, H)!;
    const z = zoomAt(v, frame, W, H, at, 7);
    expect(z.zoom).toBe(7);
    const g1 = groundAt(cameraPose(z, H, frame), ...at, W, H)!;
    expect(g1[0]).toBeCloseTo(g0[0], 2);
    expect(g1[1]).toBeCloseTo(g0[1], 2);
  });
  it('2D clamps pitch to zero; zoom and pitch are bounded', () => {
    expect(clampView(view({ pitchDeg: 60 }), '2d').pitchDeg).toBe(0);
    expect(clampView(view({ pitchDeg: 120, zoom: 30 }), '3d')).toMatchObject({ pitchDeg: 75, zoom: 18 });
  });
  it('viewport is finite at steep pitch and contains the centre', () => {
    const vp = viewportOf(view({ pitchDeg: 75, zoom: 8 }), W, H, frame);
    for (const n of [vp.west, vp.east, vp.south, vp.north]) expect(Number.isFinite(n)).toBe(true);
    expect(vp.west).toBeLessThan(-98);
    expect(vp.east).toBeGreaterThan(-98);
    expect(vp.north).toBeGreaterThan(39);
  });
  it('viewport near Guam stays unwrapped', () => {
    const vp = viewportOf(view({ lon: -215.2, lat: 13.5, zoom: 8 }), W, H, frame);
    expect(vp.east).toBeLessThan(-200);
    expect(vp.west).toBeGreaterThan(-230);
  });
});

describe('hash', () => {
  it('round trips camera, layers and settings', () => {
    const s = { view: { lon: -98.1234, lat: 39.5, zoom: 6.25, bearingDeg: 12.5, pitchDeg: 45 }, layers: ['class-b', 'wx-radar'], settings: { exaggeration: 20, mode: '3d' as const } };
    const h = encodeHash(s);
    expect(h).toBe('#v=-98.1234,39.5,6.25,12.5,45&l=class-b,wx-radar&e=20&m=3d');
    expect(decodeHash(h)).toEqual(s);
  });
  it('distinguishes no layer list from an empty one, and tolerates junk', () => {
    expect(decodeHash('#v=-216,13.5,8,0,0').layers).toBeUndefined();
    expect(decodeHash('#v=-216,13.5,8,0,0&l=').layers).toEqual([]);
    expect(decodeHash('#v=-216,13.5,8').view).toEqual({ lon: -216, lat: 13.5, zoom: 8 });
    expect(decodeHash('')).toEqual({ view: {} });
    expect(decodeHash('#v=abc&e=zz&m=4d&junk')).toEqual({ view: {} });
  });
});

describe('tiles', () => {
  const v = view({ zoom: 5 });
  const vp = viewportOf(v, W, H, frame);
  it('selects the tile set for a camera (snapshot)', () => {
    const tiles = selectTiles(v, vp, { minZoom: 0, maxZoom: 12 });
    expect(tiles.map((t) => `${t.z}/${t.x}/${t.y}`)).toMatchInlineSnapshot(`
      [
        "5/7/12",
        "5/7/11",
        "5/6/12",
        "5/6/11",
        "5/8/12",
        "5/7/13",
        "5/8/11",
        "5/6/13",
        "5/7/10",
        "5/8/13",
        "5/5/12",
        "5/6/10",
        "5/5/11",
        "5/8/10",
        "5/5/13",
        "5/9/12",
        "5/9/11",
        "5/5/10",
        "5/9/13",
        "5/9/10",
      ]
    `);
  });
  it('clamps levels: none below minZoom, over-zoom above maxZoom, coarser when too many', () => {
    expect(selectTiles(view({ zoom: 2 }), viewportOf(view({ zoom: 2 }), W, H, frame), { minZoom: 3, maxZoom: 10 })).toEqual([]);
    const hi = view({ zoom: 14 });
    expect(new Set(selectTiles(hi, viewportOf(hi, W, H, frame), { minZoom: 0, maxZoom: 9 }).map((t) => t.z))).toEqual(new Set([9]));
    const wide = view({ zoom: 10, pitchDeg: 70 });
    const t = selectTiles(wide, viewportOf(wide, W, H, frame), { minZoom: 0, maxZoom: 12 });
    expect(t.length).toBeLessThanOrEqual(48);
    expect(t[0].z).toBeLessThan(10);
  });
  it('covers Guam with negative x and wraps it in the url', () => {
    const g = view({ lon: -215.2, lat: 13.5, zoom: 7 });
    const tiles = selectTiles(g, viewportOf(g, W, H, frame), { minZoom: 0, maxZoom: 12 });
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.every((t) => t.x < 0)).toBe(true);
    const t = tiles[0];
    const url = tileUrl('/{z}/{x}/{y}', t);
    expect(url).toBe(`/7/${t.x + 128}/${t.y}`);
  });
  it('fills {bbox} for WMS with the wrapped tile bounds', () => {
    expect(tileUrl('b={bbox}', { z: 1, x: 1, y: 0 })).toBe(`b=0,0,${WORLD_HALF_M.toFixed(3).replace(/0+$/, '')},${WORLD_HALF_M.toFixed(3).replace(/0+$/, '')}`.replace('.,', ',').replace(/\.$/, ''));
    expect(tileUrl('b={bbox}', { z: 1, x: -1, y: 0 })).toBe(tileUrl('b={bbox}', { z: 1, x: 1, y: 0 }));
  });
  it('real manifest templates fill', () => {
    const layers = buildManifest().groups.flatMap((g) => g.layers).filter((l) => l.raster);
    expect(layers.length).toBeGreaterThan(0);
    for (const l of layers) expect(tileUrl(l.raster!.urlTemplate, { z: 4, x: 3, y: 6 })).not.toMatch(/[{}]/);
  });
});

describe('raster renderer', () => {
  const def: LayerDef = {
    id: 't', title: 't', kind: 'raster', defaultOn: true, pieces: [],
    raster: { urlTemplate: 'https://x/{z}/{y}/{x}', minZoom: 0, maxZoom: 12, attribution: '' },
    style: { color: '#fff', opacity: 0.5 }, source: { publisher: '', name: '', url: '', cadence: '' }, enabled: true,
  };
  it('requests tiles, places them in the world frame and applies opacity', async () => {
    const THREE = await import('three');
    const loader = vi.fn((_u: string, onLoad: (t: import('three').Texture) => void) => onLoad(new THREE.Texture()));
    const r = createRasterRendererWith(def, loader);
    const v = view({ zoom: 5 });
    r.attach({ frame, view: () => v, viewport: () => viewportOf(v, W, H, frame), settings: () => ({}), requestRender() {} } as never);
    const s = r.stats();
    expect(s.requested.length).toBe(20);
    expect(s.requested[0]).toBe('https://x/5/12/7');
    expect(s.loaded).toBe(20);
    const mesh = r.object.children[0] as import('three').Mesh;
    const b = tileBoundsMercator(5, 7, 12);
    expect(mesh.position.x).toBeCloseTo((b.minX + b.maxX) / 2 - frame.originX, 3);
    expect(mesh.scale.x).toBeCloseTo(b.maxX - b.minX, 3);
    r.setOpacity(0.5);
    expect((mesh.material as import('three').MeshBasicMaterial).opacity).toBeCloseTo(0.25);
    // Moving far away drops the old tiles once the new ones are in.
    const v2 = view({ zoom: 5, lon: -120 });
    r.onViewChange!(v2, viewportOf(v2, W, H, frame));
    expect(r.stats().meshes).toBe(20);
    r.dispose();
  });
  it('keeps old tiles until new ones load', () => {
    const pending: (() => void)[] = [];
    const r = createRasterRendererWith(def, (_u, _ok, _err) => pending.push(() => {}));
    const v = view({ zoom: 5 });
    r.attach({ frame, view: () => v, viewport: () => viewportOf(v, W, H, frame), settings: () => ({}), requestRender() {} } as never);
    const v2 = view({ zoom: 5, lon: -120 });
    r.onViewChange!(v2, viewportOf(v2, W, H, frame));
    expect(r.stats().meshes).toBeGreaterThan(20);
  });
});

describe('raster fallback and visibility', () => {
  const def: LayerDef = {
    id: 't', title: 't', kind: 'raster', defaultOn: true, pieces: [],
    raster: { urlTemplate: 'https://x/{z}/{y}/{x}', minZoom: 0, maxZoom: 12, attribution: '' },
    style: { color: '#fff', opacity: 1 }, source: { publisher: '', name: '', url: '', cadence: '' }, enabled: true,
  };
  const ctxOf = (v: ViewState) => ({ frame, view: () => v, viewport: () => viewportOf(v, W, H, frame), settings: () => ({}), requestRender() {} }) as never;

  it('a failed level keeps its coarser parents on screen instead of blanking the map', async () => {
    const THREE = await import('three');
    // Level 5 never exists (like USGS relief at z9); every other level loads.
    const loader = (url: string, onLoad: (t: import('three').Texture) => void, onError: () => void) =>
      url.startsWith('https://x/5/') ? onError() : onLoad(new THREE.Texture());
    const r = createRasterRendererWith(def, loader);
    const v = view({ zoom: 5 });
    r.attach(ctxOf(v));
    // The failed z5 tiles were replaced by their z4 parents, and those survived pruning.
    const s = r.stats();
    expect(s.loaded).toBeGreaterThan(0);
    expect(s.requested.some((u) => u.startsWith('https://x/4/'))).toBe(true);
    // A nudge re-runs selection and pruning: the map must still have something under every failed tile.
    const v2 = view({ zoom: 5, lon: v.lon + 0.01 });
    r.onViewChange!(v2, viewportOf(v2, W, H, frame));
    expect(r.stats().loaded).toBeGreaterThan(0);
    r.dispose();
  });

  it('a hidden raster layer neither requests nor uploads tiles until shown again', async () => {
    const THREE = await import('three');
    const loader = vi.fn((_u: string, onLoad: (t: import('three').Texture) => void) => onLoad(new THREE.Texture()));
    const r = createRasterRendererWith(def, loader);
    let cur = view({ zoom: 5 });
    r.attach({ frame, view: () => cur, viewport: () => viewportOf(cur, W, H, frame), settings: () => ({}), requestRender() {} } as never);
    r.setVisible(false);
    const n = loader.mock.calls.length;
    cur = view({ zoom: 5, lon: -60 });
    r.onViewChange!(cur, viewportOf(cur, W, H, frame));
    expect(loader.mock.calls.length).toBe(n);
    r.setVisible(true);
    expect(loader.mock.calls.length).toBeGreaterThan(n);
  });
});

describe('scene controller', () => {
  it('draws rasters before every vector layer and starts a 3D load tilted', async () => {
    const THREE = await import('three');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const c = createSceneController(el, { settings: { exaggeration: 15, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: 0, mode: '3d' } });
    expect(c.ctx.view().pitchDeg).toBeGreaterThan(0);
    const fake = (id: string) => ({ layerId: id, object: new THREE.Group(), attach() {}, setData() {}, setVisible() {}, setOpacity() {}, pick: () => [], dispose() {} });
    const vector = fake('v');
    const raster = fake('r');
    c.addRenderer(vector as never, 3);
    c.addRenderer(raster as never, 5 - RASTER_ORDER_OFFSET);
    // three resets the group order at every nested Group: the renderer's own root must carry the order.
    expect(raster.object.renderOrder).toBeLessThan(vector.object.renderOrder);
    c.dispose();
  });

  it('is keyboard operable: focusable, labelled, arrows pan and plus zooms', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const c = createSceneController(el, { settings: { exaggeration: 15, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: 0, mode: '3d' } });
    expect(el.tabIndex).toBe(0);
    expect(el.getAttribute('role')).toBe('application');
    expect(el.getAttribute('aria-label')).toMatch(/arrow/i);
    const before = c.ctx.view();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(c.ctx.view().lon).toBeGreaterThan(before.lon);
    const z = c.ctx.view().zoom;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
    expect(c.ctx.view().zoom).toBeGreaterThan(z);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
    expect(c.ctx.view().bearingDeg).toBeLessThan(0);
    c.dispose();
  });
});

describe('scene controller without WebGL', () => {
  it('keeps state, notifies and does not throw', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const c = createSceneController(el, { settings: { exaggeration: 15, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: 0, mode: '3d' } });
    const cb = vi.fn();
    c.onViewChange(cb);
    c.setView({ lon: -215.2, lat: 13.5, zoom: 8 });
    expect(c.ctx.view()).toMatchObject({ lon: -215.2, lat: 13.5, zoom: 8 });
    expect(cb).toHaveBeenCalled();
    c.setSettings({ mode: '2d' });
    expect(c.ctx.view().pitchDeg).toBe(0);
    c.setSettings({ mode: '3d' });
    expect(c.ctx.view().pitchDeg).toBeGreaterThan(0);
    c.dispose();
  });
});

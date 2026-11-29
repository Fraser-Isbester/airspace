import { describe, expect, it } from 'vitest';
import { createFrame } from '../../shared/mercator';
import { cameraPose, decodeHash, encodeHash, groundAt, twoFingerView } from '../../web/scene/camera';
import { createTerrain, decodeTerrarium, TERRAIN_GRID, terrainTileArrays } from '../../web/scene/terrain';

const flat = (metres: number) => new Int16Array(256 * 256).fill(metres);
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('terrain', () => {
  it('decodes terrarium pixels and keeps the sea flat', () => {
    // 32768 + 1000 m = 0x83E8; and a pixel 50 m below sea level.
    const px = new Uint8Array([0x83, 0xe8, 0, 255, 0x7f, 0xce, 0, 255]);
    expect([...decodeTerrarium(px)]).toEqual([1000, 0]);
  });

  it('loads one elevation tile per map tile once, two levels up, and drapes from it', async () => {
    const urls: string[] = [];
    const t = createTerrain(async (url) => (urls.push(url), flat(1500)));
    let changes = 0;
    t.onChange(() => changes++);
    expect(t.levelFor(10, 200, 380)).toBe(-1);
    expect(t.levelFor(10, 201, 381)).toBe(-1); // same elevation tile: no second request
    expect(urls).toEqual([expect.stringContaining('/8/50/95.png')]);
    await settle();
    expect(changes).toBe(1);
    expect(t.levelFor(10, 200, 380)).toBe(8);
    const g = t.grid(10, 200, 380)!;
    expect(g.heights.length).toBe((TERRAIN_GRID + 1) ** 2);
    expect(g.heights[0]).toBe(1500);
    expect(urls.length).toBe(1);
  });

  it('answers 0 where nothing is loaded and backs off a failed tile', async () => {
    let calls = 0;
    let now = 0;
    const t = createTerrain(async () => (calls++, Promise.reject(new Error('down'))), () => now);
    expect(t.heightAt(-105, 39.7)).toBe(0);
    t.levelFor(8, 53, 97);
    await settle();
    t.levelFor(8, 53, 97);
    expect(calls).toBe(1);
    now = 31_000;
    t.levelFor(8, 53, 97);
    expect(calls).toBe(2);
  });

  it('builds a tile surface scaled like altitudeToZ, with a skirt down to sea level', () => {
    const n = TERRAIN_GRID;
    const a = terrainTileArrays(1, 0, new Float32Array((n + 1) ** 2).fill(1000));
    // Row 0 of tile z1 y0 is at the Mercator limit; the last row is the equator, where the scale is 1.
    expect(a.position[(n * (n + 1)) * 3 + 2]).toBeCloseTo(1000, 3);
    expect(a.position[2]).toBeGreaterThan(5000);
    expect(a.position[((n + 1) ** 2) * 3 + 2]).toBe(0);
    expect(Math.max(...a.index)).toBe(a.position.length / 3 - 1);
  });
});

describe('camera over terrain and touch', () => {
  const frame = createFrame();
  const view = { lon: -105, lat: 39.7, zoom: 10, bearingDeg: 0, pitchDeg: 50 };

  it('looks at the raised ground and finds it under the screen centre', () => {
    const pose = cameraPose(view, 600, frame, 12_000);
    expect(pose.target[2]).toBe(12_000);
    const g = groundAt(pose, 400, 300, 800, 600)!;
    expect(g[0]).toBeCloseTo(pose.target[0], 3);
    expect(g[1]).toBeCloseTo(pose.target[1], 3);
  });

  it('twists and pinches about the fingers, keeping the ground under them', () => {
    const next = twoFingerView(view, frame, 800, 600, [300, 350], [300, 350], 1, 30);
    expect(next.zoom).toBe(11);
    expect(next.bearingDeg).toBe(-30);
    const before = groundAt(cameraPose(view, 600, frame), 300, 350, 800, 600)!;
    const after = groundAt(cameraPose(next, 600, frame), 300, 350, 800, 600)!;
    expect(after[0]).toBeCloseTo(before[0], 0);
    expect(after[1]).toBeCloseTo(before[1], 0);
  });

  it('keeps terrain in the URL', () => {
    const hash = encodeHash({ view, settings: { mode: '3d', terrain: true } });
    expect(hash).toContain('t=1');
    expect(decodeHash(hash).settings?.terrain).toBe(true);
    expect(encodeHash({ view, settings: { mode: '3d', terrain: false } })).not.toContain('t=');
  });
});

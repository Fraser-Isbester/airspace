import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_LAYERS } from '../../shared/layers';
import { inkFor } from '../../web/ink';
import { createPointRenderer } from '../../web/layers/points';
import { createFrame } from '../../web/scene/projection';
import { toWorld } from '../../shared/mercator';
import type { SceneContext, SceneSettings } from '../../web/types';

afterEach(() => vi.restoreAllMocks());

const settings = (light: boolean) => ({ exaggeration: 8, mode: '3d', timeMs: 0, altitudeFilter: { minFt: 0, maxFt: 60000 }, light }) as SceneSettings;
const airport = {
  layerId: 'airports', revision: 1,
  features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-98, 39] }, properties: { id: 'a', layer: 'airports', ident: 'AAA' } }],
};

describe('light map', () => {
  it('keeps a layer faded when the theme changes', () => {
    // jsdom has no 2D canvas, and labels are painted on one.
    const pen = { scale() {}, strokeText() {}, fillText() {} };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(pen as never);
    const camera = new THREE.PerspectiveCamera(45, 4 / 3, 1, 1e7);
    const frame = createFrame();
    const [x, y] = toWorld(frame, -98, 39);
    camera.position.set(x, y, 50_000);
    camera.lookAt(x, y, 0);
    camera.updateMatrixWorld(true);
    const view = { lon: -98, lat: 39, zoom: 12, bearingDeg: 0, pitchDeg: 0 };
    const r = createPointRenderer(ALL_LAYERS.find((l) => l.id === 'airports')!);
    r.attach({
      frame, camera, resolution: new THREE.Vector2(800, 600),
      settings: () => settings(false), view: () => view, viewport: () => ({}), requestRender() {},
    } as unknown as SceneContext);
    r.setData(airport as never);
    r.setOpacity(0);
    r.onSettingsChange!(settings(true), settings(false));
    const labels = r.object.getObjectsByProperty('type', 'Sprite') as THREE.Sprite[];
    expect(labels).toHaveLength(1);
    expect(labels[0].material.opacity).toBe(0);
    r.dispose();
  });

  it('colours points the same whether the page starts light or turns light', () => {
    const def = ALL_LAYERS.find((l) => l.id === 'airports')!;
    const colourAfter = (startLight: boolean): string => {
      const r = createPointRenderer(def);
      const view = { lon: -98, lat: 39, zoom: 9, bearingDeg: 0, pitchDeg: 0 };
      r.attach({
        frame: createFrame(), camera: new THREE.PerspectiveCamera(), resolution: new THREE.Vector2(800, 600),
        settings: () => settings(startLight), view: () => view, viewport: () => ({}), requestRender() {},
      } as unknown as SceneContext);
      r.setData(airport as never);
      if (!startLight) r.onSettingsChange!(settings(true), settings(false));
      const mesh = r.object.getObjectsByProperty('type', 'Mesh')[0] as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
      const colour = (mesh.material.uniforms.uColor.value as THREE.Color).getHexString();
      r.dispose();
      return colour;
    };
    const want = inkFor(def.style.color, true).getHexString();
    expect(colourAfter(true)).toBe(want);
    expect(colourAfter(false)).toBe(want);
  });
});

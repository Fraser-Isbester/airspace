import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ALL_LAYERS } from '../../shared/layers';
import { inkFor } from '../../web/ink';
import { createPointRenderer } from '../../web/layers/points';
import { createFrame } from '../../web/scene/projection';
import type { SceneContext, SceneSettings } from '../../web/types';

describe('light map', () => {
  it('colours points the same whether the page starts light or turns light', () => {
    const def = ALL_LAYERS.find((l) => l.id === 'airports')!;
    const settings = (light: boolean) => ({ exaggeration: 8, mode: '3d', timeMs: 0, altitudeFilter: { minFt: 0, maxFt: 60000 }, light }) as SceneSettings;
    const colourAfter = (startLight: boolean): string => {
      const r = createPointRenderer(def);
      const view = { lon: -98, lat: 39, zoom: 9, bearingDeg: 0, pitchDeg: 0 };
      r.attach({
        frame: createFrame(), camera: new THREE.PerspectiveCamera(), resolution: new THREE.Vector2(800, 600),
        settings: () => settings(startLight), view: () => view, viewport: () => ({}), requestRender() {},
      } as unknown as SceneContext);
      r.setData({
        layerId: def.id, revision: 1,
        features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-98, 39] }, properties: { id: 'a', layer: def.id, ident: 'AAA' } }],
      } as never);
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

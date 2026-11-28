import * as THREE from 'three';
import { createFrame, toWorld, WORLD_HALF_M } from '../../shared/mercator';
import type { SceneContext } from '../../web/types';

export function makeCtx(zoom: number, center: { lon: number; lat: number }, w = 1200, h = 800): SceneContext {
  const frame = createFrame();
  const mpp = (2 * WORLD_HALF_M) / (256 * 2 ** zoom);
  const cam = new THREE.OrthographicCamera((-w / 2) * mpp, (w / 2) * mpp, (h / 2) * mpp, (-h / 2) * mpp, 0.1, 1e8);
  const [cx, cy] = toWorld(frame, center.lon, center.lat);
  cam.position.set(cx, cy, 1e6);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();
  const view = { lon: center.lon, lat: center.lat, zoom, bearingDeg: 0, pitchDeg: 0 };
  return {
    frame,
    camera: cam,
    resolution: new THREE.Vector2(w, h),
    settings: () => ({ exaggeration: 15, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: 0, mode: '2d' }),
    view: () => view,
    viewport: () => ({ west: 0, south: 0, east: 0, north: 0, zoom, widthPx: w, heightPx: h }),
    requestRender: () => {},
  };
}

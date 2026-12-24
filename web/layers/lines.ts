/**
 * Line renderer: airways, ARTCC/FIR/CTA/ADIZ outlines, MTR centre lines, runways, state outlines. Owner: W8.
 *
 * `LayerRendererFactory` for kinds "line" and "outline" (RENDERER_FOR_KIND in web/types.ts). One merged
 * `LineSegments2` (fat lines, the instanced form of Line2) per layer, so a layer is one draw call; width is
 * in screen pixels via `ctx.resolution`. Dashed when `def.style.dashed`. Longitudes arrive unwrapped (D9),
 * so antimeridian crossings need no special case. Picking: distance of the ray to each segment, with a
 * pixel tolerance converted to world units at the hit depth.
 */
import * as THREE from 'three';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { inkFor } from '../ink';
import type { FeatureGeometry, LayerDef } from '../../shared/contract';
import { altitudeToZ, fromWorld, FT_TO_M, toWorld, WORLD_HALF_M } from '../../shared/mercator';
import { terrainActive } from '../types';
import type {
  JoinedFeature,
  LayerData,
  LayerRenderer,
  LayerRendererFactory,
  PickHit,
  SceneContext,
  SceneSettings,
  ViewState,
  Viewport,
} from '../types';

/** Line strings of a geometry as arrays of [lon, lat]; polygon rings are returned closed. */
export function geometryPaths(g: FeatureGeometry | null): [number, number][][] {
  if (!g) return [];
  switch (g.type) {
    case 'LineString':
      return [g.coordinates as [number, number][]];
    case 'MultiLineString':
    case 'Polygon':
      return g.coordinates as [number, number][][];
    case 'MultiPolygon':
      return (g.coordinates as [number, number][][][]).flat();
    default:
      return [];
  }
}

/** Pixels the ray may miss a line by and still count as a hit. */
export const PICK_TOLERANCE_PX = 6;

export interface LineRenderer extends LayerRenderer {
  /** Test hook: segment and draw-call counts for the budget checks. */
  stats(): { segments: number; features: number; drawCalls: number; dashed: boolean };
}

interface Built {
  /** lon, lat, z-ft per vertex pair, flattened: [lon0, lat0, ft0, lon1, lat1, ft1] per segment. */
  segLonLat: Float64Array;
  /** Feature index per segment. */
  segFeature: Uint32Array;
  count: number;
  hasAltitude: boolean;
}

function featureFt(f: JoinedFeature): number {
  const ft = f.properties.lower?.ft;
  return typeof ft === 'number' ? ft : 0;
}

export function buildSegments(features: JoinedFeature[]): Built {
  let n = 0;
  for (const f of features) for (const p of geometryPaths(f.geometry)) n += Math.max(0, p.length - 1);
  const segLonLat = new Float64Array(n * 6);
  const segFeature = new Uint32Array(n);
  let s = 0;
  features.forEach((f, fi) => {
    const ft = featureFt(f);
    for (const path of geometryPaths(f.geometry)) {
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i];
        const b = path[i + 1];
        segLonLat.set([a[0], a[1], ft, b[0], b[1], ft], s * 6);
        segFeature[s++] = fi;
      }
    }
  });
  let hasAltitude = false;
  for (let i = 2; i < segLonLat.length; i += 3) if (segLonLat[i] !== 0) { hasAltitude = true; break; }
  return { segLonLat, segFeature, count: n, hasAltitude };
}

export const createLineRenderer: LayerRendererFactory = (def: LayerDef): LineRenderer => {
  const object = new THREE.Group();
  object.name = `lines:${def.id}`;
  const widthPx = def.kind === 'line' ? 1.5 : 2;
  const material = new LineMaterial({
    color: new THREE.Color(def.style.color).getHex(),
    linewidth: widthPx,
    transparent: true,
    depthWrite: false,
    dashed: !!def.style.dashed,
    dashSize: 8,
    gapSize: 5,
    worldUnits: false,
  });
  let ctx: SceneContext | null = null;
  let mesh: LineSegments2 | null = null;
  let features: JoinedFeature[] = [];
  let built: Built = { segLonLat: new Float64Array(0), segFeature: new Uint32Array(0), count: 0, hasAltitude: false };
  let revision = -1;
  let lastInput: JoinedFeature[] | null = null;
  let userVisible = true;
  let inZoom = true;
  let opacity = 1;
  let disposed = false;
  let exaggeration = 15;
  /** With terrain on, ground-level vertices ride on the surface and the lines draw over it rather than vanish under it. */
  let draped = false;
  let offTerrain: (() => void) | null = null;
  let liftTimer: ReturnType<typeof setTimeout> | undefined;
  const groundZ = (lon: number, lat: number): number => {
    if (!draped) return 0;
    const m = ctx!.terrain!.heightAt(lon, lat);
    return m ? altitudeToZ(m / FT_TO_M, lat, exaggeration) : 0;
  };
  function syncDraped(): boolean {
    const next = !!ctx?.terrain && terrainActive(ctx.settings());
    const changed = next !== draped;
    draped = next;
    if (material.depthTest === draped) {
      material.depthTest = !draped;
      material.needsUpdate = true;
    }
    return changed;
  }

  const applyOpacity = () => {
    material.opacity = opacity * def.style.opacity;
  };
  const applyVisible = () => {
    object.visible = userVisible && inZoom;
  };
  applyOpacity();

  function worldPositions(): Float32Array {
    const pos = new Float32Array(built.count * 6);
    const frame = ctx!.frame;
    for (let s = 0; s < built.count; s++) {
      for (let k = 0; k < 2; k++) {
        const o = s * 6 + k * 3;
        const lon = built.segLonLat[o];
        const lat = built.segLonLat[o + 1];
        const ft = built.segLonLat[o + 2];
        const [x, y] = toWorld(frame, lon, lat);
        pos[s * 6 + k * 3] = x;
        pos[s * 6 + k * 3 + 1] = y;
        pos[s * 6 + k * 3 + 2] = ft ? altitudeToZ(ft, lat, exaggeration) : groundZ(lon, lat);
      }
    }
    return pos;
  }

  function rebuild() {
    if (!ctx) return;
    if (mesh) {
      object.remove(mesh);
      mesh.geometry.dispose();
      mesh = null;
    }
    if (built.count === 0) return;
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(worldPositions());
    mesh = new LineSegments2(geometry, material);
    if (def.style.dashed) mesh.computeLineDistances();
    mesh.frustumCulled = false;
    mesh.name = `lines:${def.id}:segments`;
    object.add(mesh);
    ctx.requestRender();
  }

  function updateResolution() {
    if (ctx) material.resolution.copy(ctx.resolution);
  }

  /** World metres per screen pixel at distance `d` from the camera. */
  function worldPerPixel(d: number): number {
    const cam = ctx!.camera;
    const h = ctx!.resolution.y || 1;
    if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
      const o = cam as THREE.OrthographicCamera;
      return (o.top - o.bottom) / o.zoom / h;
    }
    const p = cam as THREE.PerspectiveCamera;
    return (2 * d * Math.tan((p.fov * Math.PI) / 360)) / h;
  }

  const renderer: LineRenderer = {
    layerId: def.id,
    object,
    attach(c) {
      ctx = c;
      exaggeration = c.settings().exaggeration;
      material.color.copy(inkFor(def.style.color, c.settings().light));
      syncDraped();
      // Elevation arrives tile by tile while the map moves: re-seat the lines once it settles.
      offTerrain =
        c.terrain?.onChange(() => {
          if (!draped || liftTimer !== undefined) return;
          liftTimer = setTimeout(() => {
            liftTimer = undefined;
            if (!disposed && draped && object.visible) rebuild();
          }, 400);
        }) ?? null;
      updateResolution();
      this.onViewChange?.(c.view(), c.viewport());
    },
    setData(data: LayerData) {
      if (data.revision === revision && data.features === lastInput) return;
      lastInput = data.features;
      revision = data.revision;
      features = data.features.filter((f) => f.geometry);
      built = buildSegments(features);
      rebuild();
    },
    setVisible(v) {
      userVisible = v;
      applyVisible();
    },
    setOpacity(o) {
      opacity = o;
      applyOpacity();
      ctx?.requestRender();
    },
    onViewChange(view: ViewState) {
      updateResolution();
      const z = view.zoom;
      inZoom = (def.minZoom === undefined || z >= def.minZoom) && (def.maxZoom === undefined || z < def.maxZoom);
      applyVisible();
      if (def.style.dashed) {
        // Dash lengths are world metres: keep them about 8 px long at any zoom (256 px tiles).
        const mpp = (2 * WORLD_HALF_M) / (256 * 2 ** z);
        material.dashSize = 8 * mpp;
        material.gapSize = 5 * mpp;
      }
    },
    onSettingsChange(s: SceneSettings, prev: SceneSettings) {
      if (s.light !== prev.light) material.color.copy(inkFor(def.style.color, s.light));
      const drapeChanged = syncDraped();
      if (s.exaggeration !== prev.exaggeration || drapeChanged) {
        exaggeration = s.exaggeration;
        // Only layers with altitude (lower limits), or riding on terrain, depend on it.
        if (built.hasAltitude || draped || drapeChanged) rebuild();
      }
    },
    pick(ray: THREE.Ray): PickHit[] {
      if (!ctx || !object.visible || built.count === 0) return [];
      const best = new Map<number, { dist: number; point: THREE.Vector3 }>();
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      const onRay = new THREE.Vector3();
      const onSeg = new THREE.Vector3();
      const frame = ctx.frame;
      for (let s = 0; s < built.count; s++) {
        const o = s * 6;
        const fa = built.segLonLat[o + 2];
        const [ax, ay] = toWorld(frame, built.segLonLat[o], built.segLonLat[o + 1]);
        const [bx, by] = toWorld(frame, built.segLonLat[o + 3], built.segLonLat[o + 4]);
        a.set(ax, ay, fa ? altitudeToZ(fa, built.segLonLat[o + 1], exaggeration) : 0);
        b.set(bx, by, fa ? altitudeToZ(fa, built.segLonLat[o + 4], exaggeration) : 0);
        const d2 = ray.distanceSqToSegment(a, b, onRay, onSeg);
        const depth = ray.origin.distanceTo(onRay);
        const tol = PICK_TOLERANCE_PX * worldPerPixel(depth);
        if (d2 > tol * tol) continue;
        const fi = built.segFeature[s];
        const prev = best.get(fi);
        if (!prev || depth < prev.dist) best.set(fi, { dist: depth, point: onSeg.clone() });
      }
      const hits: PickHit[] = [];
      for (const [fi, h] of best) {
        const [lon, lat] = fromWorld(frame, h.point.x, h.point.y);
        hits.push({ layerId: def.id, feature: features[fi], distance: h.dist, point: { lon, lat, altFt: 0 } });
      }
      hits.sort((x, y) => x.distance - y.distance || String(x.feature.id).localeCompare(String(y.feature.id)));
      return hits;
    },
    stats() {
      return { segments: built.count, features: features.length, drawCalls: mesh ? 1 : 0, dashed: !!def.style.dashed };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      offTerrain?.();
      if (liftTimer !== undefined) clearTimeout(liftTimer);
      mesh?.geometry.dispose();
      material.dispose();
      object.clear();
    },
  };
  return renderer;
};

export type { Viewport };

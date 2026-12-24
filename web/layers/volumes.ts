/**
 * Volume renderer: extruded prisms for classes, SUA, TFRs, MTR corridors, weather. Owner: W7.
 *
 * `LayerRendererFactory` for kind "volume". Per PLAN section 6: one merged fill mesh per layer (translucent
 * sides and caps, no depth write) plus one line-segment object for the top and bottom rings, so a layer costs
 * two draw calls however many features it holds. Triangulation (earcut) runs in `../data/worker.ts` when a
 * Worker exists and synchronously otherwise (tests, old browsers); results are cached per revision so exaggeration,
 * altitude filter and time changes only rebuild buffers.
 *
 * Detail levels: zoom below FLAT_ZOOM draws flat fills at z 0 plus outlines; polygons for which `isLargePolygon`
 * is true (state-sized Class E5) draw as an outline plus a faint floor only, never as a prism.
 */
import * as THREE from 'three';
import type { FeatureGeometry, LayerDef } from '../../shared/contract';
import { isLargePolygon } from '../../shared/geo';
import { drawRange } from '../../shared/join';
import { altitudeToZ, fromWorld, toWorld } from '../../shared/mercator';
import { anyWindowActiveAt } from '../../shared/time';
import {
  TIME_FILTERED_LAYERS,
  type JoinedFeature,
  type LayerData,
  type LayerRenderer,
  type LayerRendererFactory,
  type PickHit,
  type SceneContext,
  type SceneSettings,
  type Viewport,
  type ViewState,
} from '../types';
import { inkFor } from '../ink';
import { triangulateRings, type TriangulateRequest, type TriangulateResponse } from '../data/worker';

/** Below this zoom, volumes are flat fills with outlines (PLAN section 6). */
export const FLAT_ZOOM = 6;

/** Vertex alpha, multiplied by the material opacity. */
const ALPHA_SIDE = 1;
const ALPHA_CAP = 0.8;
const ALPHA_FLAT = 2;
const ALPHA_FAINT_FLOOR = 0.6;
/**
 * Fill strength relative to the manifest opacity. Fills are drawn without depth writes, so every face of every
 * prism on a sight line adds up: at full strength a metro area turns into one opaque block. Keep the fill a tint
 * and let the outlines carry the shape.
 */
const FILL_GAIN = 0.3;
const LINE_OPACITY = 0.85;
/** Top of a volume layer's opacity slider; 1 is the default tint, this is a solid fill. */
export const VOLUME_OPACITY_MAX = 4;

export interface VolumeStats {
  features: number;
  /** Features drawn as a full prism. */
  prisms: number;
  /** Large polygons drawn as outline plus faint floor. */
  outlineOnly: number;
  /** Features drawn flat (below FLAT_ZOOM). */
  flat: number;
  hidden: number;
  triangles: number;
  lineSegments: number;
  drawCalls: number;
  /** Triangulation jobs run so far (to verify caching). */
  triangulations: number;
}

export interface VolumeRenderer extends LayerRenderer {
  stats(): VolumeStats;
  /** Resolves when pending (worker) triangulation has been applied. Immediate when synchronous. */
  settled(): Promise<void>;
}

/** A triangulator maps polygons to triangles; the default picks the Worker when available. */
export interface Triangulator {
  run(polygons: number[][][][]): Promise<{ vertices: Float32Array; indices: Uint32Array }[]> | { vertices: Float32Array; indices: Uint32Array }[];
  dispose(): void;
}

export const syncTriangulator: Triangulator = {
  run: (polygons) => polygons.map((p) => triangulateRings(p)),
  dispose() {},
};

export function workerTriangulator(): Triangulator {
  const worker = new Worker(new URL('../data/worker.ts', import.meta.url), { type: 'module' });
  let job = 0;
  const pending = new Map<number, (r: TriangulateResponse) => void>();
  worker.onmessage = (e: MessageEvent<TriangulateResponse>) => {
    pending.get(e.data.job)?.(e.data);
    pending.delete(e.data.job);
  };
  return {
    run(polygons) {
      const id = ++job;
      const req: TriangulateRequest = { job: id, items: polygons.map((rings, key) => ({ key, rings })) };
      return new Promise((resolve) => {
        pending.set(id, (res) => {
          const out = new Array<{ vertices: Float32Array; indices: Uint32Array }>(polygons.length);
          for (const r of res.results) out[r.key] = r;
          resolve(out);
        });
        worker.postMessage(req);
      });
    },
    dispose() {
      worker.terminate();
      pending.clear();
    },
  };
}

type Ring = number[][];

interface PolyEntry {
  rings: Ring[];
  tri: { vertices: Float32Array; indices: Uint32Array } | null;
}

interface Prepared {
  feature: JoinedFeature;
  polys: PolyEntry[];
  large: boolean;
  centroidLat: number;
  /** Time-filter windows resolved once. */
  windows: { start?: string; end?: string }[] | undefined;
  timeFiltered: boolean;
}

function polygonsOf(g: FeatureGeometry | null): Ring[][] {
  if (!g) return [];
  if (g.type === 'Polygon') return [g.coordinates as Ring[]];
  if (g.type === 'MultiPolygon') return g.coordinates as Ring[][];
  return [];
}

function centroidLatOf(polys: Ring[][]): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of polys) for (const [, lat] of p[0] ?? []) {
    if (lat < lo) lo = lat;
    if (lat > hi) hi = lat;
  }
  return lo <= hi ? (lo + hi) / 2 : 0;
}

export interface VolumeOptions {
  /** Default: a Worker when `Worker` exists, else synchronous. */
  triangulator?: Triangulator;
}

export function createVolumeRendererWith(def: LayerDef, options: VolumeOptions = {}): VolumeRenderer {
  const group = new THREE.Group();
  group.name = `volumes:${def.id}`;
  const baseColor = new THREE.Color(def.style.color);
  const fillMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: def.style.opacity * FILL_GAIN,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const lineMat = new THREE.LineBasicMaterial({
    color: baseColor,
    transparent: true,
    opacity: LINE_OPACITY,
    depthWrite: false,
  });
  const fillMesh = new THREE.Mesh(new THREE.BufferGeometry(), fillMat);
  const lineObj = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat);
  fillMesh.frustumCulled = false;
  lineObj.frustumCulled = false;
  fillMesh.name = 'fill';
  lineObj.name = 'rings';
  group.add(fillMesh, lineObj);

  /** PLAN 6: only the state-sized Class E polygons are cut down to a faint floor; SUA, weather and the rest stay prisms. */
  const floorOnlyWhenLarge = def.id.startsWith('class-e');
  let dirty = false;
  let ctx: SceneContext | null = null;
  let userOpacity = 1;
  let visible = true;
  let zoom = FLAT_ZOOM;
  let settings: SceneSettings | null = null;
  let prepared: Prepared[] = [];
  let revision = -1;
  let generation = 0;
  let triangulations = 0;
  let pending: Promise<void> = Promise.resolve();
  let triangulator: Triangulator | null = options.triangulator ?? null;
  let current: VolumeStats = emptyStats();
  /** Per feature index, what was drawn: used by pick. */
  let drawn: { prep: Prepared; floorZ: number; ceilZ: number; mode: 'prism' | 'floor' | 'flat' }[] = [];

  function emptyStats(): VolumeStats {
    return { features: 0, prisms: 0, outlineOnly: 0, flat: 0, hidden: 0, triangles: 0, lineSegments: 0, drawCalls: 0, triangulations };
  }

  function getTriangulator(): Triangulator {
    if (!triangulator) triangulator = typeof Worker !== 'undefined' ? workerTriangulator() : syncTriangulator;
    return triangulator;
  }

  /** Fills carry the colour per vertex, so the caller rebuilds. */
  function applyInk(s: SceneSettings): void {
    baseColor.copy(inkFor(def.style.color, s.light));
    lineMat.color.copy(baseColor);
  }

  function currentSettings(): SceneSettings {
    return settings ?? ctx?.settings() ?? { exaggeration: 15, altitudeFilter: { minFt: 0, maxFt: 60000 }, timeMs: Date.now(), mode: '3d' };
  }

  function prepare(features: JoinedFeature[]): Prepared[] {
    const timeFiltered = TIME_FILTERED_LAYERS.includes(def.id);
    const out: Prepared[] = [];
    for (const feature of features) {
      const polys = polygonsOf(feature.geometry);
      if (polys.length === 0) continue;
      const p = feature.properties;
      const windows = p.windows?.length ? p.windows : p.times && (p.times.start || p.times.end) ? [{ start: p.times.start, end: p.times.end }] : undefined;
      out.push({
        feature,
        polys: polys.map((rings) => ({ rings, tri: null })),
        large: floorOnlyWhenLarge && isLargePolygon(feature.geometry),
        centroidLat: centroidLatOf(polys),
        windows,
        timeFiltered,
      });
    }
    return out;
  }

  function isHidden(prep: Prepared, s: SceneSettings, floorFt: number, ceilFt: number): boolean {
    if (ceilFt < s.altitudeFilter.minFt || floorFt > s.altitudeFilter.maxFt) return true;
    if (prep.timeFiltered && !anyWindowActiveAt(prep.windows, new Date(s.timeMs))) return true;
    return false;
  }

  /** A hidden layer only marks itself dirty; it rebuilds when it is shown again. */
  function requestRebuild(): void {
    if (visible) rebuild();
    else dirty = true;
  }

  function rebuild(): void {
    if (!ctx) return;
    const s = currentSettings();
    const flat = zoom < FLAT_ZOOM;
    const frame = ctx.frame;
    const pos: number[] = [];
    const col: number[] = [];
    const fid: number[] = [];
    const idx: number[] = [];
    const linePos: number[] = [];
    const st = emptyStats();
    drawn = [];
    st.features = prepared.length;

    const [r, g, b] = [baseColor.r, baseColor.g, baseColor.b];
    const addVert = (x: number, y: number, z: number, a: number, f: number): number => {
      pos.push(x, y, z);
      col.push(r, g, b, a);
      fid.push(f);
      return pos.length / 3 - 1;
    };

    prepared.forEach((prep, fi) => {
      const { floorFt, ceilFt } = drawRange(prep.feature.properties);
      if (isHidden(prep, s, floorFt, ceilFt)) {
        st.hidden++;
        return;
      }
      const mode: 'prism' | 'floor' | 'flat' = flat ? 'flat' : prep.large ? 'floor' : 'prism';
      const floorZ = mode === 'flat' ? 0 : altitudeToZ(floorFt, prep.centroidLat, s.exaggeration);
      const ceilZ = altitudeToZ(ceilFt, prep.centroidLat, s.exaggeration);
      drawn.push({ prep, floorZ, ceilZ, mode });
      if (mode === 'prism') st.prisms++;
      else if (mode === 'floor') st.outlineOnly++;
      else st.flat++;

      for (const poly of prep.polys) {
        const tri = poly.tri;
        if (!tri || tri.indices.length === 0) continue;
        // Triangulation vertices are the rings' points in order (closing duplicates dropped); convert once per use.
        const n = tri.vertices.length / 2;
        const world = new Float64Array(n * 2);
        for (let i = 0; i < n; i++) {
          const [x, y] = toWorld(frame, tri.vertices[i * 2], tri.vertices[i * 2 + 1]);
          world[i * 2] = x;
          world[i * 2 + 1] = y;
        }
        const capAlpha = mode === 'flat' ? ALPHA_FLAT : mode === 'floor' ? ALPHA_FAINT_FLOOR : ALPHA_CAP;
        const addCap = (z: number): void => {
          const base = pos.length / 3;
          for (let i = 0; i < n; i++) addVert(world[i * 2], world[i * 2 + 1], z, capAlpha, fi);
          for (let i = 0; i < tri.indices.length; i++) idx.push(base + tri.indices[i]);
        };
        if (mode === 'prism') {
          addCap(floorZ);
          if (ceilZ > floorZ) addCap(ceilZ);
        } else {
          addCap(floorZ);
        }
      }

      // Side walls and outline rings straight from the source rings (exact coordinates).
      for (const poly of prep.polys) {
        for (const ring of poly.rings) {
          const m = ring.length;
          if (m < 2) continue;
          const pts = ring.map(([lon, lat]) => toWorld(frame, lon, lat));
          for (let i = 0; i < m - 1; i++) {
            const [x0, y0] = pts[i];
            const [x1, y1] = pts[i + 1];
            if (x0 === x1 && y0 === y1) continue;
            linePos.push(x0, y0, floorZ, x1, y1, floorZ);
            if (mode === 'prism' && ceilZ > floorZ) {
              linePos.push(x0, y0, ceilZ, x1, y1, ceilZ);
              const a = addVert(x0, y0, floorZ, ALPHA_SIDE, fi);
              const b2 = addVert(x1, y1, floorZ, ALPHA_SIDE, fi);
              const c = addVert(x1, y1, ceilZ, ALPHA_SIDE, fi);
              const d = addVert(x0, y0, ceilZ, ALPHA_SIDE, fi);
              idx.push(a, b2, c, a, c, d);
            }
          }
        }
      }
    });

    // New geometries, old ones disposed: setAttribute alone would orphan the previous GL buffers on every slider tick.
    const fillGeo = new THREE.BufferGeometry();
    setGeometry(fillGeo, pos, col, fid, idx);
    fillMesh.geometry.dispose();
    fillMesh.geometry = fillGeo;
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
    lg.computeBoundingSphere();
    lineObj.geometry.dispose();
    lineObj.geometry = lg;
    dirty = false;
    fillMesh.visible = idx.length > 0;
    lineObj.visible = linePos.length > 0;
    st.triangles = idx.length / 3;
    st.lineSegments = linePos.length / 6;
    st.drawCalls = (idx.length > 0 ? 1 : 0) + (linePos.length > 0 ? 1 : 0);
    st.triangulations = triangulations;
    current = st;
    ctx.requestRender();
  }

  function setGeometry(geo: THREE.BufferGeometry, pos: number[], col: number[], fid: number[], idx: number[]): void {
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    geo.setAttribute('featureId', new THREE.Float32BufferAttribute(fid, 1));
    geo.setIndex(idx);
    geo.computeBoundingSphere();
  }

  function triangulateAll(gen: number): void {
    const todo: PolyEntry[] = [];
    for (const p of prepared) for (const poly of p.polys) todo.push(poly);
    const result = getTriangulator().run(todo.map((t) => t.rings));
    triangulations++;
    const apply = (res: { vertices: Float32Array; indices: Uint32Array }[]): void => {
      if (gen !== generation) return; // superseded by a newer setData
      todo.forEach((t, i) => (t.tri = res[i] ?? { vertices: new Float32Array(0), indices: new Uint32Array(0) }));
      requestRebuild();
    };
    if (result instanceof Promise) pending = result.then(apply);
    else {
      apply(result);
      pending = Promise.resolve();
    }
  }

  // Ray against prisms: clip to the slab between floor and ceiling, then test the clipped segment against the
  // polygon in plan view (an end point inside, or an edge crossing). Exact, and cheaper than a triangle soup.
  function pickFeature(ray: THREE.Ray, d: (typeof drawn)[number]): { dist: number; z: number } | null {
    const o = ray.origin;
    const dir = ray.direction;
    const { floorZ, ceilZ, mode } = d;
    let t0 = 0;
    let t1 = Infinity;
    const lo = floorZ;
    const hi = mode === 'prism' ? ceilZ : floorZ;
    if (Math.abs(dir.z) < 1e-12) {
      if (o.z < lo || o.z > hi) return null;
    } else {
      const ta = (lo - o.z) / dir.z;
      const tb = (hi - o.z) / dir.z;
      t0 = Math.max(0, Math.min(ta, tb));
      t1 = Math.max(ta, tb);
      if (t1 < 0) return null;
    }
    if (!isFinite(t1)) t1 = t0 + 2e7;
    if (t1 < t0) return null;
    const frame = ctx!.frame;
    let best = Infinity;
    const px = (t: number): [number, number] => [o.x + dir.x * t, o.y + dir.y * t];
    for (const rings of d.prep.polys.map((p) => p.rings)) {
      const w = rings.map((ring) => ring.map(([lon, lat]) => toWorld(frame, lon, lat)));
      const inside = (x: number, y: number): boolean => {
        let c = false;
        for (const ring of w) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i];
            const [xj, yj] = ring[j];
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
          }
        }
        return c;
      };
      const [ax, ay] = px(t0);
      if (inside(ax, ay)) best = Math.min(best, t0);
      const [bx, by] = px(t1);
      if (best > t0) {
        if (inside(bx, by)) best = Math.min(best, t1);
        // segment (a -> b) against each edge
        const sx = bx - ax;
        const sy = by - ay;
        for (const ring of w) {
          for (let i = 0; i < ring.length - 1; i++) {
            const [x0, y0] = ring[i];
            const ex = ring[i + 1][0] - x0;
            const ey = ring[i + 1][1] - y0;
            const den = sx * ey - sy * ex;
            if (Math.abs(den) < 1e-12) continue;
            const u = ((x0 - ax) * sy - (y0 - ay) * sx) / den;
            const s = ((x0 - ax) * ey - (y0 - ay) * ex) / den;
            if (u >= 0 && u <= 1 && s >= 0 && s <= 1) best = Math.min(best, t0 + s * (t1 - t0));
          }
        }
      }
    }
    if (!isFinite(best)) return null;
    return { dist: best, z: o.z + dir.z * best };
  }

  return {
    layerId: def.id,
    object: group,
    attach(c) {
      ctx = c;
      zoom = c.view().zoom;
      settings = c.settings();
      applyInk(settings);
    },
    setData(data: LayerData) {
      if (data.revision === revision && data.revision >= 0) return;
      revision = data.revision;
      generation++;
      prepared = prepare(data.features);
      if (prepared.length === 0) {
        requestRebuild();
        return;
      }
      triangulateAll(generation);
    },
    setVisible(v) {
      visible = v;
      group.visible = v;
      if (v && dirty) rebuild();
      ctx?.requestRender();
    },
    setOpacity(o) {
      // Up to 1 the slider fades the layer's normal tint; from 1 to VOLUME_OPACITY_MAX it fills in toward solid.
      userOpacity = Math.max(0, Math.min(VOLUME_OPACITY_MAX, o));
      const base = def.style.opacity * FILL_GAIN;
      fillMat.opacity = userOpacity <= 1 ? base * userOpacity : base + ((1 - base) * (userOpacity - 1)) / (VOLUME_OPACITY_MAX - 1);
      lineMat.opacity = LINE_OPACITY * Math.min(1, userOpacity);
      ctx?.requestRender();
    },
    onViewChange(view: ViewState, _vp: Viewport) {
      const wasFlat = zoom < FLAT_ZOOM;
      zoom = view.zoom;
      if (wasFlat !== zoom < FLAT_ZOOM) requestRebuild();
    },
    onSettingsChange(next, prev) {
      settings = next;
      if (next.light !== prev.light) applyInk(next);
      requestRebuild();
    },
    pick(ray) {
      if (!visible || !ctx) return [];
      const hits: PickHit[] = [];
      for (const d of drawn) {
        const h = pickFeature(ray, d);
        if (!h) continue;
        const hitX = ray.origin.x + ray.direction.x * h.dist;
        const hitY = ray.origin.y + ray.direction.y * h.dist;
        const [lon, lat] = fromWorld(ctx.frame, hitX, hitY);
        const ftPerZ = altitudeToZ(1, d.prep.centroidLat, currentSettings().exaggeration);
        hits.push({ layerId: def.id, feature: d.prep.feature, distance: h.dist, point: { lon, lat, altFt: h.z / ftPerZ } });
      }
      return hits.sort((a, b) => a.distance - b.distance);
    },
    stats: () => ({ ...current, triangulations }),
    settled: () => pending,
    dispose() {
      generation++;
      fillMesh.geometry.dispose();
      lineObj.geometry.dispose();
      fillMat.dispose();
      lineMat.dispose();
      if (triangulator && triangulator !== syncTriangulator) triangulator.dispose();
      group.clear();
      prepared = [];
      drawn = [];
    },
  };
}

export const createVolumeRenderer: LayerRendererFactory = (def) => createVolumeRendererWith(def);

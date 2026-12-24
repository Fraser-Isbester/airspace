/**
 * Raster layer renderer: a tile plane under the vector layers (base map, charts, radar). Owner: W6.
 *
 * `LayerRendererFactory` for kind "raster": reads `def.raster` (urlTemplate, zoom levels, attribution),
 * loads textures by z/x/y with `selectTiles`/`tileUrl`, opacity from `setOpacity` times `def.style.opacity`.
 * One base layer at a time is the app's job (BASE_LAYER_IDS in shared/layers.ts), not this renderer's.
 * FAA chart tiles are served as application/octet-stream: <img> loading ignores the type (nosniff only
 * blocks scripts and styles), and tiles.arcgis.com answers CORS, so textures upload without a proxy.
 *
 * With terrain on (3D only) every tile is draped over the scene's elevation store instead of lying flat. The full
 * base maps (relief, imagery, topo) then draw opaque and own the depth buffer, so the ground hides what is behind
 * or beneath it; overlays (water, charts, radar) test against that depth without writing it. All layers build a
 * tile's surface from the same heights, so an overlay lies exactly on the base tile under it.
 */
import * as THREE from 'three';
import { PAPER } from '../ink';
import type { LayerDef } from '../../shared/contract';
import { tileBoundsMercator } from '../scene/projection';
import { selectTiles, tileUrl, type TileCoord } from '../scene/tiles';
import { terrainTileArrays } from '../scene/terrain';
import { BASE_LAYER_IDS } from '../../shared/layers';
import { terrainActive, type LayerData, type LayerRenderer, type LayerRendererFactory, type SceneContext, type ViewState, type Viewport } from '../types';

/** Multiply colour per base layer (USGS publishes no dark style). Unused on the light map. */
const BASE_TINT: Record<string, number> = {
  'base-relief': 0x4d5b70,
  'base-hydro': 0x5b7391,
  'base-topo': 0x66707f,
  'base-imagery': 0x8a93a1,
};

export type TextureLoadFn = (url: string, onLoad: (tex: THREE.Texture) => void, onError: () => void) => void;

const MAX_ENTRIES = 160;
/** How many levels up a failed tile looks for something to show in its place. */
const FALLBACK_LEVELS = 3;
const MAX_REQUEST_LOG = 500;

const defaultLoader: TextureLoadFn = (url, onLoad, onError) => {
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');
  loader.load(url, onLoad, undefined, () => onError());
};

interface Entry {
  coord: TileCoord;
  url: string;
  mesh: THREE.Mesh;
  state: 'loading' | 'loaded' | 'failed';
  lastUsed: number;
  /** Set on tiles requested only as a stand-in for a failed finer tile. */
  fallbackDepth?: number;
  /** Elevation level the mesh is draped from; FLAT when it uses the shared flat plane. */
  elevLevel: number;
}

const FLAT = -2;

export interface RasterRenderer extends LayerRenderer {
  /** Test hook: urls of tiles currently in the scene, and how many have loaded. */
  stats(): { requested: string[]; loaded: number; meshes: number };
}

export function createRasterRendererWith(def: LayerDef, loadTexture: TextureLoadFn): RasterRenderer {
  if (!def.raster) throw new Error(`layer ${def.id} has no raster config`);
  const raster = def.raster;
  const object = new THREE.Group();
  object.name = `raster:${def.id}`;
  const entries = new Map<string, Entry>();
  const requested: string[] = [];
  let ctx: SceneContext | null = null;
  let opacity = 1;
  let tick = 0;
  let disposed = false;
  let visible = true;
  const geometry = new THREE.PlaneGeometry(1, 1);
  // The USGS basemaps are light; on the dark map, multiply them down so the airspace reads against a dark ground.
  // Charts and radar keep their true colours.
  const tint = BASE_TINT[def.id];
  /** Full-coverage base maps own the depth buffer when draped. */
  const opaqueBase = (BASE_LAYER_IDS as readonly string[]).includes(def.id);
  let draped = false;
  let offTerrain: (() => void) | null = null;

  /** Colour added to every tile, to fade one that has to stay opaque. */
  const veil = { value: new THREE.Color(0, 0, 0) };
  const applyOpacity = (m: THREE.MeshBasicMaterial) => {
    const o = opacity * def.style.opacity;
    const solid = draped && opaqueBase;
    const light = !!ctx?.settings().light;
    // A see-through surface that hides itself would blend unevenly where slopes overlap, so a draped base map is
    // drawn solid and darkened by its opacity instead: the same look over the near-black background. On the
    // light map it fades toward that background instead, through `veil`.
    m.color.setHex(light ? 0xffffff : (tint ?? 0xffffff)).multiplyScalar(solid ? o : 1);
    if (solid && light) veil.value.setHex(PAPER.light).multiplyScalar(1 - o);
    else veil.value.setRGB(0, 0, 0);
    m.opacity = solid ? 1 : o;
    if (m.transparent === solid || m.depthTest !== draped || m.depthWrite !== solid) {
      m.transparent = !solid;
      m.depthTest = draped;
      m.depthWrite = solid;
      m.needsUpdate = true;
    }
  };

  /** Puts the tile on the terrain (or back on the flat plane), rebuilding its surface when better elevation has arrived. */
  function drape(e: Entry): void {
    const terrain = ctx?.terrain;
    const level = draped && terrain ? terrain.levelFor(e.coord.z, e.coord.x, e.coord.y) : FLAT;
    const want = level < 0 ? FLAT : level;
    if (want !== e.elevLevel) {
      if (e.mesh.geometry !== geometry) e.mesh.geometry.dispose();
      const grid = want === FLAT ? null : terrain!.grid(e.coord.z, e.coord.x, e.coord.y);
      if (grid) {
        const arrays = terrainTileArrays(e.coord.z, e.coord.y, grid.heights);
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(arrays.position, 3));
        g.setAttribute('uv', new THREE.BufferAttribute(arrays.uv, 2));
        g.setIndex(new THREE.BufferAttribute(arrays.index, 1));
        e.mesh.geometry = g;
        e.elevLevel = grid.level;
      } else {
        e.mesh.geometry = geometry;
        e.elevLevel = FLAT;
      }
    }
    e.mesh.scale.z = draped ? ctx!.settings().exaggeration : 1;
    const m = e.mesh.material as THREE.MeshBasicMaterial;
    // While a finer tile streams in over its coarser stand-in, the finer one wins.
    m.polygonOffset = draped && opaqueBase;
    m.polygonOffsetFactor = 1;
    m.polygonOffsetUnits = 24 - e.coord.z;
    m.side = draped ? THREE.DoubleSide : THREE.FrontSide;
    applyOpacity(m);
  }

  function drapeAll(): void {
    if (!ctx || disposed) return;
    draped = !!ctx.terrain && terrainActive(ctx.settings());
    for (const e of entries.values()) drape(e);
    ctx.requestRender();
  }

  function addEntry(coord: TileCoord, fallbackDepth?: number): Entry {
    const url = tileUrl(raster.urlTemplate, coord);
    const material = new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, visible: false });
    material.onBeforeCompile = (shader) => {
      shader.uniforms.veil = veil;
      shader.fragmentShader = `uniform vec3 veil;\n${shader.fragmentShader}`.replace('#include <opaque_fragment>', 'outgoingLight += veil;\n#include <opaque_fragment>');
    };
    const mesh = new THREE.Mesh(geometry, material);
    const b = tileBoundsMercator(coord.z, coord.x, coord.y);
    const f = ctx!.frame;
    mesh.position.set((b.minX + b.maxX) / 2 - f.originX, (b.minY + b.maxY) / 2 - f.originY, 0);
    mesh.scale.set(b.maxX - b.minX, b.maxY - b.minY, 1);
    mesh.renderOrder = coord.z; // coarser levels underneath, finer on top while tiles stream in
    mesh.matrixAutoUpdate = true;
    // A draped tile's bounds depend on its heights; tiles are chosen by the view anyway.
    mesh.frustumCulled = false;
    object.add(mesh);
    const entry: Entry = { coord, url, mesh, state: 'loading', lastUsed: tick, elevLevel: FLAT, ...(fallbackDepth !== undefined ? { fallbackDepth } : {}) };
    drape(entry);
    entries.set(key(coord), entry);
    requested.push(url);
    if (requested.length > MAX_REQUEST_LOG) requested.shift();
    loadTexture(
      url,
      (tex) => {
        if (disposed || entries.get(key(coord)) !== entry) {
          tex.dispose();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.generateMipmaps = false;
        tex.minFilter = THREE.LinearFilter;
        material.map = tex;
        material.visible = true;
        material.needsUpdate = true;
        entry.state = 'loaded';
        // New tiles may let stale ones go.
        prune(currentKeys);
        ctx?.requestRender();
      },
      () => {
        if (disposed) return;
        entry.state = 'failed';
        // Some services have levels with holes (USGS shaded relief answers 404 for many z9 tiles): show the parent instead.
        const depth = (entry.fallbackDepth ?? 0) + 1;
        const parent = { z: coord.z - 1, x: coord.x >> 1, y: coord.y >> 1 };
        if (depth <= FALLBACK_LEVELS && parent.z >= raster.minZoom && !entries.has(key(parent))) addEntry(parent, depth);
        prune(currentKeys);
        ctx?.requestRender();
      },
    );
    return entry;
  }

  function removeEntry(k: string): void {
    const e = entries.get(k);
    if (!e) return;
    entries.delete(k);
    object.remove(e.mesh);
    if (e.mesh.geometry !== geometry) e.mesh.geometry.dispose();
    const m = e.mesh.material as THREE.MeshBasicMaterial;
    m.map?.dispose();
    m.dispose();
  }

  let currentKeys = new Set<string>();
  const key = (c: TileCoord) => `${c.z}/${c.x}/${c.y}`;

  /**
   * Keys of unwanted tiles that must stay: for each wanted tile that has not loaded, its ancestors up to the first
   * loaded one. Without them a failed or slow tile would leave a hole as soon as its coarser parent was pruned.
   */
  function standIns(wanted: Set<string>): Set<string> {
    const keep = new Set<string>();
    for (const k of wanted) {
      const e = entries.get(k);
      if (e?.state === 'loaded') continue;
      let { z, x, y } = e?.coord ?? parseKey(k);
      while (z > raster.minZoom) {
        z--;
        x >>= 1;
        y >>= 1;
        const a = entries.get(key({ z, x, y }));
        if (!a) continue;
        keep.add(key({ z, x, y }));
        if (a.state === 'loaded') break;
      }
    }
    return keep;
  }

  const parseKey = (k: string): TileCoord => {
    const [z, x, y] = k.split('/').map(Number);
    return { z: z!, x: x!, y: y! };
  };

  /** Drop tiles that are no longer wanted once every wanted tile is in (or failed), and cap the cache. */
  function prune(wanted: Set<string>): void {
    const settled = [...wanted].every((k) => entries.get(k)?.state !== 'loading');
    const keep = standIns(wanted);
    for (const [k, e] of [...entries]) {
      if (!wanted.has(k) && !keep.has(k) && (settled || e.state === 'failed')) removeEntry(k);
    }
    if (entries.size > MAX_ENTRIES) {
      const stale = [...entries].filter(([k]) => !wanted.has(k) && !keep.has(k)).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [k] of stale) {
        if (entries.size <= MAX_ENTRIES) break;
        removeEntry(k);
      }
    }
  }

  function update(view: ViewState, viewport: Viewport): void {
    // A layer the user turned off neither fetches nor uploads tiles; turning it on again re-runs this.
    if (!ctx || disposed || !visible) return;
    tick++;
    const tiles = selectTiles(view, viewport, raster);
    currentKeys = new Set(tiles.map(key));
    for (const t of tiles) {
      const k = key(t);
      const e = entries.get(k);
      if (e) e.lastUsed = tick;
      else addEntry(t);
    }
    prune(currentKeys);
    ctx.requestRender();
  }

  return {
    layerId: def.id,
    object,
    attach(c) {
      ctx = c;
      draped = !!c.terrain && terrainActive(c.settings());
      offTerrain = c.terrain?.onChange(() => draped && drapeAll()) ?? null;
      update(c.view(), c.viewport());
    },
    // Rasters carry no vector data.
    setData(_data: LayerData) {},
    setVisible(v) {
      visible = v;
      object.visible = v;
      if (v && ctx) update(ctx.view(), ctx.viewport());
      ctx?.requestRender();
    },
    setOpacity(o) {
      opacity = o;
      for (const e of entries.values()) applyOpacity(e.mesh.material as THREE.MeshBasicMaterial);
      ctx?.requestRender();
    },
    onViewChange: update,
    onSettingsChange(s, prev) {
      if (s.light !== prev.light) for (const e of entries.values()) applyOpacity(e.mesh.material as THREE.MeshBasicMaterial);
      if (terrainActive(s) !== terrainActive(prev) || s.exaggeration !== prev.exaggeration) drapeAll();
    },
    pick: () => [],
    dispose() {
      disposed = true;
      offTerrain?.();
      for (const k of [...entries.keys()]) removeEntry(k);
      geometry.dispose();
    },
    stats: () => ({
      requested: [...requested],
      loaded: [...entries.values()].filter((e) => e.state === 'loaded').length,
      meshes: object.children.length,
    }),
  };
}

export const createRasterRenderer: LayerRendererFactory = (def) => createRasterRendererWith(def, defaultLoader);

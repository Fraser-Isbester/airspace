/**
 * Ground elevation for the optional 3D terrain.
 *
 * One store per scene. Raster tiles ask it for a grid of heights to drape themselves over, the camera asks it for
 * the height under the view centre, and ground-level lines and points ask it where the surface is. Elevation tiles
 * are fetched only while terrain is on and only for the tiles being drawn; each is fetched once, kept in a small
 * LRU, and a failed one is retried after a backoff rather than on every frame.
 *
 * Source: the "Terrain Tiles" open data set on AWS (Mapzen terrarium encoding; United States coverage is derived
 * from USGS 3DEP). It is not served by a government host: the USGS elevation service takes 5 to 13 seconds per
 * cold tile and answers 502 under parallel requests, which is too slow to drape a map with.
 */
import { lonLatToTile, mercatorToLonLat, tileBoundsMercator, wrapTileX } from './projection';

export const TERRAIN_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const TERRAIN_MAX_ZOOM = 12;
/** A map tile takes its heights from the elevation tile this many levels up: 64 px of elevation per map tile, 16 times fewer downloads. */
export const TERRAIN_LEVEL_OFFSET = 2;
/** Segments per side of a draped map tile. */
export const TERRAIN_GRID = 32;
const TILE_PX = 256;
const MAX_TILES = 96;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 600_000;

/** Fetches one elevation tile as TILE_PX x TILE_PX heights in metres, row-major from the north-west. */
export type ElevationLoadFn = (url: string) => Promise<Int16Array>;

/** Terrarium: metres = R * 256 + G + B / 256 - 32768. Sea floor is clamped to 0 so the ocean stays flat. */
export function decodeTerrarium(rgba: Uint8ClampedArray | Uint8Array): Int16Array {
  const out = new Int16Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) {
    const m = rgba[i * 4]! * 256 + rgba[i * 4 + 1]! + rgba[i * 4 + 2]! / 256 - 32768;
    out[i] = Math.max(0, Math.min(32767, Math.round(m)));
  }
  return out;
}

const defaultLoad: ElevationLoadFn = async (url) => {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`elevation tile ${res.status}`);
  // The pixels are data, not colour: no colour management and no alpha premultiplication.
  const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(TILE_PX, TILE_PX) : Object.assign(document.createElement('canvas'), { width: TILE_PX, height: TILE_PX });
  const g = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!g) throw new Error('no 2d canvas');
  g.drawImage(bitmap, 0, 0, TILE_PX, TILE_PX);
  bitmap.close?.();
  return decodeTerrarium(g.getImageData(0, 0, TILE_PX, TILE_PX).data);
};

interface Tile {
  state: 'loading' | 'ready' | 'failed';
  data?: Int16Array;
  used: number;
  failures: number;
  retryAt: number;
}

export interface TerrainGrid {
  /** (TERRAIN_GRID + 1)^2 heights in metres, row-major from the north-west corner of the map tile. */
  heights: Float32Array;
  /** Elevation level the heights came from. */
  level: number;
}

export interface Terrain {
  /** Elevation level a map tile would be draped from right now, or -1 when nothing is loaded for it yet. Starts the load of the level it wants. */
  levelFor(z: number, x: number, y: number): number;
  /** Heights for a map tile from the best loaded elevation level, or null when none is loaded. */
  grid(z: number, x: number, y: number): TerrainGrid | null;
  /** Metres above sea level from the finest loaded tile at this place; 0 where nothing is loaded. Never starts a load. */
  heightAt(lon: number, lat: number): number;
  /** Called after an elevation tile arrives. */
  onChange(cb: () => void): () => void;
  /** Counts up with every tile that arrives, so callers can tell whether heights they cached are stale. */
  revision(): number;
  dispose(): void;
}

const keyOf = (z: number, x: number, y: number): number => (z * 8192 + y) * 8192 + x;

export function createTerrain(load: ElevationLoadFn = defaultLoad, now: () => number = Date.now): Terrain {
  const tiles = new Map<number, Tile>();
  const subs = new Set<() => void>();
  let tick = 0;
  let rev = 0;
  let finest = -1;
  let disposed = false;

  function request(z: number, x: number, y: number): void {
    const k = keyOf(z, x, y);
    const t = tiles.get(k);
    if (t && (t.state !== 'failed' || now() < t.retryAt)) return;
    const tile: Tile = t ?? { state: 'loading', used: ++tick, failures: 0, retryAt: 0 };
    tile.state = 'loading';
    tiles.set(k, tile);
    load(TERRAIN_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y))).then(
      (data) => {
        if (disposed || tiles.get(k) !== tile) return;
        tile.state = 'ready';
        tile.data = data;
        tile.failures = 0;
        finest = Math.max(finest, z);
        rev++;
        evict();
        for (const cb of [...subs]) cb();
      },
      () => {
        tile.state = 'failed';
        tile.failures++;
        tile.retryAt = now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (tile.failures - 1));
      },
    );
  }

  function evict(): void {
    if (tiles.size <= MAX_TILES) return;
    const old = [...tiles].filter(([, t]) => t.state !== 'loading').sort((a, b) => a[1].used - b[1].used);
    for (const [k] of old) {
      if (tiles.size <= MAX_TILES) break;
      tiles.delete(k);
    }
  }

  const wantedLevel = (z: number): number => Math.max(0, Math.min(TERRAIN_MAX_ZOOM, z - TERRAIN_LEVEL_OFFSET));

  /** The finest loaded elevation tile at or above `level` that contains map tile (z, x, y). */
  function best(z: number, x: number, y: number, level: number): { level: number; tile: Tile } | null {
    for (let l = level; l >= 0; l--) {
      const t = tiles.get(keyOf(l, x >> (z - l), y >> (z - l)));
      if (t?.state === 'ready') {
        t.used = ++tick;
        return { level: l, tile: t };
      }
    }
    return null;
  }

  /** Bilinear sample at pixel coordinates (centre of pixel 0 is 0.5), clamped at the tile edge. */
  function sample(data: Int16Array, px: number, py: number): number {
    const fx = Math.max(0, Math.min(TILE_PX - 1, px - 0.5));
    const fy = Math.max(0, Math.min(TILE_PX - 1, py - 0.5));
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(TILE_PX - 1, x0 + 1);
    const y1 = Math.min(TILE_PX - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const a = data[y0 * TILE_PX + x0]! * (1 - tx) + data[y0 * TILE_PX + x1]! * tx;
    const b = data[y1 * TILE_PX + x0]! * (1 - tx) + data[y1 * TILE_PX + x1]! * tx;
    return a * (1 - ty) + b * ty;
  }

  return {
    levelFor(z, x, y) {
      const wx = wrapTileX(z, x);
      const want = wantedLevel(z);
      request(want, wx >> (z - want), y >> (z - want));
      return best(z, wx, y, want)?.level ?? -1;
    },
    grid(z, x, y) {
      const wx = wrapTileX(z, x);
      const found = best(z, wx, y, wantedLevel(z));
      if (!found) return null;
      const shift = z - found.level;
      const span = TILE_PX / 2 ** shift;
      const ox = (wx - ((wx >> shift) << shift)) * span;
      const oy = (y - ((y >> shift) << shift)) * span;
      const n = TERRAIN_GRID;
      const heights = new Float32Array((n + 1) * (n + 1));
      for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) heights[j * (n + 1) + i] = sample(found.tile.data!, ox + (i / n) * span, oy + (j / n) * span);
      }
      return { heights, level: found.level };
    },
    heightAt(lon, lat) {
      for (let l = finest; l >= 0; l--) {
        const p = lonLatToTile(lon, lat, l);
        const size = 2 ** l;
        if (p.y < 0 || p.y >= size) return 0;
        const tx = wrapTileX(l, Math.floor(p.x));
        const ty = Math.floor(p.y);
        const t = tiles.get(keyOf(l, tx, ty));
        if (t?.state === 'ready') return sample(t.data!, (p.x - Math.floor(p.x)) * TILE_PX, (p.y - ty) * TILE_PX);
      }
      return 0;
    },
    onChange(cb) {
      subs.add(cb);
      return () => void subs.delete(cb);
    },
    revision: () => rev,
    dispose() {
      disposed = true;
      tiles.clear();
      subs.clear();
    },
  };
}

/**
 * Geometry of one draped map tile in the unit square (x, y in -0.5..0.5, north up), z in world metres before
 * exaggeration: metres over cos(latitude), the same vertical scale as `altitudeToZ`. A skirt drops from the
 * border to sea level so neighbouring tiles from different elevation levels do not show a gap.
 */
export function terrainTileArrays(z: number, y: number, heights: Float32Array): { position: Float32Array; uv: Float32Array; index: Uint16Array | Uint32Array } {
  const n = TERRAIN_GRID;
  const side = n + 1;
  const bounds = tileBoundsMercator(z, 0, y);
  const border: number[] = [];
  for (let i = 0; i < n; i++) border.push(i); // north, west to east
  for (let j = 0; j < n; j++) border.push(j * side + n); // east, north to south
  for (let i = n; i > 0; i--) border.push(n * side + i); // south, east to west
  for (let j = n; j > 0; j--) border.push(j * side); // west, south to north
  const count = side * side + border.length;
  const position = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  for (let j = 0; j <= n; j++) {
    const lat = mercatorToLonLat(0, bounds.maxY + (bounds.minY - bounds.maxY) * (j / n))[1];
    const k = 1 / Math.cos((lat * Math.PI) / 180);
    for (let i = 0; i <= n; i++) {
      const v = j * side + i;
      position[v * 3] = i / n - 0.5;
      position[v * 3 + 1] = 0.5 - j / n;
      position[v * 3 + 2] = heights[v]! * k;
      uv[v * 2] = i / n;
      uv[v * 2 + 1] = 1 - j / n;
    }
  }
  border.forEach((v, b) => {
    const s = side * side + b;
    position[s * 3] = position[v * 3]!;
    position[s * 3 + 1] = position[v * 3 + 1]!;
    position[s * 3 + 2] = 0;
    uv[s * 2] = uv[v * 2]!;
    uv[s * 2 + 1] = uv[v * 2 + 1]!;
  });
  const index = new Uint16Array(n * n * 6 + border.length * 6);
  let o = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * side + i;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      index.set([a, c, b, b, c, d], o);
      o += 6;
    }
  }
  for (let b = 0; b < border.length; b++) {
    const a = border[b]!;
    const a2 = border[(b + 1) % border.length]!;
    const s = side * side + b;
    const s2 = side * side + ((b + 1) % border.length);
    index.set([a, a2, s, a2, s2, s], o);
    o += 6;
  }
  return { position, uv, index };
}

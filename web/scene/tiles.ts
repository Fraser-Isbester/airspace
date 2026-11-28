/**
 * Raster tile quadtree selection. Owner: W6. Pure functions, no three.js, so the snapshot test is cheap.
 */
import { lonLatToTile, tileBoundsMercator, wrapTileX } from './projection';
import type { ViewState, Viewport } from '../types';

export interface TileCoord {
  z: number;
  /** May be negative or >= 2^z for the unwrapped longitude range; use `wrapTileX` (shared/mercator.ts) for the URL. */
  x: number;
  y: number;
}

export const MAX_TILES = 48;

/**
 * Tiles covering `viewport` at the level chosen for `view.zoom` (nearest level), clamped to the raster's
 * [minZoom, maxZoom] levels (`LayerDef.raster`; below minZoom: none; above maxZoom: over-zoom the max level).
 * Sorted centre first. Capped to MAX_TILES: coarser levels are used before tiles are dropped.
 */
export function selectTiles(view: ViewState, viewport: Viewport, levels: { minZoom: number; maxZoom: number }): TileCoord[] {
  const wanted = Math.max(0, Math.round(view.zoom));
  if (wanted < levels.minZoom) return [];
  const centre = (z: number) => lonLatToTile(view.lon, view.lat, z);
  for (let z = Math.min(wanted, levels.maxZoom); z >= levels.minZoom; z--) {
    const tiles = cover(viewport, z);
    if (tiles.length <= MAX_TILES || z === levels.minZoom) {
      const c = centre(z);
      const d = (t: TileCoord) => (t.x + 0.5 - c.x) ** 2 + (t.y + 0.5 - c.y) ** 2;
      tiles.sort((a, b) => d(a) - d(b) || a.y - b.y || a.x - b.x);
      return tiles.slice(0, MAX_TILES);
    }
  }
  return [];
}

function cover(vp: Viewport, z: number): TileCoord[] {
  const n = 2 ** z;
  const nw = lonLatToTile(vp.west, vp.north, z);
  const se = lonLatToTile(vp.east, vp.south, z);
  const x0 = Math.floor(nw.x);
  const x1 = Math.max(x0, Math.ceil(se.x) - 1);
  const y0 = Math.max(0, Math.floor(nw.y));
  const y1 = Math.min(n - 1, Math.max(Math.floor(nw.y), Math.ceil(se.y) - 1));
  const out: TileCoord[] = [];
  if (x1 - x0 > 4 * n) return out;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push({ z, x, y });
  return out;
}

/**
 * Fills a manifest url template: {z} {x} {y} ({x} wrapped) and {bbox} (EPSG:3857 minx,miny,maxx,maxy
 * of the tile via `tileBoundsMercator`, for the WMS radar).
 */
export function tileUrl(template: string, tile: TileCoord): string {
  return template
    .replace(/\{z\}/g, String(tile.z))
    .replace(/\{x\}/g, String(wrapTileX(tile.z, tile.x)))
    .replace(/\{y\}/g, String(tile.y))
    .replace(/\{bbox\}/g, () => {
      // Bounds of the wrapped tile: the service only knows -180..180.
      const b = tileBoundsMercator(tile.z, wrapTileX(tile.z, tile.x), tile.y);
      return [b.minX, b.minY, b.maxX, b.maxY].map((v) => Number(v.toFixed(3))).join(',');
    });
}

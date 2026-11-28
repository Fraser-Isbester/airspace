/**
 * Zoom windows. Complete (W0).
 *
 * `minZoom`/`maxZoom` on LayerDef and PieceRef form a half-open window
 * [minZoom, maxZoom) of the fractional Web Mercator zoom. That is what makes the
 * obstacle tiers (`maxZoom: 7` / `minZoom: 7`, `maxZoom: 10` / `minZoom: 10`)
 * meet with exactly one tier active at every zoom.
 *
 * `LayerDef.raster.minZoom/maxZoom` are different: they are the inclusive tile
 * levels the service publishes (z in the url). Below `raster.minZoom` the layer
 * draws nothing; above `raster.maxZoom` tiles of level `maxZoom` are over-zoomed.
 */
export interface ZoomWindow {
  minZoom?: number;
  maxZoom?: number;
}

export function inZoomWindow(zoom: number, w: ZoomWindow): boolean {
  return (w.minZoom === undefined || zoom >= w.minZoom) && (w.maxZoom === undefined || zoom < w.maxZoom);
}

/** A piece is requested only when both its layer's window and its own window contain the zoom. */
export function pieceActiveAtZoom(zoom: number, layer: ZoomWindow, piece: ZoomWindow): boolean {
  return inZoomWindow(zoom, layer) && inZoomWindow(zoom, piece);
}

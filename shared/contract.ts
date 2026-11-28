/**
 * Frozen wire contract between the Worker and the browser (PLAN.md section 5).
 * Packages never edit this file; a needed change is reported back to W0/W11.
 *
 * Conventions used everywhere:
 * - Coordinates are WGS84 [lon, lat] with longitude unwrapped per D9:
 *   `lon > 20 ? lon - 360 : lon` (see shared/geo.ts `unwrapLon`).
 * - "zoom" is the fractional Web Mercator zoom level (the z of z/x/y tiles).
 * - Altitudes are feet. `Limit.ft` is the numeric value in feet, `raw` is the
 *   upstream text so the detail panel can show the true limit.
 */
import type {
  Feature as GeoJSONFeature,
  Geometry,
  LineString,
  MultiLineString,
  MultiPolygon,
  Point,
  Polygon,
} from 'geojson';

export type LayerKind = 'volume' | 'outline' | 'line' | 'point' | 'raster';

/** GET /api/manifest */
export interface Manifest {
  generatedAt: string;
  groups: { id: string; title: string; layers: LayerDef[] }[];
}

export interface LayerDef {
  id: string; // "class-b"
  title: string;
  kind: LayerKind;
  defaultOn: boolean;
  minZoom?: number;
  maxZoom?: number;
  pieces: PieceRef[];
  raster?: { urlTemplate: string; minZoom: number; maxZoom: number; attribution: string };
  style: { color: string; opacity: number; dashed?: boolean };
  source: { publisher: string; name: string; url: string; cadence: string };
  /** false when a required secret is absent (NOTAMs). The client shows the layer as unavailable. */
  enabled: boolean;
}

export interface PieceRef {
  role: 'geometry' | 'enrich' | 'detail';
  /** "class/b", or a template: "obstacles/200/{lat}/{lon}", "tfr/detail/{key}" */
  id: string;
  /** Set for tiled templates; {lat},{lon} are the tile's SW corner, snapped to a multiple of tileDeg. */
  tileDeg?: number;
  /** Zoom window, half-open: the piece is used for zoom in [minZoom, maxZoom). See shared/zoom.ts. */
  minZoom?: number;
  maxZoom?: number;
  /**
   * Props field shared with the geometry piece ("ident", "notamId"). Only on enrich pieces.
   * For SUA the two sides are compared through `suaJoinKey(props.ident ?? props.name)` (shared/keys.ts).
   */
  joinKey?: string;
}

/** GET /api/pieces/<id> (wildcard route, ids contain slashes). 200 body. */
export interface PieceBody {
  piece: string;
  version: string;
  fetchedAt: string;
  /** Reason, when the piece is incomplete. */
  partial?: string;
  /** GeoJSON features (geometry may be null), lon/lat WGS84, lon unwrapped per D9. */
  features: Feature[];
}

export type FeatureGeometry = Point | LineString | MultiLineString | Polygon | MultiPolygon;
export type Feature = GeoJSONFeature<FeatureGeometry | null, Props>;
export type { Geometry };

export interface Props {
  /** Stable and unique within the piece: `<pieceId>#<source key>`, e.g. "class/b#88". */
  id: string;
  /** LayerDef.id of the layer this feature belongs to ("class-b"). See shared/layers.ts `layerIdForPiece`. */
  layer: string;
  ident?: string;
  name?: string;
  /** Source type code, e.g. "CLASS_B", "MOA", "ADIZ", "SECURITY". */
  type?: string;
  /** FAA NOTAM id as listed on tfr.faa.gov, e.g. "6/9880". Join key for TFRs. */
  notamId?: string;
  /** Ground level used for AGL limits (D12). Absent from Worker output; the data client fills it. */
  groundFt?: number;
  lower?: Limit;
  upper?: Limit;
  times?: { text?: string; start?: string; end?: string }; // ISO UTC
  /** Layer-specific extras. Keys are documented per layer in worker/normalize/*.ts. */
  attrs?: Record<string, string | number>;
}

export interface Limit {
  ft: number | null;
  ref: 'MSL' | 'AGL' | 'SFC' | 'STD' | 'UNL';
  /** Upstream text, e.g. "1200 FT SFC". */
  raw: string;
}

/**
 * Class E with no upper limit is drawn up to this value. Applied by renderers
 * only; the data keeps `{ ft: null, ref: 'UNL' }` so the detail panel stays true.
 */
export const CLASS_E_DRAW_CAP_FT = 17999;

/** 202 body: the piece is queued or loading. */
export interface PieceLoadingBody {
  status: 'loading';
  retryAfterMs: number;
}
/** 503 body: the last load failed and a backoff is running. */
export interface PieceFailedBody {
  status: 'failed';
  /** Epoch ms when the Worker will next try. */
  retryAtMs: number;
  retryAfterMs: number;
  reason?: string;
}
export type PieceStatusBody = PieceLoadingBody | PieceFailedBody;

/** Response headers on GET /api/pieces/<id> */
export const HEADER_VERSION = 'X-Airspace-Version';
export const HEADER_FETCHED_AT = 'X-Airspace-Fetched-At';
export const HEADER_STALE = 'X-Airspace-Stale'; // "1" when a reload is running or failed

/** Base path the whole app lives under. */
export const BASE_PATH = '/labs/airspace';
export const API_PREFIX = `${BASE_PATH}/api`;
export const PIECES_PREFIX = `${API_PREFIX}/pieces/`;

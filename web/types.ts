/**
 * Interfaces between the web packages. Complete (W0); W6-W11 never edit this file,
 * a needed change is reported back. Each package implements its side and codes
 * against the other sides only through these types, so tests can use fakes.
 *
 *   W6  scene/*, layers/raster.ts   implements SceneFactory, LayerRendererFactory (raster)
 *   W7  layers/volumes.ts           implements LayerRendererFactory (kind "volume")
 *   W8  layers/lines.ts, points.ts  implements LayerRendererFactory (kinds "line"/"outline", "point")
 *   W9  data/client.ts              implements DataClientFactory
 *   W10 ui/*                        implements the Ui mount functions
 *   W11 app.ts, main.ts             wires them
 */
import type { Terrain } from './scene/terrain';
import type * as THREE from 'three';
import type { Feature as GeoJSONFeature } from 'geojson';
import type { FeatureGeometry, LayerDef, LayerKind, Manifest, Props } from '../shared/contract';
import type { WorldFrame } from '../shared/mercator';
import type { TimeWindow } from '../shared/time';

export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------------------------
// Joined data (D13): what the data client emits and renderers/UI consume.
// ---------------------------------------------------------------------------------------------

export interface JoinedProps extends Props {
  /**
   * Schedule windows (ISO UTC) joined from `sua/schedule` (SUA: by `suaJoinKey`; TFR: by `notamId`).
   * A SUA has several rows, so several windows. Absent: no schedule known (static SUA draws always).
   * On the `tfr` and `sua-scheduled` layers the time bar FILTERS by these (see `TIME_FILTERED_LAYERS`);
   * on static SUA layers renderers only HIGHLIGHT "active now".
   */
  windows?: TimeWindow[];
  /** Attributes of the matching row from each enrich piece, keyed by piece id: `{ "nasr/apt": { towered: 1, ... } }`. */
  enriched?: Record<string, Record<string, string | number>>;
  /** True when this feature came from `tfr/detail/<id>` and replaced the index outline. */
  fromDetail?: boolean;
  /** Provenance for the detail panel's source line and data date. */
  source: { pieceId: string; version: string; fetchedAt: string; partial?: string };
}

export type JoinedFeature = Omit<GeoJSONFeature<FeatureGeometry | null, JoinedProps>, 'properties'> & {
  properties: JoinedProps;
};

/**
 * Everything a renderer needs for one layer. `groundFt` is already filled in each feature's props (D12).
 * `revision` increases whenever `features` changes; renderers rebuild only when it does.
 */
export interface LayerData {
  layerId: string;
  revision: number;
  features: JoinedFeature[];
}

/** The time bar filters these layers by `windows`/`times`; every other layer ignores the time. */
export const TIME_FILTERED_LAYERS: readonly string[] = ['tfr', 'sua-scheduled'];

/** Which renderer module draws a layer kind. W11 maps these to factories in app.ts. */
export const RENDERER_FOR_KIND: Record<LayerKind, 'volumes' | 'lines' | 'points' | 'raster'> = {
  volume: 'volumes',
  outline: 'lines',
  line: 'lines',
  point: 'points',
  raster: 'raster',
};

// ---------------------------------------------------------------------------------------------
// View, settings, scene.
// ---------------------------------------------------------------------------------------------

export interface ViewState {
  /** Map centre, lon unwrapped (D9). */
  lon: number;
  lat: number;
  /** Fractional Web Mercator zoom: the z of z/x/y tiles. */
  zoom: number;
  /** Degrees clockwise from north. */
  bearingDeg: number;
  /** 0 = straight down (2D), up to about 75. */
  pitchDeg: number;
}

/** What is visible, as a lon/lat box (lon unwrapped) plus canvas size. Drives tile-piece selection and LOD. */
export interface Viewport {
  west: number;
  south: number;
  east: number;
  north: number;
  zoom: number;
  widthPx: number;
  heightPx: number;
  /** The point the camera looks at. With pitch this is not the middle of the box, which reaches to the horizon. */
  centerLon?: number;
  centerLat?: number;
}

export interface SceneSettings {
  /** 1 to 50, default 15. */
  exaggeration: number;
  /** Volumes entirely outside [minFt, maxFt] (MSL, via `drawRange`) are hidden. */
  altitudeFilter: { minFt: number; maxFt: number };
  /** Epoch ms the time bar points at (now .. now + 24 h). */
  timeMs: number;
  mode: '2d' | '3d';
  /** Drape the base map over ground elevation (3D only). Off by default. */
  terrain?: boolean;
  /** Draw for a light page. Follows the theme picked on another tool's site, else the system; never stored in the URL. */
  light?: boolean;
}

/** Terrain is drawn only in 3D. */
export const terrainActive = (s: SceneSettings): boolean => !!s.terrain && s.mode === '3d';

export const DEFAULT_ALTITUDE_FILTER = { minFt: 0, maxFt: 60000 } as const;

/** Handed to every renderer on `attach`. Implemented by W6; tests fake it. */
export interface SceneContext {
  /** Origin shift for world coordinates: `toWorld(ctx.frame, lon, lat)` from shared/mercator.ts. */
  readonly frame: WorldFrame;
  readonly camera: THREE.Camera;
  /** Canvas size in px, for fat lines (`Line2` needs it). */
  readonly resolution: THREE.Vector2;
  settings(): SceneSettings;
  view(): ViewState;
  viewport(): Viewport;
  /** Ground elevation for the optional terrain. Absent in tests that fake the context. */
  readonly terrain?: Terrain;
  /** Ask for a redraw after the renderer changed something outside an event the scene already knows about. */
  requestRender(): void;
}

export interface PickHit {
  layerId: string;
  feature: JoinedFeature;
  /** Distance along the ray in world metres; hits are sorted nearest first. */
  distance: number;
  /** Where the ray met the feature. */
  point?: { lon: number; lat: number; altFt: number };
}

/** Called with every hit under the cursor across all layers, nearest first (overlapping volumes list all). */
export type PickCallback = (hits: PickHit[], at: { clientX: number; clientY: number }) => void;

/**
 * One renderer instance per enabled layer. It owns `object` (a Group the scene adds with a render
 * order by layer group) and everything under it. It never touches the DOM, the store or the network.
 */
export interface LayerRenderer {
  readonly layerId: string;
  readonly object: THREE.Object3D;
  /** Once, before the first `setData`. */
  attach(ctx: SceneContext): void;
  /** Replaces the layer's data. Called again whenever `revision` changes (tiles arrive, enrichment joins). */
  setData(data: LayerData): void;
  setVisible(visible: boolean): void;
  /** 0-1, multiplied into the layer style opacity. */
  setOpacity(opacity: number): void;
  /** Camera moved: LOD switches, label collision. Cheap when nothing changes. */
  onViewChange?(view: ViewState, viewport: Viewport): void;
  /** Exaggeration, altitude filter, time or mode changed. */
  onSettingsChange?(settings: SceneSettings, previous: SceneSettings): void;
  /** The clicked features changed (all layers' hits). Only renderers that draw something for a selection implement it. */
  setSelection?(hits: readonly PickHit[]): void;
  /** Features under the ray, nearest first; [] when hidden. */
  pick(ray: THREE.Ray): PickHit[];
  dispose(): void;
}

export type LayerRendererFactory = (def: LayerDef) => LayerRenderer;

export interface SceneController {
  readonly ctx: SceneContext;
  /** `order` is the layer's position in manifest order; later draws on top. */
  addRenderer(renderer: LayerRenderer, order: number): void;
  removeRenderer(layerId: string): void;
  onPick(cb: PickCallback): Unsubscribe;
  onViewChange(cb: (view: ViewState, viewport: Viewport) => void): Unsubscribe;
  setView(view: Partial<ViewState>, animate?: boolean): void;
  setSettings(patch: Partial<SceneSettings>): void;
  dispose(): void;
}

export interface SceneOptions {
  initialView?: Partial<ViewState>;
  settings: SceneSettings;
}
export type SceneFactory = (container: HTMLElement, options: SceneOptions) => SceneController;

// ---------------------------------------------------------------------------------------------
// Data client (W9).
// ---------------------------------------------------------------------------------------------

export type PieceState = 'loading' | 'ready' | 'failed';
export interface PieceStatusInfo {
  pieceId: string;
  state: PieceState;
  version?: string;
  fetchedAt?: string;
  /** X-Airspace-Stale was set on the last 200. */
  stale?: boolean;
  /** PieceBody.partial. */
  partial?: string;
  retryAtMs?: number;
}

/** What the layer panel shows. 'zoom-in' means a tiled layer would need more than 24 tiles. */
export type LayerLoadState =
  | 'off'
  | 'idle'
  | 'loading'
  | 'partial'
  | 'ready'
  | 'stale'
  | 'failed'
  | 'unavailable'
  | 'zoom-in';

export interface LayerStatus {
  layerId: string;
  state: LayerLoadState;
  /** ISO date the shown data is from (newest geometry piece `fetchedAt`), for the attribution line. */
  dataDate?: string;
  featureCount: number;
  pieces: PieceStatusInfo[];
  message?: string;
}

export interface DataEvents {
  manifest: Manifest;
  status: LayerStatus;
  data: LayerData;
}

export interface DataClientOptions {
  /** Default `API_PREFIX` ("/labs/airspace/api"). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Injected so tests do not wait in real time. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  now?: () => number;
  /** Tiles per layer before the client answers 'zoom-in'. Default 24. */
  maxTilesPerLayer?: number;
}

export interface DataClient {
  /** Fetches the manifest. Layers with `enabled: false` report 'unavailable'. */
  init(): Promise<Manifest>;
  manifest(): Manifest | null;
  /** Enabling starts loading its pieces for the current viewport; disabling stops polling (data stays cached). */
  setLayerEnabled(layerId: string, enabled: boolean): void;
  /** Drives tile-piece selection and zoom windows. */
  setViewport(viewport: Viewport): void;
  data(layerId: string): LayerData;
  status(layerId: string): LayerStatus;
  /** Loads `tfr/detail/<notamId>`; its features replace the index outline in the `tfr` layer's data. */
  loadTfrDetail(notamId: string): Promise<void>;
  on<K extends keyof DataEvents>(event: K, cb: (payload: DataEvents[K]) => void): Unsubscribe;
  dispose(): void;
}

export type DataClientFactory = (options?: DataClientOptions) => DataClient;

// ---------------------------------------------------------------------------------------------
// App state shared by UI, scene wiring and data wiring (web/state.ts implements the store).
// ---------------------------------------------------------------------------------------------

export interface LayerUiState {
  enabled: boolean;
  /** 0-1. */
  opacity: number;
}

export interface AppState {
  /** By LayerDef.id. A layer missing here uses the manifest defaults (`defaultOn`, style opacity). */
  layers: Record<string, LayerUiState>;
  settings: SceneSettings;
  /** Hits of the last click, nearest first; [] when nothing is selected. */
  selection: PickHit[];
  aboutOpen: boolean;
}

export interface AppStore {
  get(): AppState;
  set(patch: Partial<AppState>): void;
  setLayer(layerId: string, patch: Partial<LayerUiState>): void;
  setSettings(patch: Partial<SceneSettings>): void;
  subscribe(cb: (state: AppState, previous: AppState) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------------------------
// UI modules (W10). Each mounts into a root element it owns and returns its teardown.
// ---------------------------------------------------------------------------------------------

export interface UiDeps {
  store: AppStore;
  data: DataClient;
  /** Only what the UI needs: picking and camera moves. */
  scene: Pick<SceneController, 'onPick' | 'setView'> & Partial<Pick<SceneController, 'onViewChange'>>;
}
export type UiMount = (root: HTMLElement, deps: UiDeps) => Unsubscribe;

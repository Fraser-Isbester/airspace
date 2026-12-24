/**
 * Scene core: renderer, camera, controls, picking dispatch, URL hash. Owner: W6.
 *
 * Implements `SceneFactory` (web/types.ts): map-style controls (drag pan, wheel zoom to cursor, right-drag tilt and
 * rotate; on touch: pinch to zoom, twist to turn, two fingers up or down to tilt, double tap to zoom in), 2D/3D switch, a render loop that draws only when something
 * changed (`requestRender`), `SceneContext` for renderers, and click picking: cast a ray, call every
 * renderer's `pick`, merge hits nearest first, call the `onPick` callbacks. Degrades to a no-op
 * renderer (state, callbacks and picking still work) when WebGL is unavailable (jsdom).
 *
 * The camera math is pure (`cameraPose`, `groundAt`, `viewportOf`, ...) so it is tested without a GL context.
 */
import * as THREE from 'three';
import { altitudeToZ, createFrame, fromWorld, FT_TO_M, toWorld, WORLD_HALF_M, type WorldFrame } from './projection';
import { createTerrain } from './terrain';
import { PAPER } from '../ink';
import type {
  LayerRenderer,
  PickCallback,
  PickHit,
  SceneContext,
  SceneController,
  SceneFactory,
  SceneSettings,
  ViewState,
  Viewport,
} from '../types';
import { terrainActive } from '../types';

export const FOV_DEG = 45;
export const MIN_ZOOM = 2;
export const MAX_ZOOM = 18;
export const MAX_PITCH_DEG = 75;
/** Unwrapped lon range the view centre may take (D9): Guam is about -216, the date line east of Alaska about +20 is the wrap point. */
export const MIN_LON = -270;
export const MAX_LON = 19.9;
export const DEFAULT_VIEW: ViewState = { lon: -98, lat: 39, zoom: 4, bearingDeg: 0, pitchDeg: 0 };
export const DEFAULT_3D_PITCH_DEG = 50;

const TAN_HALF_FOV = Math.tan((FOV_DEG * Math.PI) / 360);
const RAD = Math.PI / 180;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Clamp a view into the supported range; pitch is forced to 0 in 2D. */
export function clampView(v: ViewState, mode: SceneSettings['mode'] = '3d'): ViewState {
  return {
    lon: clamp(v.lon, MIN_LON, MAX_LON),
    lat: clamp(v.lat, -80, 80),
    zoom: clamp(v.zoom, MIN_ZOOM, MAX_ZOOM),
    bearingDeg: ((((v.bearingDeg + 180) % 360) + 360) % 360) - 180,
    pitchDeg: mode === '2d' ? 0 : clamp(v.pitchDeg, 0, MAX_PITCH_DEG),
  };
}

/** Mercator metres per CSS pixel at fractional zoom z (256 px tiles). */
export function metresPerPixel(zoom: number): number {
  return (2 * WORLD_HALF_M) / (256 * 2 ** zoom);
}

/** Distance from the camera to the look-at point so that tiles at level `zoom` draw 1:1. */
export function cameraDistance(zoom: number, heightPx: number): number {
  return (heightPx * metresPerPixel(zoom)) / 2 / TAN_HALF_FOV;
}

/** Inverse of `cameraDistance`: the zoom whose 1:1 distance is `distance`. */
export function zoomFromDistance(distance: number, heightPx: number): number {
  return Math.log2((heightPx * 2 * WORLD_HALF_M) / (256 * 2 * TAN_HALF_FOV * distance));
}

type V3 = [number, number, number];

export interface CameraPose {
  position: V3;
  target: V3;
  /** Unit vectors of the camera frame, world coordinates (x east, y north, z up). */
  forward: V3;
  right: V3;
  up: V3;
  distance: number;
  near: number;
  far: number;
}

const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Camera for a view, in the world frame. The look-at point is the ground under the screen centre: z = `groundZ`, 0 without terrain. */
export function cameraPose(view: ViewState, heightPx: number, frame: WorldFrame, groundZ = 0): CameraPose {
  const [tx, ty] = toWorld(frame, view.lon, view.lat);
  const d = cameraDistance(view.zoom, heightPx);
  const b = view.bearingDeg * RAD;
  const p = view.pitchDeg * RAD;
  const forward: V3 = [Math.sin(b) * Math.sin(p), Math.cos(b) * Math.sin(p), -Math.cos(p)];
  const right: V3 = [Math.cos(b), -Math.sin(b), 0];
  const up = cross(right, forward);
  return {
    position: [tx - forward[0] * d, ty - forward[1] * d, groundZ - forward[2] * d],
    target: [tx, ty, groundZ],
    forward,
    right,
    up,
    distance: d,
    near: d * 0.02,
    far: d * 60,
  };
}

/** Direction of the ray through pixel (px, py) (origin top-left) of a widthPx x heightPx canvas. */
export function rayDirection(pose: CameraPose, px: number, py: number, widthPx: number, heightPx: number): V3 {
  const nx = ((2 * px) / widthPx - 1) * TAN_HALF_FOV * (widthPx / heightPx);
  const ny = (1 - (2 * py) / heightPx) * TAN_HALF_FOV;
  const d: V3 = [0, 0, 0];
  for (let i = 0; i < 3; i++) d[i] = pose.forward[i] + pose.right[i] * nx + pose.up[i] * ny;
  return d;
}

/** World (x, y) where the ray through a pixel meets the ground, or null when it points at or above the horizon. */
export function groundAt(pose: CameraPose, px: number, py: number, widthPx: number, heightPx: number): [number, number] | null {
  const dir = rayDirection(pose, px, py, widthPx, heightPx);
  if (dir[2] >= -1e-6) return null;
  const t = (pose.target[2] - pose.position[2]) / dir[2];
  return [pose.position[0] + dir[0] * t, pose.position[1] + dir[1] * t];
}

/**
 * Lon/lat bounding box of what the canvas shows. Rays above the horizon, or hitting ground farther
 * than 12 camera distances, are cut at that range so a steep pitch still gives a finite box. The camera looks at
 * height `groundZ`; the box is where its sight lines meet the plane z = `planeZ`.
 */
export function viewportOf(view: ViewState, widthPx: number, heightPx: number, frame: WorldFrame, groundZ = 0, planeZ = groundZ): Viewport {
  const pose = cameraPose(view, heightPx, frame, groundZ);
  const maxRange = pose.distance * 12;
  const lons: number[] = [];
  const lats: number[] = [];
  const pts: [number, number][] = [
    [0, 0],
    [widthPx, 0],
    [0, heightPx],
    [widthPx, heightPx],
    [widthPx / 2, heightPx / 2],
  ];
  for (const [px, py] of pts) {
    const dir = rayDirection(pose, px, py, widthPx, heightPx);
    let x: number;
    let y: number;
    const t = dir[2] < -1e-6 ? (planeZ - pose.position[2]) / dir[2] : Infinity;
    if (t <= maxRange) {
      x = pose.position[0] + dir[0] * t;
      y = pose.position[1] + dir[1] * t;
    } else {
      const h = Math.hypot(dir[0], dir[1]) || 1;
      x = pose.position[0] + (dir[0] / h) * maxRange;
      y = pose.position[1] + (dir[1] / h) * maxRange;
    }
    const [lon, lat] = fromWorld(frame, x, y);
    lons.push(lon);
    lats.push(lat);
  }
  return {
    west: Math.min(...lons),
    east: Math.max(...lons),
    south: Math.max(-85, Math.min(...lats)),
    north: Math.min(85, Math.max(...lats)),
    zoom: view.zoom,
    widthPx,
    heightPx,
    centerLon: view.lon,
    centerLat: view.lat,
  };
}

/** Pan so the ground point grabbed at `from` (screen px) ends up under `to`; `view` is the view at drag start. */
export function panView(view: ViewState, frame: WorldFrame, w: number, h: number, from: [number, number], to: [number, number], groundZ = 0): ViewState {
  const pose = cameraPose(view, h, frame, groundZ);
  const g0 = groundAt(pose, from[0], from[1], w, h);
  const g1 = groundAt(pose, to[0], to[1], w, h);
  if (!g0 || !g1) return view;
  return moveCentre(view, frame, g0[0] - g1[0], g0[1] - g1[1]);
}

/** Change zoom keeping the ground under screen point `at` fixed (zoom to cursor). */
export function zoomAt(view: ViewState, frame: WorldFrame, w: number, h: number, at: [number, number], zoom: number, groundZ = 0): ViewState {
  const z = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const g0 = groundAt(cameraPose(view, h, frame, groundZ), at[0], at[1], w, h);
  const next = { ...view, zoom: z };
  const g1 = groundAt(cameraPose(next, h, frame, groundZ), at[0], at[1], w, h);
  if (!g0 || !g1) return next;
  return moveCentre(next, frame, g0[0] - g1[0], g0[1] - g1[1]);
}

/**
 * Two-finger gesture: zoom and turn about the fingers' midpoint, and move with it, so the ground that was under
 * the midpoint at the start (`mid0`) stays under it now (`mid`). `view` is the view when the second finger landed.
 * Turning the fingers clockwise turns the map clockwise, which lowers the bearing.
 */
export function twoFingerView(
  view: ViewState,
  frame: WorldFrame,
  w: number,
  h: number,
  mid0: [number, number],
  mid: [number, number],
  zoomDelta: number,
  turnDeg: number,
  groundZ = 0,
): ViewState {
  const next = { ...view, zoom: clamp(view.zoom + zoomDelta, MIN_ZOOM, MAX_ZOOM), bearingDeg: view.bearingDeg - turnDeg };
  const g0 = groundAt(cameraPose(view, h, frame, groundZ), mid0[0], mid0[1], w, h);
  const g1 = groundAt(cameraPose(next, h, frame, groundZ), mid[0], mid[1], w, h);
  if (!g0 || !g1) return next;
  return moveCentre(next, frame, g0[0] - g1[0], g0[1] - g1[1]);
}

function moveCentre(view: ViewState, frame: WorldFrame, dx: number, dy: number): ViewState {
  const [cx, cy] = toWorld(frame, view.lon, view.lat);
  const [lon, lat] = fromWorld(frame, cx + dx, cy + dy);
  return { ...view, lon, lat };
}

// ---------------------------------------------------------------------------------------------
// URL hash (PLAN section 6).
// ---------------------------------------------------------------------------------------------

/** The URL hash state: camera and enabled layers (PLAN section 6). Pure; W6 tests round trips. */
export interface HashState {
  view: Partial<ViewState>;
  /** Enabled layer ids; undefined means "use manifest defaults". */
  layers?: string[];
  settings?: Partial<Pick<SceneSettings, 'exaggeration' | 'mode' | 'terrain'>>;
}

const round = (n: number, dp: number): string => String(Number(n.toFixed(dp)));

/**
 * `#v=<lon>,<lat>,<zoom>,<bearing>,<pitch>&l=<id,id>&e=<exaggeration>&m=<2d|3d>&t=1` (`t=1`: terrain on).
 * Absent keys mean "not set"; `l=` (empty) means no layers.
 */
export function encodeHash(state: HashState): string {
  const parts: string[] = [];
  const v = state.view;
  if (v.lon !== undefined && v.lat !== undefined && v.zoom !== undefined) {
    parts.push(`v=${[round(v.lon, 4), round(v.lat, 4), round(v.zoom, 2), round(v.bearingDeg ?? 0, 1), round(v.pitchDeg ?? 0, 1)].join(',')}`);
  }
  if (state.layers) parts.push(`l=${state.layers.map(encodeURIComponent).join(',')}`);
  if (state.settings?.exaggeration !== undefined) parts.push(`e=${round(state.settings.exaggeration, 1)}`);
  if (state.settings?.mode) parts.push(`m=${state.settings.mode}`);
  if (state.settings?.terrain) parts.push('t=1');
  return parts.length ? `#${parts.join('&')}` : '';
}

/** Tolerant: unknown keys and malformed values are ignored, never thrown. */
export function decodeHash(hash: string): HashState {
  const out: HashState = { view: {} };
  const body = hash.replace(/^#/, '');
  for (const part of body.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (key === 'v') {
      const n = val.split(',').map((s) => (s.trim() === '' ? NaN : Number(s)));
      if (n.length >= 3 && n.slice(0, 3).every(Number.isFinite)) {
        out.view = { lon: n[0], lat: n[1], zoom: n[2] };
        if (Number.isFinite(n[3])) out.view.bearingDeg = n[3];
        if (Number.isFinite(n[4])) out.view.pitchDeg = n[4];
      }
    } else if (key === 'l') {
      out.layers = val === '' ? [] : val.split(',').map(safeDecode).filter(Boolean);
    } else if (key === 'e') {
      const e = Number(val);
      if (val !== '' && Number.isFinite(e)) out.settings = { ...out.settings, exaggeration: clamp(e, 1, 50) };
    } else if (key === 'm' && (val === '2d' || val === '3d')) {
      out.settings = { ...out.settings, mode: val };
    } else if (key === 't') {
      out.settings = { ...out.settings, terrain: val === '1' };
    }
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------------------------------------
// Controller.
// ---------------------------------------------------------------------------------------------

const hasWebGL = (): boolean => typeof WebGL2RenderingContext !== 'undefined' || typeof WebGLRenderingContext !== 'undefined';

export const createSceneController: SceneFactory = (container, options): SceneController => {
  const frame = createFrame();
  let settings: SceneSettings = { ...options.settings };
  // A fresh 3D load starts tilted; a straight-down view hides the prisms until the user right-drags.
  let view = clampView({ ...DEFAULT_VIEW, pitchDeg: settings.mode === '3d' ? DEFAULT_3D_PITCH_DEG : 0, ...options.initialView }, settings.mode);
  const resolution = new THREE.Vector2(1, 1);
  const camera = new THREE.PerspectiveCamera(FOV_DEG, 1, 1, 1e7);
  camera.up.set(0, 0, 1);
  const scene = new THREE.Scene();
  const entries = new Map<string, { renderer: LayerRenderer; group: THREE.Group }>();
  const pickCbs = new Set<PickCallback>();
  const viewCbs = new Set<(v: ViewState, vp: Viewport) => void>();
  let disposed = false;
  let dirty = true;
  let frameHandle = 0;
  let animation: { raf: number } | null = null;
  const terrain = createTerrain();
  /** World z of the ground under the view centre: the camera looks at it, so it never ends up inside a mountain. */
  let groundZ = 0;
  let groundRaf = 0;

  const canvasHost = document.createElement('div');
  canvasHost.style.cssText = 'position:absolute;inset:0;overflow:hidden;touch-action:none;';
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.appendChild(canvasHost);

  let gl: THREE.WebGLRenderer | null = null;
  if (hasWebGL()) {
    try {
      gl = new THREE.WebGLRenderer({ antialias: true, alpha: false });
      gl.setClearColor(settings.light ? PAPER.light : PAPER.dark, 1);
      gl.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      gl.domElement.style.cssText = 'display:block;width:100%;height:100%;';
      canvasHost.appendChild(gl.domElement);
    } catch {
      gl = null;
    }
  }

  const size = () => ({ w: Math.max(1, resolution.x), h: Math.max(1, resolution.y) });
  const currentViewport = (): Viewport => {
    const { w, h } = size();
    const high = viewportOf(view, w, h, frame, groundZ);
    if (groundZ <= 0) return high;
    // Over raised ground the view also takes in lower land that sight lines reach past the centre's height: cover down to sea level.
    const low = viewportOf(view, w, h, frame, groundZ, 0);
    return { ...high, west: Math.min(high.west, low.west), east: Math.max(high.east, low.east), south: Math.min(high.south, low.south), north: Math.max(high.north, low.north) };
  };

  const ctx: SceneContext = {
    frame,
    camera,
    resolution,
    settings: () => settings,
    view: () => view,
    viewport: currentViewport,
    terrain,
    requestRender,
  };

  function requestRender(): void {
    dirty = true;
    if (disposed || frameHandle || !gl) return;
    frameHandle = requestAnimationFrame(draw);
  }

  function syncCamera(): void {
    const { w, h } = size();
    const pose = cameraPose(view, h, frame, groundZ);
    camera.aspect = w / h;
    camera.near = pose.near;
    camera.far = pose.far;
    camera.up.set(...pose.up);
    camera.position.set(...pose.position);
    camera.lookAt(...pose.target);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
  }

  function notifyView(): void {
    const vp = currentViewport();
    for (const e of entries.values()) e.renderer.onViewChange?.(view, vp);
    for (const cb of [...viewCbs]) cb(view, vp);
  }

  function draw(): void {
    frameHandle = 0;
    if (disposed || !gl || !dirty) return;
    dirty = false;
    syncCamera();
    gl.render(scene, camera);
  }

  const groundTarget = (): number =>
    terrainActive(settings) ? altitudeToZ(terrain.heightAt(view.lon, view.lat) / FT_TO_M, view.lat, settings.exaggeration) : 0;

  /** Eases the camera's ground height toward the terrain under the centre, so panning over a ridge does not jerk the view. */
  function chaseGround(): void {
    if (disposed || groundRaf) return;
    const target = groundTarget();
    if (Math.abs(target - groundZ) < 1) return;
    if (typeof requestAnimationFrame !== 'function' || !gl) {
      groundZ = target;
      return;
    }
    groundRaf = requestAnimationFrame(() => {
      groundRaf = 0;
      const to = groundTarget();
      const d = to - groundZ;
      groundZ = Math.abs(d) < Math.max(1, cameraPose(view, size().h, frame).distance * 0.002) ? to : groundZ + d * 0.25;
      syncCamera();
      requestRender();
      chaseGround();
    });
  }
  const offTerrain = terrain.onChange(chaseGround);

  function applyView(next: ViewState): void {
    const v = clampView(next, settings.mode);
    if (v.lon === view.lon && v.lat === view.lat && v.zoom === view.zoom && v.bearingDeg === view.bearingDeg && v.pitchDeg === view.pitchDeg) return;
    view = v;
    syncCamera();
    notifyView();
    requestRender();
    chaseGround();
  }

  function resize(): void {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === resolution.x && h === resolution.y) return;
    resolution.set(w, h);
    gl?.setSize(w, h, false);
    syncCamera();
    notifyView();
    requestRender();
  }
  resize();
  let resizeObserver: ResizeObserver | null = null;
  const onWindowResize = () => resize();
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);
  } else {
    window.addEventListener('resize', onWindowResize);
  }
  syncCamera();

  // --- input -------------------------------------------------------------------------------
  const local = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = canvasHost.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  type Drag = { mode: 'pan' | 'rotate'; start: [number, number]; startView: ViewState; moved: number };
  /** Two fingers down. `kind` is decided once the fingers have moved enough to tell a tilt from a pinch or a turn. */
  type Touch2 = { startView: ViewState; a: [number, number]; b: [number, number]; kind: 'undecided' | 'tilt' | 'zoom'; turnFrom: number | null };
  const pointers = new Map<number, [number, number]>();
  let drag: Drag | null = null;
  let touch2: Touch2 | null = null;
  let lastTap: { t: number; at: [number, number] } | null = null;
  let tapTimer: ReturnType<typeof setTimeout> | undefined;
  const TILT_START_PX = 10;
  const TURN_START_DEG = 7;
  const DOUBLE_TAP_MS = 320;

  const mid = (a: [number, number], b: [number, number]): [number, number] => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const span = (a: [number, number], b: [number, number]): number => Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
  const angle = (a: [number, number], b: [number, number]): number => Math.atan2(b[1] - a[1], b[0] - a[0]) / RAD;
  const turn = (from: number, to: number): number => ((((to - from + 180) % 360) + 360) % 360) - 180;

  const onPointerDown = (e: PointerEvent) => {
    cancelAnimation();
    pointers.set(e.pointerId, local(e));
    try {
      canvasHost.setPointerCapture?.(e.pointerId);
    } catch {
      /* synthetic events have no active pointer */
    }
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()] as [[number, number], [number, number]];
      touch2 = { startView: view, a, b, kind: 'undecided', turnFrom: null };
      drag = null;
      return;
    }
    if (pointers.size > 2) return;
    const rotate = e.button === 2 || e.button === 1 || e.ctrlKey || e.shiftKey;
    drag = { mode: rotate ? 'rotate' : 'pan', start: local(e), startView: view, moved: 0 };
  };

  function moveTwo(g: Touch2, a: [number, number], b: [number, number]): void {
    const { w, h } = size();
    const dyA = a[1] - g.a[1];
    const dyB = b[1] - g.b[1];
    const stretch = Math.abs(span(a, b) - span(g.a, g.b));
    if (g.kind === 'undecided') {
      // Tilt: both fingers travel the same way up or down, side by side, without spreading. The two fingers report
      // one at a time, so a tilt that is still forming (one finger ahead of the other) is given a little room first.
      const moveA = span(a, g.a);
      const moveB = span(b, g.b);
      const vertical = (dy: number, move: number) => move < 3 || Math.abs(dy) > move * 0.83;
      const sideBySide = Math.abs(g.a[1] - g.b[1]) < Math.abs(g.a[0] - g.b[0]) * 1.2 + 24;
      const tiltish = settings.mode === '3d' && sideBySide && dyA * dyB >= 0 && vertical(dyA, moveA) && vertical(dyB, moveB) && stretch < 14;
      if (tiltish && Math.min(Math.abs(dyA), Math.abs(dyB)) > TILT_START_PX) g.kind = 'tilt';
      else if (tiltish && Math.max(moveA, moveB) < 30) return;
      else if (stretch > 8 || Math.abs(turn(angle(g.a, g.b), angle(a, b))) > 4 || span(mid(a, b), mid(g.a, g.b)) > 12) g.kind = 'zoom';
      else return;
    }
    if (g.kind === 'tilt') {
      applyView({ ...g.startView, pitchDeg: g.startView.pitchDeg - ((dyA + dyB) / 2) * 0.35 });
      return;
    }
    // A pinch always wobbles a few degrees: the map turns only after a deliberate twist, and from where the twist began.
    const twist = turn(angle(g.a, g.b), angle(a, b));
    if (g.turnFrom === null && Math.abs(twist) > TURN_START_DEG) g.turnFrom = Math.sign(twist) * TURN_START_DEG;
    const turnDeg = g.turnFrom === null ? 0 : twist - g.turnFrom;
    applyView(twoFingerView(g.startView, frame, w, h, mid(g.a, g.b), mid(a, b), Math.log2(span(a, b) / span(g.a, g.b)), turnDeg, groundZ));
  }

  const onPointerMove = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e);
    pointers.set(e.pointerId, p);
    const { w, h } = size();
    if (touch2 && pointers.size === 2) {
      const [a, b] = [...pointers.values()] as [[number, number], [number, number]];
      moveTwo(touch2, a, b);
      return;
    }
    if (!drag) return;
    drag.moved = Math.max(drag.moved, Math.hypot(p[0] - drag.start[0], p[1] - drag.start[1]));
    if (drag.mode === 'pan') {
      applyView(panView(drag.startView, frame, w, h, drag.start, p, groundZ));
    } else {
      applyView({
        ...drag.startView,
        bearingDeg: drag.startView.bearingDeg + (p[0] - drag.start[0]) * 0.4,
        pitchDeg: drag.startView.pitchDeg - (p[1] - drag.start[1]) * 0.3,
      });
    }
  };
  const onPointerUp = (e: PointerEvent) => {
    const wasClick = drag !== null && drag.moved < 6 && pointers.size === 1 && e.type === 'pointerup' && drag.mode === 'pan';
    pointers.delete(e.pointerId);
    if (touch2) {
      touch2 = null;
      // One finger is still down: it carries on as a pan from where it is, and its release is not a tap.
      const rest = [...pointers.values()][0];
      drag = pointers.size === 1 && rest ? { mode: 'pan', start: rest, startView: view, moved: Infinity } : null;
      return;
    }
    drag = null;
    if (!wasClick) return;
    const at = local(e);
    const t = performance.now();
    if (lastTap && t - lastTap.t < DOUBLE_TAP_MS && span(at, lastTap.at) < 30) {
      // Double tap or double click: zoom in on that spot.
      lastTap = null;
      clearTimeout(tapTimer);
      const { w, h } = size();
      animateTo(zoomAt(view, frame, w, h, at, view.zoom + 1, groundZ), 250);
      return;
    }
    lastTap = { t, at };
    const { clientX, clientY } = e;
    // A finger's tap waits a moment for a second one, so a double tap zooms without first opening what is under it.
    if (e.pointerType === 'touch') tapTimer = setTimeout(() => !disposed && pickAt(clientX, clientY), DOUBLE_TAP_MS);
    else pickAt(clientX, clientY);
  };
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    cancelAnimation();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const { w, h } = size();
    applyView(zoomAt(view, frame, w, h, local(e), view.zoom - e.deltaY * unit * 0.002, groundZ));
  };
  const onContextMenu = (e: Event) => e.preventDefault();
  canvasHost.addEventListener('pointerdown', onPointerDown);
  canvasHost.addEventListener('pointermove', onPointerMove);
  canvasHost.addEventListener('pointerup', onPointerUp);
  canvasHost.addEventListener('pointercancel', onPointerUp);
  canvasHost.addEventListener('wheel', onWheel, { passive: false });
  canvasHost.addEventListener('contextmenu', onContextMenu);

  // Keyboard: the map is the page's main function, so it is focusable and fully operable without a pointer.
  container.tabIndex = 0;
  container.setAttribute('role', 'application');
  container.setAttribute('aria-label', 'Airspace map. Arrow keys pan, plus and minus zoom, shift with arrow keys rotates and tilts, Enter selects at the centre.');
  const KEY_PAN_PX = 80;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const { w, h } = size();
    const centre: [number, number] = [w / 2, h / 2];
    const arrow: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const dir = arrow[e.key];
    if (dir) {
      cancelAnimation();
      if (e.shiftKey) {
        applyView({ ...view, bearingDeg: view.bearingDeg + dir[0] * 10, pitchDeg: view.pitchDeg - dir[1] * 5 });
      } else {
        applyView(panView(view, frame, w, h, centre, [centre[0] - dir[0] * KEY_PAN_PX, centre[1] - dir[1] * KEY_PAN_PX], groundZ));
      }
    } else if (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '_') {
      cancelAnimation();
      applyView(zoomAt(view, frame, w, h, centre, view.zoom + (e.key === '+' || e.key === '=' ? 0.5 : -0.5), groundZ));
    } else if (e.key === 'Enter') {
      const r = canvasHost.getBoundingClientRect();
      pickAt(r.left + w / 2, r.top + h / 2);
    } else return;
    e.preventDefault();
  };
  container.addEventListener('keydown', onKeyDown);

  // --- picking -----------------------------------------------------------------------------
  function pickRay(px: number, py: number): THREE.Ray {
    const { w, h } = size();
    const pose = cameraPose(view, h, frame, groundZ);
    const dir = rayDirection(pose, px, py, w, h);
    return new THREE.Ray(new THREE.Vector3(...pose.position), new THREE.Vector3(...dir).normalize());
  }
  function pickAt(clientX: number, clientY: number): void {
    const [px, py] = local({ clientX, clientY });
    const ray = pickRay(px, py);
    const hits: PickHit[] = [];
    for (const e of entries.values()) {
      if (!e.group.visible) continue;
      hits.push(...e.renderer.pick(ray));
    }
    hits.sort((a, b) => a.distance - b.distance);
    for (const cb of [...pickCbs]) cb(hits, { clientX, clientY });
  }

  // --- animation ---------------------------------------------------------------------------
  function cancelAnimation(): void {
    if (animation) cancelAnimationFrame(animation.raf);
    animation = null;
  }
  function animateTo(target: ViewState, ms = 500): void {
    cancelAnimation();
    const from = view;
    const t0 = performance.now();
    const anim = { raf: 0 };
    animation = anim;
    const step = (now: number) => {
      if (disposed || animation !== anim) return;
      const k = clamp((now - t0) / ms, 0, 1);
      const e = k * k * (3 - 2 * k);
      let dBearing = target.bearingDeg - from.bearingDeg;
      dBearing = ((((dBearing + 180) % 360) + 360) % 360) - 180;
      applyView({
        lon: from.lon + (target.lon - from.lon) * e,
        lat: from.lat + (target.lat - from.lat) * e,
        zoom: from.zoom + (target.zoom - from.zoom) * e,
        bearingDeg: from.bearingDeg + dBearing * e,
        pitchDeg: from.pitchDeg + (target.pitchDeg - from.pitchDeg) * e,
      });
      if (k < 1) anim.raf = requestAnimationFrame(step);
      else animation = null;
    };
    anim.raf = requestAnimationFrame(step);
  }

  // --- controller --------------------------------------------------------------------------
  return {
    ctx,
    addRenderer(renderer, order) {
      if (entries.has(renderer.layerId)) this.removeRenderer(renderer.layerId);
      const group = new THREE.Group();
      group.renderOrder = order;
      // three resets the group order at every nested Group, so the renderer's own root must carry it too.
      renderer.object.renderOrder = order;
      group.add(renderer.object);
      scene.add(group);
      entries.set(renderer.layerId, { renderer, group });
      renderer.attach(ctx);
      renderer.onViewChange?.(view, currentViewport());
      requestRender();
    },
    removeRenderer(layerId) {
      const e = entries.get(layerId);
      if (!e) return;
      entries.delete(layerId);
      scene.remove(e.group);
      e.renderer.dispose();
      requestRender();
    },
    onPick(cb) {
      pickCbs.add(cb);
      return () => void pickCbs.delete(cb);
    },
    onViewChange(cb) {
      viewCbs.add(cb);
      return () => void viewCbs.delete(cb);
    },
    setView(patch, animate = false) {
      const target = clampView({ ...view, ...patch }, settings.mode);
      if (animate) animateTo(target);
      else {
        cancelAnimation();
        applyView(target);
      }
    },
    setSettings(patch) {
      const previous = settings;
      settings = { ...settings, ...patch };
      if (settings.light !== previous.light) gl?.setClearColor(settings.light ? PAPER.light : PAPER.dark, 1);
      if (patch.mode && patch.mode !== previous.mode) {
        applyView({ ...view, pitchDeg: patch.mode === '2d' ? 0 : view.pitchDeg || DEFAULT_3D_PITCH_DEG });
      }
      for (const e of entries.values()) e.renderer.onSettingsChange?.(settings, previous);
      chaseGround();
      requestRender();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimation();
      if (frameHandle) cancelAnimationFrame(frameHandle);
      if (groundRaf) cancelAnimationFrame(groundRaf);
      clearTimeout(tapTimer);
      offTerrain();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      container.removeEventListener('keydown', onKeyDown);
      for (const id of [...entries.keys()]) this.removeRenderer(id);
      pickCbs.clear();
      viewCbs.clear();
      terrain.dispose();
      gl?.dispose();
      canvasHost.remove();
    },
  };
};

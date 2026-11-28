/**
 * Point renderer: airports, NAVAIDs, fixes, obstacles, parachute areas. Owner: W8.
 *
 * `LayerRendererFactory` for kind "point". All symbols of a layer are one instanced quad draw call whose
 * vertex shader keeps the symbol a constant size in pixels. Labels are sprites chosen by `layoutLabels`, a
 * pure greedy collision pass in screen space: candidates are ordered by (priority desc, text asc, id asc),
 * so the same view always yields the same labels. Null-geometry features never reach a renderer.
 */
import * as THREE from 'three';
import type { LayerDef } from '../../shared/contract';
import { altitudeToZ, fromWorld, toWorld } from '../../shared/mercator';
import type {
  JoinedFeature,
  LayerData,
  LayerRenderer,
  LayerRendererFactory,
  PickHit,
  SceneContext,
  SceneSettings,
  ViewState,
} from '../types';

// ---------------------------------------------------------------------------------------------
// Symbology (pure).
// ---------------------------------------------------------------------------------------------

export const SHAPES = { disc: 0, ring: 1, triangle: 2, diamond: 3, hexagon: 4, square: 5, cross: 6, plane: 7 } as const;
export type ShapeName = keyof typeof SHAPES;

export interface Symbol {
  shape: ShapeName;
  sizePx: number;
  /** Higher wins label collisions and is kept at lower zoom. */
  priority: number;
  label: string;
  /** Zoom from which the label may appear. */
  labelMinZoom: number;
  /** Zoom from which the symbol itself is drawn and pickable (default: always, within the layer's own window). */
  minZoom?: number;
  /** Degrees clockwise from north that the symbol points; absent = not rotated. */
  rotationDeg?: number;
}

function attr(f: JoinedFeature, key: string): string | number | undefined {
  return f.properties.attrs?.[key];
}

/** Symbol for a feature. Layer id picks the family; airports use the `nasr/apt` enrichment (towered or not). */
export function symbolFor(layerId: string, f: JoinedFeature): Symbol {
  const p = f.properties;
  const ident = p.ident ?? p.name ?? '';
  switch (layerId) {
    case 'airports': {
      const apt = p.enriched?.['nasr/apt'];
      const towered = Number(apt?.towered ?? 0) === 1;
      const priv = Number(attr(f, 'privateUse') ?? 0) === 1 || apt?.use === 'PR';
      const heli = typeof p.type === 'string' && /^H/i.test(p.type) && p.type !== 'AD';
      if (towered) return { shape: 'disc', sizePx: 10, priority: 100, label: ident, labelMinZoom: 6.5 };
      // 19k airports would be a white blob at national zoom: towered first, public next, the rest close in.
      return {
        shape: 'ring',
        sizePx: heli ? 7 : priv ? 6 : 9,
        priority: priv ? 10 : 50 + (Number(attr(f, 'iap') ?? 0) ? 5 : 0),
        label: ident,
        labelMinZoom: priv ? 12 : 9.5,
        minZoom: heli || priv ? 10.5 : 7,
      };
    }
    case 'navaids': {
      const t = String(p.type ?? attr(f, 'class') ?? '').toUpperCase();
      if (t.includes('NDB')) return { shape: 'cross', sizePx: 9, priority: 40, label: ident, labelMinZoom: 8, minZoom: 7 };
      if (t.includes('DME') && !t.includes('VOR')) return { shape: 'square', sizePx: 8, priority: 30, label: ident, labelMinZoom: 9, minZoom: 8 };
      return { shape: 'hexagon', sizePx: 11, priority: t.includes('TAC') ? 70 : 60, label: ident, labelMinZoom: 7 };
    }
    case 'fixes':
      return { shape: 'triangle', sizePx: 7, priority: 20, label: ident, labelMinZoom: 10 };
    case 'obstacles': {
      const agl = Number(attr(f, 'aglFt') ?? attr(f, 'agl') ?? attr(f, 'heightFt') ?? 0);
      return {
        shape: 'triangle',
        sizePx: agl >= 1000 ? 9 : 6,
        priority: Math.min(90, agl / 20),
        label: agl ? `${Math.round(agl)}` : '',
        labelMinZoom: 11,
      };
    }
    case 'traffic': {
      const a = p.attrs ?? {};
      const ground = Number(a.onGround ?? 0) === 1;
      return {
        shape: 'plane',
        sizePx: ground ? 9 : 15,
        priority: ground ? 5 : 40 + Math.min(50, Number(a.altFt ?? 0) / 1000),
        label: ident,
        labelMinZoom: ground ? 12 : 8.5,
        minZoom: ground ? 10 : 0,
        ...(a.trackDeg !== undefined ? { rotationDeg: Number(a.trackDeg) } : {}),
      };
    }
    case 'pja':
      return { shape: 'diamond', sizePx: 10, priority: 35, label: ident || String(p.name ?? ''), labelMinZoom: 9 };
    default:
      return { shape: 'disc', sizePx: 8, priority: 10, label: ident, labelMinZoom: 9 };
  }
}

// ---------------------------------------------------------------------------------------------
// Label collision pass (pure).
// ---------------------------------------------------------------------------------------------

export interface LabelCandidate {
  index: number;
  id: string;
  text: string;
  priority: number;
  /** Anchor in screen px (y down). */
  x: number;
  y: number;
  /** Symbol size, so the label sits clear of it. */
  symbolPx: number;
}

export interface PlacedLabel {
  index: number;
  id: string;
  text: string;
  /** Box in screen px: left, top, width, height. */
  left: number;
  top: number;
  width: number;
  height: number;
}

export const LABEL_FONT_PX = 11;
export const LABEL_PAD_PX = 2;
export const MAX_LABELS = 250;

/** Deterministic text width: no canvas needed, so layout is identical in tests and browsers. */
export function measureLabel(text: string, fontPx = LABEL_FONT_PX): number {
  return Math.ceil(text.length * fontPx * 0.62) + 2 * LABEL_PAD_PX;
}

export function compareCandidates(a: LabelCandidate, b: LabelCandidate): number {
  return b.priority - a.priority || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Greedy placement: candidates are taken in priority order and kept when their box overlaps neither an
 * already placed label nor any symbol (`symbols` are all on-screen symbol discs, so labels do not cover
 * markers either). Each label is tried right of its anchor, then left.
 */
export function layoutLabels(
  candidates: LabelCandidate[],
  width: number,
  height: number,
  max = MAX_LABELS,
  fontPx = LABEL_FONT_PX,
): PlacedLabel[] {
  const CELL = 64;
  const grid = new Map<number, PlacedLabel[]>();
  const keyOf = (cx: number, cy: number) => cx * 100003 + cy;
  const hits = (b: { left: number; top: number; width: number; height: number }) => {
    for (let cx = Math.floor(b.left / CELL); cx <= Math.floor((b.left + b.width) / CELL); cx++) {
      for (let cy = Math.floor(b.top / CELL); cy <= Math.floor((b.top + b.height) / CELL); cy++) {
        for (const o of grid.get(keyOf(cx, cy)) ?? []) {
          if (b.left < o.left + o.width && o.left < b.left + b.width && b.top < o.top + o.height && o.top < b.top + b.height) return true;
        }
      }
    }
    return false;
  };
  const insert = (b: PlacedLabel) => {
    for (let cx = Math.floor(b.left / CELL); cx <= Math.floor((b.left + b.width) / CELL); cx++) {
      for (let cy = Math.floor(b.top / CELL); cy <= Math.floor((b.top + b.height) / CELL); cy++) {
        const k = keyOf(cx, cy);
        const list = grid.get(k);
        if (list) list.push(b);
        else grid.set(k, [b]);
      }
    }
  };
  const sorted = [...candidates].sort(compareCandidates);
  const placed: PlacedLabel[] = [];
  const h = fontPx + 2 * LABEL_PAD_PX;
  for (const c of sorted) {
    if (placed.length >= max) break;
    if (!c.text) continue;
    const w = measureLabel(c.text, fontPx);
    const gap = c.symbolPx / 2 + 2;
    const options = [c.x + gap, c.x - gap - w];
    for (const left of options) {
      const box: PlacedLabel = { index: c.index, id: c.id, text: c.text, left, top: c.y - h / 2, width: w, height: h };
      if (box.left < 0 || box.top < 0 || box.left + w > width || box.top + h > height) continue;
      if (hits(box)) continue;
      placed.push(box);
      insert(box);
      break;
    }
  }
  return placed;
}

// ---------------------------------------------------------------------------------------------
// Renderer.
// ---------------------------------------------------------------------------------------------

export const PICK_TOLERANCE_PX = 8;

export interface PointRenderer extends LayerRenderer {
  /** Test hook. */
  stats(): { points: number; drawCalls: number; labels: PlacedLabel[] };
}

/** Aircraft from a piece fetched longer ago than this are not drawn. */
const TRAFFIC_MAX_AGE_MS = 120_000;

/** Points fade out between these multiples of the camera's distance to the view centre. */
const FADE_NEAR = 2.2;
const FADE_FAR = 3.6;

const VERT = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aSize;
  attribute float aShape;
  attribute float aMinZoom;
  attribute float aRot;
  uniform float uBearing;
  uniform float uZoom;
  uniform float uFocus;
  uniform vec2 uResolution;
  varying vec2 vUv;
  varying float vShape;
  varying float vFade;
  void main() {
    vUv = position.xy * 2.0;
    vShape = aShape;
    // aRot < 0: not rotated. Otherwise turn the symbol to its track, relative to the map's bearing.
    vec2 corner = position.xy;
    if (aRot >= 0.0) {
      float r = radians(aRot) - uBearing;
      corner = vec2(corner.x * cos(r) + corner.y * sin(r), -corner.x * sin(r) + corner.y * cos(r));
    }
    vFade = 1.0;
    if (uZoom < aMinZoom) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    vec4 clip = projectionMatrix * modelViewMatrix * vec4(aOffset, 1.0);
    // Symbols keep their pixel size with distance, so a pitched view piles them up at the horizon: fade them out
    // beyond the area being looked at. They also start small when zoomed far out.
    vFade = 1.0 - smoothstep(uFocus * ${FADE_NEAR.toFixed(2)}, uFocus * ${FADE_FAR.toFixed(2)}, clip.w);
    if (vFade <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    float k = clamp(0.45 + (uZoom - 3.5) * 0.16, 0.45, 1.0);
    clip.xy += corner * aSize * k * 2.0 / uResolution * clip.w;
    gl_Position = clip;
  }
`;

const FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  varying float vShape;
  varying float vFade;
  float sdBox(vec2 p, vec2 b) { vec2 d = abs(p) - b; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }
  void main() {
    vec2 p = vUv;
    float d;
    bool outline = false;
    if (vShape < 0.5) { d = length(p) - 0.85; }
    else if (vShape < 1.5) { d = length(p) - 0.85; outline = true; }
    else if (vShape < 2.5) { p.y += 0.2; d = max(abs(p.x) * 0.866 + p.y * 0.5, -p.y) - 0.5; d *= 1.4; }
    else if (vShape < 3.5) { d = (abs(p.x) + abs(p.y)) * 0.7071 - 0.8; }
    else if (vShape < 4.5) { vec2 q = abs(p); d = max(q.x * 0.866 + q.y * 0.5, q.y) - 0.85; outline = true; }
    else if (vShape < 5.5) { d = sdBox(p, vec2(0.7)); }
    else if (vShape > 6.5) { float ax = abs(p.x); d = max(0.925 * ax + 0.381 * p.y - 0.343, -(0.541 * ax + 0.841 * p.y + 0.294)); }
    else { d = min(sdBox(p, vec2(0.85, 0.15)), sdBox(p, vec2(0.15, 0.85))); }
    float a = outline ? 1.0 - smoothstep(0.0, 0.14, abs(d) - 0.14) : 1.0 - smoothstep(-0.05, 0.05, d);
    if (a <= 0.0) discard;
    gl_FragColor = vec4(uColor, a * uOpacity * vFade);
  }
`;

export const createPointRenderer: LayerRendererFactory = (def: LayerDef): PointRenderer => {
  const object = new THREE.Group();
  object.name = `points:${def.id}`;
  const uniforms = {
    uResolution: { value: new THREE.Vector2(1, 1) },
    uZoom: { value: 0 },
    uFocus: { value: 1e12 },
    uBearing: { value: 0 },
    uColor: { value: new THREE.Color(def.style.color) },
    uOpacity: { value: def.style.opacity },
  };
  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new THREE.PlaneGeometry(1, 1);
  const labelGroup = new THREE.Group();
  labelGroup.name = `points:${def.id}:labels`;
  object.add(labelGroup);

  let ctx: SceneContext | null = null;
  let features: JoinedFeature[] = [];
  let symbols: Symbol[] = [];
  let lonLat = new Float64Array(0);
  let elevFt = new Float64Array(0);
  let mesh: THREE.Mesh | null = null;
  let revision = -1;
  let lastInput: JoinedFeature[] | null = null;
  let userVisible = true;
  let inZoom = true;
  let opacity = 1;
  let exaggeration = 15;
  let disposed = false;
  let placed: PlacedLabel[] = [];
  let lastLayoutKey = '';
  const labelTextures = new Map<string, THREE.Sprite>();

  const applyVisible = () => {
    object.visible = userVisible && inZoom;
  };

  function zFor(i: number): number {
    return elevFt[i] ? altitudeToZ(elevFt[i], lonLat[i * 2 + 1], exaggeration) : 0;
  }

  function writeOffsets() {
    if (!mesh || !ctx) return;
    const geo = mesh.geometry as THREE.InstancedBufferGeometry;
    const attr = geo.getAttribute('aOffset') as THREE.InstancedBufferAttribute;
    for (let i = 0; i < features.length; i++) {
      const [x, y] = toWorld(ctx.frame, lonLat[i * 2], lonLat[i * 2 + 1]);
      attr.setXYZ(i, x, y, zFor(i));
    }
    attr.needsUpdate = true;
  }

  function rebuild() {
    if (mesh) {
      object.remove(mesh);
      mesh.geometry.dispose();
      mesh = null;
    }
    clearLabels();
    const n = features.length;
    if (n === 0 || !ctx) return;
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute('position', quad.getAttribute('position'));
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
    geo.setAttribute('aSize', new THREE.InstancedBufferAttribute(Float32Array.from(symbols, (s) => s.sizePx), 1));
    geo.setAttribute('aMinZoom', new THREE.InstancedBufferAttribute(Float32Array.from(symbols, (s) => s.minZoom ?? 0), 1));
    geo.setAttribute('aRot', new THREE.InstancedBufferAttribute(Float32Array.from(symbols, (s) => (s.rotationDeg === undefined ? -1 : ((s.rotationDeg % 360) + 360) % 360)), 1));
    geo.setAttribute('aShape', new THREE.InstancedBufferAttribute(Float32Array.from(symbols, (s) => SHAPES[s.shape]), 1));
    geo.instanceCount = n;
    mesh = new THREE.Mesh(geo, material);
    mesh.frustumCulled = false;
    mesh.name = `points:${def.id}:symbols`;
    object.add(mesh);
    writeOffsets();
    lastLayoutKey = '';
    relayout();
    ctx.requestRender();
  }

  function clearLabels() {
    for (const s of labelTextures.values()) {
      (s.material as THREE.SpriteMaterial).map?.dispose();
      s.material.dispose();
      labelGroup.remove(s);
    }
    labelTextures.clear();
    placed = [];
  }

  /** Canvas text texture; null where there is no 2D canvas (tests), the layout still runs. */
  function makeLabelSprite(text: string, w: number, h: number): THREE.Sprite | null {
    if (typeof document === 'undefined') return null;
    let canvas: HTMLCanvasElement;
    let g: CanvasRenderingContext2D | null = null;
    try {
      canvas = document.createElement('canvas');
      g = canvas.getContext('2d');
    } catch {
      return null;
    }
    if (!g) return null;
    const dpr = 2;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    g.scale(dpr, dpr);
    g.font = `${LABEL_FONT_PX}px system-ui, sans-serif`;
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(8,12,20,0.85)';
    g.strokeText(text, LABEL_PAD_PX, h / 2);
    g.fillStyle = def.style.color;
    g.fillText(text, LABEL_PAD_PX, h / 2);
    const tex = new THREE.CanvasTexture(canvas);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, sizeAttenuation: false }));
    sprite.center.set(0, 0.5);
    return sprite;
  }

  const depthTmp = new THREE.Vector3();
  function viewDepth(x: number, y: number, z: number): number {
    return -depthTmp.set(x, y, z).applyMatrix4(ctx!.camera.matrixWorldInverse).z;
  }
  /** Camera depth of the view centre on the ground: the scale the distance fade is measured against. */
  function focusDistance(view: ViewState): number {
    if (!ctx) return 1e12;
    ctx.camera.updateMatrixWorld();
    const [x, y] = toWorld(ctx.frame, view.lon, view.lat);
    const d = viewDepth(x, y, 0);
    return d > 0 && Number.isFinite(d) ? d : 1e12;
  }
  function depthOf(i: number): number {
    const [x, y] = toWorld(ctx!.frame, lonLat[i * 2], lonLat[i * 2 + 1]);
    return viewDepth(x, y, zFor(i));
  }

  function project(i: number, out: THREE.Vector3): boolean {
    const c = ctx!;
    const [x, y] = toWorld(c.frame, lonLat[i * 2], lonLat[i * 2 + 1]);
    out.set(x, y, zFor(i)).project(c.camera);
    return out.z > -1 && out.z < 1;
  }

  function relayout() {
    if (!ctx || !mesh || !object.visible) return;
    const c = ctx;
    const w = c.resolution.x;
    const h = c.resolution.y;
    const zoom = c.view().zoom;
    const key = `${w}x${h}|${zoom.toFixed(3)}|${c.view().lon.toFixed(5)},${c.view().lat.toFixed(5)}|${c.view().bearingDeg.toFixed(2)}|${c.view().pitchDeg.toFixed(2)}|${exaggeration}`;
    if (key === lastLayoutKey) return;
    lastLayoutKey = key;
    c.camera.updateMatrixWorld();
    const v = new THREE.Vector3();
    const cands: LabelCandidate[] = [];
    const focus = focusDistance(c.view());
    for (let i = 0; i < features.length; i++) {
      const s = symbols[i];
      if (!s.label || zoom < s.labelMinZoom || zoom < (s.minZoom ?? 0)) continue;
      if (!project(i, v)) continue;
      if (depthOf(i) > focus * FADE_NEAR) continue;
      const x = ((v.x + 1) / 2) * w;
      const y = ((1 - v.y) / 2) * h;
      if (x < 0 || x > w || y < 0 || y > h) continue;
      cands.push({ index: i, id: String(features[i].id ?? i), text: s.label, priority: s.priority, x, y, symbolPx: s.sizePx });
    }
    placed = layoutLabels(cands, w, h);
    syncLabelSprites();
  }

  function syncLabelSprites() {
    const c = ctx!;
    const keep = new Set<string>();
    const p11 = (c.camera as THREE.PerspectiveCamera).projectionMatrix.elements[5] || 1;
    const hPx = c.resolution.y || 1;
    const v = new THREE.Vector3();
    for (const l of placed) {
      keep.add(l.id);
      let sprite = labelTextures.get(l.id);
      if (!sprite) {
        const made = makeLabelSprite(l.text, l.width, l.height);
        if (!made) continue;
        sprite = made;
        labelTextures.set(l.id, sprite);
        labelGroup.add(sprite);
      }
      // sizeAttenuation:false sprite: ndc height = P11 * scale.y, so scale = px * 2 / (P11 * canvas height).
      const sy = (l.height * 2) / (p11 * hPx);
      sprite.scale.set(sy * (l.width / l.height), sy, 1);
      project(l.index, v);
      // Sprite is anchored at its left edge; shift its world anchor to the box's left edge via the camera plane.
      const [x, y] = toWorld(c.frame, lonLat[l.index * 2], lonLat[l.index * 2 + 1]);
      sprite.position.set(x, y, zFor(l.index));
      const dxPx = l.left - (((v.x + 1) / 2) * c.resolution.x);
      sprite.center.set(-dxPx / l.width, 0.5);
    }
    for (const [id, s] of labelTextures) {
      if (keep.has(id)) continue;
      (s.material as THREE.SpriteMaterial).map?.dispose();
      s.material.dispose();
      labelGroup.remove(s);
      labelTextures.delete(id);
    }
  }

  function worldPerPixel(d: number): number {
    const cam = ctx!.camera;
    const h = ctx!.resolution.y || 1;
    if ((cam as THREE.OrthographicCamera).isOrthographicCamera) {
      const o = cam as THREE.OrthographicCamera;
      return (o.top - o.bottom) / o.zoom / h;
    }
    return (2 * d * Math.tan(((cam as THREE.PerspectiveCamera).fov * Math.PI) / 360)) / h;
  }

  const renderer: PointRenderer = {
    layerId: def.id,
    object,
    attach(c) {
      ctx = c;
      exaggeration = c.settings().exaggeration;
      uniforms.uResolution.value.copy(c.resolution);
      this.onViewChange?.(c.view(), c.viewport());
    },
    setData(data: LayerData) {
      if (data.revision === revision && data.features === lastInput) return;
      lastInput = data.features;
      revision = data.revision;
      features = data.features.filter((f) => f.geometry?.type === 'Point');
      if (def.id === 'traffic') {
        // A tile nobody refreshed (it left the view, or the feed is failing) must not show aircraft where they were.
        const cutoff = Date.now() - TRAFFIC_MAX_AGE_MS;
        features = features.filter((f) => !(Date.parse(f.properties.source?.fetchedAt ?? '') < cutoff));
      }
      symbols = features.map((f) => symbolFor(def.id, f));
      lonLat = new Float64Array(features.length * 2);
      elevFt = new Float64Array(features.length);
      features.forEach((f, i) => {
        const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
        lonLat[i * 2] = lon;
        lonLat[i * 2 + 1] = lat;
        // Airports sit at field elevation, obstacles and others at ground level.
        elevFt[i] = def.id === 'airports' ? Number(f.properties.attrs?.elevFt ?? 0) : def.id === 'traffic' ? Number(f.properties.attrs?.altFt ?? 0) : 0;
      });
      rebuild();
    },
    setVisible(v) {
      userVisible = v;
      applyVisible();
      if (v) {
        lastLayoutKey = '';
        relayout();
      }
    },
    setOpacity(o) {
      opacity = o;
      uniforms.uOpacity.value = o * def.style.opacity;
      for (const s of labelTextures.values()) s.material.opacity = o;
      ctx?.requestRender();
    },
    onViewChange(view: ViewState) {
      if (!ctx) return;
      uniforms.uResolution.value.copy(ctx.resolution);
      uniforms.uZoom.value = view.zoom;
      uniforms.uFocus.value = focusDistance(view);
      uniforms.uBearing.value = (view.bearingDeg * Math.PI) / 180;
      inZoom = (def.minZoom === undefined || view.zoom >= def.minZoom) && (def.maxZoom === undefined || view.zoom < def.maxZoom);
      applyVisible();
      relayout();
    },
    onSettingsChange(s: SceneSettings, prev: SceneSettings) {
      if (s.exaggeration !== prev.exaggeration) {
        exaggeration = s.exaggeration;
        writeOffsets();
        lastLayoutKey = '';
        relayout();
      }
    },
    pick(ray: THREE.Ray): PickHit[] {
      if (!ctx || !object.visible || features.length === 0) return [];
      const p = new THREE.Vector3();
      const onRay = new THREE.Vector3();
      const hits: PickHit[] = [];
      const zoom = ctx.view().zoom;
      for (let i = 0; i < features.length; i++) {
        if (zoom < (symbols[i].minZoom ?? 0)) continue;
        const [x, y] = toWorld(ctx.frame, lonLat[i * 2], lonLat[i * 2 + 1]);
        p.set(x, y, zFor(i));
        const d2 = ray.distanceSqToPoint(p);
        ray.closestPointToPoint(p, onRay);
        const depth = ray.origin.distanceTo(onRay);
        const tol = Math.max(PICK_TOLERANCE_PX, symbols[i].sizePx / 2) * worldPerPixel(depth);
        if (d2 > tol * tol) continue;
        const [lon, lat] = fromWorld(ctx.frame, p.x, p.y);
        hits.push({ layerId: def.id, feature: features[i], distance: depth, point: { lon, lat, altFt: elevFt[i] } });
      }
      hits.sort((a, b) => a.distance - b.distance || String(a.feature.id).localeCompare(String(b.feature.id)));
      return hits;
    },
    stats() {
      return { points: features.length, drawCalls: mesh ? 1 : 0, labels: placed };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearLabels();
      mesh?.geometry.dispose();
      quad.dispose();
      material.dispose();
      object.clear();
    },
  };
  return renderer;
};

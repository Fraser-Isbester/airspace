/**
 * App wiring: manifest -> layer panel -> data client -> renderers -> picking -> detail panel,
 * time bar and sliders, URL hash. Owner: W11.
 *
 * The store is the single source of truth for what is enabled and how it is set. This file turns
 * store changes into data-client, renderer and scene calls, and turns data and view events back
 * into renderer calls and URL updates. Modules never talk to each other directly.
 */
import type { LayerDef, Manifest } from '../shared/contract';
import { createDataClient } from './data/client';
import { createLineRenderer } from './layers/lines';
import { createPointRenderer } from './layers/points';
import { createRasterRenderer } from './layers/raster';
import { createVolumeRenderer } from './layers/volumes';
import { createSceneController, decodeHash, encodeHash } from './scene/camera';
import { createStore, initialLayerStates } from './state';
import type {
  AppState,
  AppStore,
  DataClient,
  LayerRenderer,
  LayerRendererFactory,
  LayerUiState,
  SceneController,
  UiDeps,
  UiMount,
} from './types';
import { RENDERER_FOR_KIND } from './types';
import { mountAbout } from './ui/about';
import { mountDetailPanel } from './ui/detail-panel';
import { mountLayerPanel } from './ui/layer-panel';
import { mountMapControls } from './ui/map-controls';
import { mountTimeBar } from './ui/time-bar';

export interface App {
  store: AppStore;
  /** Names of modules that failed to mount and were skipped. */
  skipped: string[];
  dispose(): void;
}

export interface AppOptions {
  /** Tests inject fakes; production uses the real client and scene. */
  data?: DataClient;
  scene?: SceneController;
}

const FACTORIES: Record<(typeof RENDERER_FOR_KIND)[keyof typeof RENDERER_FOR_KIND], LayerRendererFactory> = {
  volumes: createVolumeRenderer,
  lines: createLineRenderer,
  points: createPointRenderer,
  raster: createRasterRenderer,
};

function slot(root: HTMLElement, tag: string, id: string): HTMLElement {
  const el = document.createElement(tag);
  el.id = id;
  root.appendChild(el);
  return el;
}

/** Raster layers draw this far below the vector layers. */
export const RASTER_ORDER_OFFSET = 1000;

export function startApp(root: HTMLElement, options: AppOptions = {}): App {
  root.replaceChildren();
  const store = createStore();
  const skipped: string[] = [];
  const teardown: (() => void)[] = [];

  const sceneEl = slot(root, 'main', 'scene');
  const panel = slot(root, 'aside', 'layer-panel');
  slot(root, 'aside', 'detail-panel');
  const timeBar = slot(root, 'div', 'time-bar');
  const footer = slot(root, 'footer', 'footer');
  const about = slot(root, 'div', 'about');
  const mapControls = slot(root, 'div', 'map-controls');

  const footText = document.createElement('span');
  footText.textContent = 'Not for navigation.';
  // Dropped on a phone, where the footer has one line; "About the data" says the same and more.
  const footMore = document.createElement('span');
  footMore.className = 'footer-more';
  footMore.textContent = ' Data from official US government sources, except live traffic (adsb.fi community receivers) and terrain heights (open Terrain Tiles on AWS); each layer lists its own source.';
  footText.append(footMore);
  const aboutLink = document.createElement('button');
  aboutLink.type = 'button';
  aboutLink.className = 'footer-link';
  aboutLink.textContent = 'About the data';
  aboutLink.addEventListener('click', () => store.set({ aboutOpen: true }));
  footer.append(footText, aboutLink);

  const hash = decodeHash(window.location.hash);
  if (hash.settings) store.setSettings(hash.settings);

  const lightQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;
  // index.html sets data-theme when the visitor has picked a theme, here or on another tool's site.
  const picked = (): string | undefined => document.documentElement.dataset.theme;
  const followSystem = (): void => {
    const theme = picked();
    store.setSettings({ light: theme ? theme === 'light' : !!lightQuery?.matches });
  };
  followSystem();
  lightQuery?.addEventListener('change', followSystem);
  // theme.ts fires this when the header's theme button, or another tab, changes the choice.
  document.addEventListener('airspace:theme', followSystem);
  teardown.push(() => {
    lightQuery?.removeEventListener('change', followSystem);
    document.removeEventListener('airspace:theme', followSystem);
  });

  const scene = options.scene ?? createSceneController(sceneEl, { initialView: hash.view, settings: store.get().settings });
  const data = options.data ?? createDataClient();
  const deps: UiDeps = { store, data, scene };

  const modules: [string, HTMLElement, UiMount][] = [
    ['layer-panel', panel, mountLayerPanel],
    ['time-bar', timeBar, mountTimeBar],
    ['about', about, mountAbout],
    ['detail-panel', document.getElementById('detail-panel')!, mountDetailPanel],
    ['map-controls', mapControls, mountMapControls],
  ];
  for (const [name, el, mount] of modules) {
    try {
      teardown.push(mount(el, deps));
    } catch (e) {
      skipped.push(name);
      el.innerHTML = `<p class="slot-note">${name}: ${(e as Error).message}</p>`;
    }
  }

  // --- layers ------------------------------------------------------------------------------
  const renderers = new Map<string, LayerRenderer>();
  const defs = new Map<string, { def: LayerDef; order: number }>();
  let disposed = false;

  const uiOf = (state: AppState, def: LayerDef): LayerUiState =>
    state.layers[def.id] ?? { enabled: def.defaultOn && def.enabled, opacity: 1 };

  function applyLayer(def: LayerDef, order: number, ui: LayerUiState): void {
    const enabled = ui.enabled && def.enabled;
    data.setLayerEnabled(def.id, enabled);
    let r = renderers.get(def.id);
    if (!r && enabled) {
      try {
        r = FACTORIES[RENDERER_FOR_KIND[def.kind]](def);
        // Rasters (basemap, charts, radar) sort before every vector layer; their manifest order is kept among themselves.
        scene.addRenderer(r, def.kind === 'raster' ? order - RASTER_ORDER_OFFSET : order);
        renderers.set(def.id, r);
        r.setSelection?.(store.get().selection);
        const d = data.data(def.id);
        if (d.revision > 0) r.setData(d);
      } catch (e) {
        console.error(`layer ${def.id}: renderer failed`, e);
        return;
      }
    }
    if (!r) return;
    r.setVisible(enabled);
    r.setOpacity(ui.opacity);
    scene.ctx.requestRender();
  }

  function onManifest(manifest: Manifest): void {
    let order = 0;
    for (const g of manifest.groups) for (const l of g.layers) defs.set(l.id, { def: l, order: order++ });
    const layers = initialLayerStates(manifest);
    if (hash.layers) {
      const wanted = new Set(hash.layers);
      for (const [id, { def }] of defs) layers[id] = { ...layers[id], enabled: wanted.has(id) && def.enabled };
    }
    store.set({ layers });
    data.setViewport(scene.ctx.viewport());
    for (const { def, order: o } of defs.values()) applyLayer(def, o, uiOf(store.get(), def));
  }

  const offManifest = data.on('manifest', onManifest);
  const offData = data.on('data', (d) => renderers.get(d.layerId)?.setData(d));

  const offStore = store.subscribe((state, prev) => {
    if (state.layers !== prev.layers) {
      for (const { def, order } of defs.values()) {
        const a = uiOf(state, def);
        const b = uiOf(prev, def);
        if (a.enabled !== b.enabled || a.opacity !== b.opacity || !renderers.has(def.id)) applyLayer(def, order, a);
      }
      scheduleHash();
    }
    if (state.selection !== prev.selection) {
      for (const r of renderers.values()) r.setSelection?.(state.selection);
      scene.ctx.requestRender();
    }
    if (state.settings !== prev.settings) {
      scene.setSettings(state.settings);
      scheduleHash();
    }
  });

  // Editing the address or using back/forward applies the new hash (our own writes use replaceState, which does not fire this).
  const onHashChange = (): void => {
    const h = decodeHash(window.location.hash);
    if (h.view) scene.setView(h.view);
    if (h.settings) store.setSettings(h.settings);
    if (h.layers) {
      const wanted = new Set(h.layers);
      const layers = { ...store.get().layers };
      for (const [id, { def }] of defs) layers[id] = { ...uiOf(store.get(), def), enabled: wanted.has(id) && def.enabled };
      store.set({ layers });
    }
  };
  window.addEventListener('hashchange', onHashChange);
  teardown.push(() => window.removeEventListener('hashchange', onHashChange));

  // --- view and URL hash -------------------------------------------------------------------
  let hashTimer: ReturnType<typeof setTimeout> | undefined;
  function writeHash(): void {
    hashTimer = undefined;
    if (disposed) return;
    const state = store.get();
    const layers = [...defs.values()].filter(({ def }) => uiOf(state, def).enabled && def.enabled).map(({ def }) => def.id);
    const next = encodeHash({
      view: scene.ctx.view(),
      layers: defs.size ? layers : undefined,
      settings: { exaggeration: state.settings.exaggeration, mode: state.settings.mode, terrain: state.settings.terrain },
    });
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${next}`);
    } catch {
      /* sandboxed frames refuse history writes; the app works without the hash */
    }
  }
  function scheduleHash(): void {
    if (hashTimer === undefined) hashTimer = setTimeout(writeHash, 300);
  }

  const offView = scene.onViewChange((_view, viewport) => {
    data.setViewport(viewport);
    scheduleHash();
  });

  data.init().catch((e: unknown) => {
    // The layer panel keeps showing "Loading layers"; say why.
    panel.insertAdjacentHTML('afterbegin', '<p class="slot-note" role="alert"></p>');
    panel.querySelector('[role=alert]')!.textContent = `Could not load the layer list: ${(e as Error).message}`;
  });

  return {
    store,
    skipped,
    dispose() {
      disposed = true;
      if (hashTimer !== undefined) clearTimeout(hashTimer);
      offManifest();
      offData();
      offStore();
      offView();
      teardown.forEach((t) => t());
      for (const id of [...renderers.keys()]) scene.removeRenderer(id);
      data.dispose();
      scene.dispose();
    },
  };
}

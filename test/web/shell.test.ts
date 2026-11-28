import { describe, expect, it, vi } from 'vitest';
import { buildManifest } from '../../shared/layers';
import { startApp } from '../../web/app';
import { createStore, initialLayerStates } from '../../web/state';
import { RENDERER_FOR_KIND, type DataClient } from '../../web/types';

function fakeData(): DataClient {
  const manifest = buildManifest();
  const handlers: Record<string, ((p: never) => void)[]> = {};
  return {
    init: async () => manifest,
    manifest: () => manifest,
    setLayerEnabled: () => {},
    setViewport: () => {},
    data: (layerId) => ({ layerId, revision: 0, features: [] }),
    status: (layerId) => ({ layerId, state: 'idle', featureCount: 0, pieces: [] }),
    loadTfrDetail: async () => {},
    on: (e, cb) => {
      (handlers[e] ??= []).push(cb as never);
      return () => {};
    },
    dispose: () => {},
  };
}

describe('shell', () => {
  it('mounts every slot with the real modules against a fake data client', () => {
    document.body.innerHTML = '<div id="app"></div>';
    const app = startApp(document.getElementById('app')!, { data: fakeData() });
    for (const id of ['scene', 'layer-panel', 'detail-panel', 'time-bar', 'footer', 'about']) {
      expect(document.getElementById(id), id).not.toBeNull();
    }
    expect(document.getElementById('footer')!.textContent).toMatch(/Not for navigation/);
    expect(app.skipped).toEqual([]);
    app.dispose();
  });
});

describe('store', () => {
  it('notifies with previous state and merges layer and settings patches', () => {
    const store = createStore();
    const cb = vi.fn();
    const off = store.subscribe(cb);
    store.setLayer('class-b', { enabled: true });
    store.setLayer('class-b', { opacity: 0.5 });
    store.setSettings({ exaggeration: 30 });
    expect(store.get().layers['class-b']).toEqual({ enabled: true, opacity: 0.5 });
    expect(store.get().settings.exaggeration).toBe(30);
    expect(cb).toHaveBeenCalledTimes(3);
    expect(cb.mock.calls[0][1].layers['class-b']).toBeUndefined();
    off();
    store.setSettings({ exaggeration: 1 });
    expect(cb).toHaveBeenCalledTimes(3);
  });
  it('derives initial layer state from the manifest, leaving disabled layers off', () => {
    const layers = initialLayerStates(buildManifest());
    expect(layers['class-b'].enabled).toBe(true);
    expect(layers['notam'].enabled).toBe(false);
    expect(layers['class-e5-700'].enabled).toBe(false);
  });
  it('every layer kind has a renderer module', () => {
    for (const g of buildManifest().groups) for (const l of g.layers) expect(RENDERER_FOR_KIND[l.kind]).toBeDefined();
  });
});

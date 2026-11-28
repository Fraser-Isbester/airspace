/** The app store. Complete (W0); W10 and W11 use it, nobody replaces it. */
import type { Manifest } from '../shared/contract';
import type { AppState, AppStore, LayerUiState, SceneSettings } from './types';
import { DEFAULT_ALTITUDE_FILTER } from './types';

export function defaultSettings(nowMs: number = Date.now()): SceneSettings {
  return { exaggeration: 8, altitudeFilter: { ...DEFAULT_ALTITUDE_FILTER }, timeMs: nowMs, mode: '3d' };
}

export function initialLayerStates(manifest: Manifest): Record<string, LayerUiState> {
  const out: Record<string, LayerUiState> = {};
  for (const g of manifest.groups) for (const l of g.layers) out[l.id] = { enabled: l.defaultOn && l.enabled, opacity: 1 };
  return out;
}

export function createStore(initial?: Partial<AppState>): AppStore {
  let state: AppState = { layers: {}, settings: defaultSettings(), selection: [], aboutOpen: false, ...initial };
  const subs = new Set<(s: AppState, p: AppState) => void>();
  const commit = (next: AppState): void => {
    const prev = state;
    state = next;
    for (const cb of [...subs]) cb(state, prev);
  };
  return {
    get: () => state,
    set: (patch) => commit({ ...state, ...patch }),
    setLayer(id, patch) {
      const current: LayerUiState = state.layers[id] ?? { enabled: false, opacity: 1 };
      commit({ ...state, layers: { ...state.layers, [id]: { ...current, ...patch } } });
    },
    setSettings: (patch) => commit({ ...state, settings: { ...state.settings, ...patch } }),
    subscribe(cb) {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
}

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManifest } from '../../shared/layers';
import type { Manifest } from '../../shared/contract';
import { createStore, initialLayerStates } from '../../web/state';
import type { DataClient, LayerStatus, PickCallback, PickHit, UiDeps } from '../../web/types';
import { mountAbout } from '../../web/ui/about';
import { mountDetailPanel } from '../../web/ui/detail-panel';
import { mountLayerPanel } from '../../web/ui/layer-panel';
import { mountTimeBar } from '../../web/ui/time-bar';
import classB from '../fixtures/pieces/class/b.json';
import tfrIndex from '../fixtures/pieces/tfr/index.json';

function fakeData(manifest: Manifest | null) {
  const listeners = new Map<string, Set<(p: never) => void>>();
  const data = {
    manifest: () => manifest,
    status: (id: string): LayerStatus => ({ layerId: id, state: 'idle', featureCount: 0, pieces: [] }),
    data: (layerId: string) => ({ layerId, revision: 0, features: [] as unknown[] }),
    loadTfrDetail: vi.fn(async () => {}),
    on: (ev: string, cb: (p: never) => void) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(cb);
      return () => listeners.get(ev)!.delete(cb);
    },
  };
  const emit = (ev: string, p: unknown) => listeners.get(ev)?.forEach((cb) => cb(p as never));
  return { data: data as unknown as DataClient & { loadTfrDetail: ReturnType<typeof vi.fn> }, emit };
}

function setup(manifest: Manifest | null = buildManifest({ notamEnabled: false })) {
  document.body.innerHTML = '<div id="root"></div>';
  const root = document.getElementById('root')!;
  const store = createStore(manifest ? { layers: initialLayerStates(manifest) } : {});
  const f = fakeData(manifest);
  let pick: PickCallback = () => {};
  const deps: UiDeps = { store, data: f.data, scene: { onPick: (cb) => ((pick = cb), () => {}), setView: () => {} } };
  return { root, store, deps, f, pick: (hits: PickHit[]) => pick(hits, { clientX: 0, clientY: 0 }) };
}

describe('layer panel', () => {
  it('has a toggle for every manifest layer, disabled when unavailable', () => {
    const manifest = buildManifest({ notamEnabled: false });
    const s = setup(manifest);
    mountLayerPanel(s.root, s.deps);
    for (const g of manifest.groups) for (const l of g.layers) {
      const box = s.root.querySelector<HTMLInputElement>(`#lp-t-${l.id}`);
      expect(box, l.id).not.toBeNull();
      expect(box!.disabled).toBe(!l.enabled);
    }
    expect(manifest.groups.flatMap((g) => g.layers).some((l) => !l.enabled)).toBe(true);
  });

  it('toggling writes the store, base layers are exclusive, opacity writes the store', () => {
    const s = setup();
    mountLayerPanel(s.root, s.deps);
    const box = (id: string) => s.root.querySelector<HTMLInputElement>(`#lp-t-${id}`)!;
    box('class-b').click();
    expect(s.store.get().layers['class-b'].enabled).toBe(!initialLayerStates(buildManifest({ notamEnabled: false }))['class-b'].enabled);
    box('base-imagery').click();
    expect(s.store.get().layers['base-relief'].enabled).toBe(false);
    box('base-topo').click();
    expect(s.store.get().layers['base-imagery'].enabled).toBe(false);
    expect(s.store.get().layers['base-topo'].enabled).toBe(true);
    const range = s.root.querySelector<HTMLInputElement>('[data-layer="class-b"] input[type="range"]')!;
    range.value = '40';
    range.dispatchEvent(new Event('input'));
    expect(s.store.get().layers['class-b'].opacity).toBeCloseTo(0.4);
  });

  it('shows load state and data date from status events, and waits for a late manifest', () => {
    const s = setup(null);
    mountLayerPanel(s.root, s.deps);
    expect(s.root.querySelector('.lp-note')).not.toBeNull();
    s.f.emit('manifest', buildManifest({ notamEnabled: false }));
    s.store.setLayer('class-b', { enabled: true });
    s.f.emit('status', { layerId: 'class-b', state: 'ready', dataDate: '2026-11-27T22:10:00Z', featureCount: 3, pieces: [] });
    const row = s.root.querySelector('[data-layer="class-b"]')!;
    expect(row.querySelector('.lp-state')!.textContent).toBe('loaded');
    expect(row.querySelector('.lp-src')!.textContent).toContain('2026-11-27');
    expect(row.querySelector('.lp-src a')).not.toBeNull();
  });
});

describe('detail panel', () => {
  const hit = (f: unknown, layerId: string): PickHit => ({ layerId, feature: f as PickHit['feature'], distance: 1 });
  const withSource = (f: any) => ({ ...f, properties: { ...f.properties, source: { pieceId: 'class/b', version: '1', fetchedAt: '2026-11-27T22:10:00.000Z' } } });

  it('shows true limits and source for a fixture feature, and lists all overlapping hits', () => {
    const s = setup();
    mountDetailPanel(s.root, s.deps);
    const f = withSource(classB.features[0]);
    s.pick([hit(f, 'class-b'), hit(withSource(classB.features[1] ?? classB.features[0]), 'class-b')]);
    const text = s.root.textContent!;
    expect(text).toContain(f.properties.name);
    expect(text).toContain(f.properties.lower.raw);
    expect(text).toContain(f.properties.upper.raw);
    expect(text).toContain('class/b');
    expect(text).toContain('2026-11-27');
    expect(s.root.querySelectorAll('article').length).toBe(2);
    expect(s.store.get().selection.length).toBe(2);
    s.pick([]);
    expect(s.root.querySelector('.dp')!.hasAttribute('hidden')).toBe(true);
  });

  it('asks for TFR detail once', () => {
    const s = setup();
    mountDetailPanel(s.root, s.deps);
    const f = withSource(tfrIndex.features[0]);
    s.pick([hit(f, 'tfr')]);
    s.pick([hit(f, 'tfr')]);
    expect(s.f.data.loadTfrDetail).toHaveBeenCalledTimes(1);
    expect(s.f.data.loadTfrDetail).toHaveBeenCalledWith('6/9880');
  });
});

describe('detail panel after the TFR detail loads', () => {
  it('says it is loading, then swaps the open hit for the per-area features with their real limits', async () => {
    const s = setup();
    const area = { type: 'Feature', id: 'tfr/detail/6/9880#a', geometry: null, properties: { id: 'tfr/detail/6/9880#a', layer: 'tfr', notamId: '6/9880', name: 'Area A', fromDetail: true, lower: { ft: 0, ref: 'SFC', raw: '0 FT SFC' }, upper: { ft: 3000, ref: 'MSL', raw: '3000 FT ALT' } } };
    let finish!: () => void;
    s.f.data.loadTfrDetail.mockImplementation(() => new Promise<void>((r) => (finish = r)));
    (s.f.data as unknown as { data: unknown }).data = () => ({ layerId: 'tfr', revision: 2, features: [area] });
    mountDetailPanel(s.root, s.deps);
    const index = { ...tfrIndex.features[0], properties: { ...tfrIndex.features[0].properties, source: { pieceId: 'tfr/index', version: '1', fetchedAt: '2026-11-27T22:10:00.000Z' } } };
    s.pick([{ layerId: 'tfr', feature: index as never, distance: 1 }]);
    expect(s.root.textContent).toContain('Loading floor, ceiling and times');
    expect(s.root.textContent).not.toContain('3000 FT ALT');
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.root.textContent).toContain('3000 FT ALT');
    expect(s.root.textContent).not.toContain('Loading floor');
    expect(s.store.get().selection[0].feature.properties.fromDetail).toBe(true);
  });
});

describe('time bar clock', () => {
  it('follows real time while the slider sits at now, and stays put once scrubbed', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const s = setup();
      s.store.setSettings({ timeMs: Date.now() });
      const off = mountTimeBar(s.root, s.deps);
      const t0 = s.store.get().settings.timeMs;
      vi.advanceTimersByTime(10 * 60_000);
      expect(s.store.get().settings.timeMs).toBeGreaterThanOrEqual(t0 + 9 * 60_000);
      const input = s.root.querySelector<HTMLInputElement>('[aria-label="Time, now to plus 24 hours"]')!;
      input.value = '120';
      input.dispatchEvent(new Event('input'));
      const scrubbed = s.store.get().settings.timeMs;
      vi.advanceTimersByTime(3 * 60_000);
      expect(s.store.get().settings.timeMs).toBe(scrubbed);
      off();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('time bar', () => {
  it('drives time, exaggeration, altitude and mode', () => {
    const s = setup();
    mountTimeBar(s.root, s.deps);
    const set = (label: string, v: string) => {
      const el = s.root.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      el.value = v;
      el.dispatchEvent(new Event('input'));
    };
    const t0 = s.store.get().settings.timeMs;
    set('Time, now to plus 24 hours', '60');
    expect(s.store.get().settings.timeMs - t0).toBeGreaterThanOrEqual(3600_000 - 2000);
    set('Vertical exaggeration', '30');
    expect(s.store.get().settings.exaggeration).toBe(30);
    set('Lowest altitude shown', '5000');
    set('Highest altitude shown', '3000');
    expect(s.store.get().settings.altitudeFilter).toEqual({ minFt: 3000, maxFt: 3000 });
    s.root.querySelector<HTMLButtonElement>('[data-mode="2d"]')!.click();
    expect(s.store.get().settings.mode).toBe('2d');
    expect(s.root.querySelector('[data-mode="2d"]')!.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('about', () => {
  it('opens on aboutOpen with the not-shown list and disclaimer, closes on Escape', () => {
    const s = setup();
    mountAbout(s.root, s.deps);
    const dlg = s.root.querySelector('[role="dialog"]')!;
    expect(dlg.hasAttribute('hidden')).toBe(true);
    s.store.set({ aboutOpen: true });
    expect(dlg.hasAttribute('hidden')).toBe(false);
    for (const t of ['Controlled Firing Areas', 'ATCAAs', 'Class E7', 'ATC sector', 'Stadium', 'Not for navigation', 'Esri']) {
      expect(dlg.textContent).toContain(t);
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(s.store.get().aboutOpen).toBe(false);
    expect(dlg.hasAttribute('hidden')).toBe(true);
  });
});

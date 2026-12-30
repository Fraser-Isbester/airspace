import { describe, expect, it, vi } from 'vitest';
import { buildManifest } from '../../shared/layers';
import type { Manifest } from '../../shared/contract';
import { createStore, initialLayerStates } from '../../web/state';
import type { DataClient, LayerStatus, PickCallback, PickHit, UiDeps } from '../../web/types';
import { mountAbout } from '../../web/ui/about';
import { mountDetailPanel } from '../../web/ui/detail-panel';
import { mountLayerPanel } from '../../web/ui/layer-panel';
import classB from '../fixtures/pieces/class/b.json';

function setup(manifest: Manifest | null = buildManifest({ notamEnabled: false })) {
  document.body.innerHTML = '<button id="opener">About</button><div id="scene" tabindex="0"></div><div id="root"></div>';
  const root = document.getElementById('root')!;
  const store = createStore(manifest ? { layers: initialLayerStates(manifest) } : {});
  const data = {
    manifest: () => manifest,
    status: (id: string): LayerStatus => ({ layerId: id, state: 'idle', featureCount: 0, pieces: [] }),
    data: (layerId: string) => ({ layerId, revision: 0, features: [] as unknown[] }),
    loadTfrDetail: vi.fn(async () => {}),
    on: () => () => {},
  } as unknown as DataClient;
  let pick: PickCallback = () => {};
  const deps: UiDeps = { store, data, scene: { onPick: (cb) => ((pick = cb), () => {}), setView: () => {} } };
  return { root, store, deps, pick: (hits: PickHit[]) => pick(hits, { clientX: 0, clientY: 0 }) };
}

const key = (target: EventTarget, k: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};

describe('about dialog keyboard', () => {
  it('keeps Tab and Shift+Tab inside, closes on Escape and returns focus to the opener', () => {
    const s = setup();
    const off = mountAbout(s.root, s.deps);
    const opener = document.getElementById('opener')!;
    opener.focus();
    s.store.set({ aboutOpen: true });
    const dialog = s.root.querySelector<HTMLElement>('.about')!;
    const items = [...dialog.querySelectorAll<HTMLElement>('a[href], button')];
    expect(items.length).toBeGreaterThan(1);
    const first = items[0];
    const last = items[items.length - 1];
    expect(document.activeElement).toBe(first);
    expect(key(first, 'Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    expect(key(last, 'Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    items[1].focus();
    expect(key(items[1], 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
    key(document.body, 'Escape');
    expect(s.store.get().aboutOpen).toBe(false);
    expect(dialog.hidden).toBe(true);
    expect(document.activeElement).toBe(opener);
    off?.();
  });

  it('closes on a backdrop click but not on a click inside the card', () => {
    const s = setup();
    const off = mountAbout(s.root, s.deps);
    s.store.set({ aboutOpen: true });
    const dialog = s.root.querySelector<HTMLElement>('.about')!;
    dialog.querySelector<HTMLElement>('.about-body h2')!.click();
    expect(s.store.get().aboutOpen).toBe(true);
    dialog.click();
    expect(s.store.get().aboutOpen).toBe(false);
    off?.();
  });
});

describe('layer panel filter', () => {
  it('says when nothing matches, and Escape clears the box', () => {
    const s = setup();
    const off = mountLayerPanel(s.root, s.deps);
    const filter = s.root.querySelector<HTMLInputElement>('.lp-filter')!;
    expect(filter.getAttribute('aria-keyshortcuts')).toBe('/');
    filter.value = 'zzzz-no-such-layer';
    filter.dispatchEvent(new Event('input'));
    const notes = s.root.querySelectorAll('.lp-note');
    expect(notes.length).toBe(1);
    expect(notes[0].textContent).toBe('No layers match.');
    expect(notes[0].getAttribute('role')).toBe('status');
    filter.value = 'class';
    filter.dispatchEvent(new Event('input'));
    expect(s.root.querySelector('.lp-note')).toBeNull();
    filter.value = 'zzzz';
    filter.dispatchEvent(new Event('input'));
    expect(s.root.querySelector('.lp-note')).not.toBeNull();
    key(filter, 'Escape');
    expect(filter.value).toBe('');
    expect(s.root.querySelector('.lp-note')).toBeNull();
    expect(s.root.querySelectorAll('.lp-row[hidden]').length).toBe(0);
    expect(s.root.querySelector('.lp-state[aria-live]')).toBeNull();
    off?.();
  });

  it('"/" expands the panel and focuses the filter, but not from a text field or with a modifier', () => {
    const s = setup();
    const off = mountLayerPanel(s.root, s.deps);
    const filter = s.root.querySelector<HTMLInputElement>('.lp-filter')!;
    const body = s.root.querySelector<HTMLElement>('.lp-body')!;
    s.root.querySelector<HTMLElement>('.lp-collapse')!.click();
    expect(body.hidden).toBe(true);
    expect(key(document.body, '/', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(body.hidden).toBe(true);
    const other = document.createElement('input');
    document.body.append(other);
    expect(key(other, '/').defaultPrevented).toBe(false);
    expect(key(document.body, '/').defaultPrevented).toBe(true);
    expect(body.hidden).toBe(false);
    expect(document.activeElement).toBe(filter);
    off?.();
    filter.blur();
    expect(key(document.body, '/').defaultPrevented).toBe(false);
  });
});

describe('detail panel from the keyboard', () => {
  it('leaves focus on the map and names Escape on the close button', () => {
    const s = setup();
    const off = mountDetailPanel(s.root, s.deps);
    const scene = document.getElementById('scene')!;
    scene.focus();
    const feature = (classB as unknown as { features: PickHit['feature'][] }).features[0];
    s.pick([{ layerId: 'class-b', feature } as PickHit]);
    expect(document.activeElement).toBe(scene);
    const close = s.root.querySelector('.dp .dp-close')!;
    expect(close.getAttribute('aria-keyshortcuts')).toBe('Escape');
    expect(s.root.querySelector('.dp-count')!.getAttribute('aria-live')).toBe('polite');
    off?.();
  });
});

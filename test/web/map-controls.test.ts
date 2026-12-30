import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_3D_PITCH_DEG } from '../../web/scene/camera';
import type { UiDeps, ViewState, Viewport } from '../../web/types';
import { LOCATE_MIN_ZOOM, mountMapControls } from '../../web/ui/map-controls';

type ViewCb = (view: ViewState, viewport: Viewport) => void;
type Geo = { getCurrentPosition: (ok: (p: unknown) => void, err?: (e: unknown) => void) => void };

function setup(opts: { mode?: '2d' | '3d'; geo?: Geo | null; withViewEvents?: boolean } = {}) {
  if (opts.geo !== null) {
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: opts.geo ?? { getCurrentPosition: vi.fn() } });
  }
  const setView = vi.fn();
  let emit: ViewCb | undefined;
  const scene: Record<string, unknown> = { setView };
  if (opts.withViewEvents !== false) {
    scene.onViewChange = (cb: ViewCb) => {
      emit = cb;
      return () => { emit = undefined; };
    };
  }
  const store = { get: () => ({ settings: { mode: opts.mode ?? '3d' } }), subscribe: () => () => {} };
  const root = document.createElement('div');
  document.body.append(root);
  const off = mountMapControls(root, { store, scene } as unknown as UiDeps);
  const button = (label: string) => root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const view = (v: Partial<ViewState>) => emit?.({ lon: -98, lat: 39, zoom: 4, bearingDeg: 0, pitchDeg: 0, ...v }, {} as Viewport);
  return { root, setView, button, view, off };
}

afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(navigator, 'geolocation');
});

describe('map controls', () => {
  it('gives every button a type, an accessible name and a matching title', () => {
    const { root } = setup();
    const buttons = [...root.querySelectorAll('button')];
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(
      ['Zoom in', 'Zoom out', 'Turn north up', 'Tilt more', 'Tilt less', 'Reset view', 'Show my location']);
    for (const b of buttons) {
      expect(b.type).toBe('button');
      expect(b.title).toBe(b.getAttribute('aria-label'));
    }
  });

  it('names only the shortcuts the map already handles', () => {
    const { button } = setup();
    expect(button('Zoom in')?.getAttribute('aria-keyshortcuts')).toBe('+');
    expect(button('Zoom out')?.getAttribute('aria-keyshortcuts')).toBe('-');
    expect(button('Tilt more')?.getAttribute('aria-keyshortcuts')).toBe('Shift+ArrowUp');
    expect(button('Reset view')?.hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(button('Show my location')?.hasAttribute('aria-keyshortcuts')).toBe(false);
  });

  it('resets to north up and the starting tilt without moving the centre', () => {
    const { button, setView } = setup({ mode: '3d' });
    button('Reset view')!.click();
    expect(setView).toHaveBeenCalledWith({ bearingDeg: 0, pitchDeg: DEFAULT_3D_PITCH_DEG }, true);
  });

  it('resets to a flat view in 2D', () => {
    const { button, setView } = setup({ mode: '2d' });
    button('Reset view')!.click();
    expect(setView).toHaveBeenCalledWith({ bearingDeg: 0, pitchDeg: 0 }, true);
  });

  it('leaves out the location button when the browser has no geolocation', () => {
    const { button, root } = setup({ geo: null });
    expect(button('Show my location')).toBeNull();
    expect(root.querySelectorAll('button')).toHaveLength(6);
  });

  it('moves to the reported position at zoom 9 or closer', () => {
    const geo: Geo = { getCurrentPosition: (ok) => ok({ coords: { longitude: -122.4, latitude: 37.8 } }) };
    const { button, setView, view } = setup({ geo });
    view({ zoom: 4 });
    button('Show my location')!.click();
    expect(setView).toHaveBeenLastCalledWith({ lon: -122.4, lat: 37.8, zoom: LOCATE_MIN_ZOOM }, true);
    view({ zoom: 12 });
    button('Show my location')!.click();
    expect(setView).toHaveBeenLastCalledWith({ lon: -122.4, lat: 37.8, zoom: 12 }, true);
    expect(LOCATE_MIN_ZOOM).toBeGreaterThanOrEqual(9);
  });

  it('picks the copy of the longitude nearest an unwrapped view', () => {
    const geo: Geo = { getCurrentPosition: (ok) => ok({ coords: { longitude: -170, latitude: 10 } }) };
    const { button, setView, view } = setup({ geo });
    view({ lon: 175 });
    button('Show my location')!.click();
    expect(setView).toHaveBeenLastCalledWith({ lon: 190, lat: 10, zoom: LOCATE_MIN_ZOOM }, true);
  });

  it('works when the scene has no view events', () => {
    const geo: Geo = { getCurrentPosition: (ok) => ok({ coords: { longitude: 2.35, latitude: 48.86 } }) };
    const { button, setView, off } = setup({ geo, withViewEvents: false });
    button('Show my location')!.click();
    expect(setView).toHaveBeenCalledWith({ lon: 2.35, lat: 48.86, zoom: LOCATE_MIN_ZOOM }, true);
    expect(() => off?.()).not.toThrow();
  });

  it('says the location is unavailable and leaves the map alone when refused', () => {
    const geo: Geo = { getCurrentPosition: (_ok, err) => err?.({ code: 1 }) };
    const { root, setView } = setup({ geo });
    const b = root.querySelector<HTMLButtonElement>('button[aria-label="Show my location"]')!;
    b.click();
    expect(setView).not.toHaveBeenCalled();
    expect(b.getAttribute('aria-label')).toBe('Location unavailable');
    expect(b.title).toBe('Location unavailable');
    expect(b.hasAttribute('aria-busy')).toBe(false);
  });

  it('does not throw when geolocation itself throws', () => {
    const geo: Geo = { getCurrentPosition: () => { throw new Error('blocked by policy'); } };
    const { root, setView } = setup({ geo });
    const b = root.querySelector<HTMLButtonElement>('button[aria-label="Show my location"]')!;
    expect(() => b.click()).not.toThrow();
    expect(setView).not.toHaveBeenCalled();
    expect(b.title).toBe('Location unavailable');
  });

  it('ignores a second press while a request is pending, and a late answer after unmount', () => {
    let answer: ((p: unknown) => void) | undefined;
    const getCurrentPosition = vi.fn((ok: (p: unknown) => void) => { answer = ok; });
    const { root, setView, off } = setup({ geo: { getCurrentPosition } });
    const b = root.querySelector<HTMLButtonElement>('button[aria-label="Show my location"]')!;
    b.click();
    b.click();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(b.getAttribute('aria-busy')).toBe('true');
    off?.();
    answer?.({ coords: { longitude: 1, latitude: 2 } });
    expect(setView).not.toHaveBeenCalled();
  });
});

/**
 * Map buttons: zoom in and out, tilt more and less, and a compass that turns the map north-up.
 *
 * Everything here can also be done with gestures or keys; the buttons are for touch screens, where the gestures
 * are not discoverable, and for anyone who cannot make a two-finger gesture.
 */
import './ui.css';
import type { UiMount, ViewState } from '../types';
import { h } from './dom';

const TILT_STEP_DEG = 15;

export const mountMapControls: UiMount = (root, { store, scene }) => {
  let view: ViewState | null = null;
  const btn = (label: string, text: string, act: (v: ViewState) => Partial<ViewState>) => {
    const b = h('button', { type: 'button', class: 'mc-btn', 'aria-label': label, title: label }, text);
    b.addEventListener('click', () => view && scene.setView(act(view), true));
    return b;
  };
  const needle = h('span', { class: 'mc-needle', 'aria-hidden': 'true' }, '▲');
  const north = h('button', { type: 'button', class: 'mc-btn', 'aria-label': 'Turn north up', title: 'Turn north up' }, needle);
  north.addEventListener('click', () => scene.setView({ bearingDeg: 0 }, true));
  const steeper = btn('Tilt more', '⌃', (v) => ({ pitchDeg: v.pitchDeg + TILT_STEP_DEG }));
  const flatter = btn('Tilt less', '⌄', (v) => ({ pitchDeg: v.pitchDeg - TILT_STEP_DEG }));
  const box = h('div', { class: 'mc', role: 'group', 'aria-label': 'Map controls' },
    btn('Zoom in', '+', (v) => ({ zoom: v.zoom + 1 })),
    btn('Zoom out', '−', (v) => ({ zoom: v.zoom - 1 })),
    north, steeper, flatter);
  root.append(box);

  const paint = (): void => {
    needle.style.transform = `rotate(${-(view?.bearingDeg ?? 0)}deg)`;
    const flat = store.get().settings.mode === '2d';
    steeper.disabled = flat;
    flatter.disabled = flat;
  };
  const offView = scene.onViewChange?.((v) => {
    view = v;
    paint();
  });
  const offStore = store.subscribe(paint);
  paint();
  return () => {
    offView?.();
    offStore();
    box.remove();
  };
};

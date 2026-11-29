/**
 * Time bar: a "now / +24 h" scrubber. Owner: W10.
 *
 * Writes `store.setSettings({ timeMs })`; the renderers filter TIME_FILTERED_LAYERS. Also owns the
 * exaggeration slider, the altitude range sliders and the 2D/3D switch.
 */
import './ui.css';
import { DEFAULT_ALTITUDE_FILTER, type UiMount } from '../types';
import { h } from './dom';

const STEP_MIN = 5;
const MAX_MIN = 24 * 60;
const ALT_STEP = 500;

const utc = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const local = (ms: number): string => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export const mountTimeBar: UiMount = (root, { store }) => {
  const settings = () => store.get().settings;
  let baseMs = Date.now();

  const field = (label: string, input: HTMLElement, out: HTMLElement) =>
    h('label', { class: 'tb-field' }, h('span', { class: 'tb-label' }, label), input, out);

  const time = h('input', { type: 'range', min: 0, max: MAX_MIN, step: STEP_MIN, value: 0, 'aria-label': 'Time, now to plus 24 hours' });
  const timeOut = h('output', { class: 'tb-out' });
  const nowBtn = h('button', { type: 'button', class: 'tb-btn' }, 'Now');
  const exag = h('input', { type: 'range', min: 1, max: 50, step: 1, 'aria-label': 'Vertical exaggeration' });
  const exagOut = h('output', { class: 'tb-out' });
  const altMin = h('input', { type: 'range', min: 0, max: DEFAULT_ALTITUDE_FILTER.maxFt, step: ALT_STEP, 'aria-label': 'Lowest altitude shown' });
  const altMax = h('input', { type: 'range', min: 0, max: DEFAULT_ALTITUDE_FILTER.maxFt, step: ALT_STEP, 'aria-label': 'Highest altitude shown' });
  const altOut = h('output', { class: 'tb-out' });
  const b2 = h('button', { type: 'button', class: 'tb-btn', 'data-mode': '2d' }, '2D');
  const b3 = h('button', { type: 'button', class: 'tb-btn', 'data-mode': '3d' }, '3D');
  const terrainBtn = h('button', { type: 'button', class: 'tb-btn', 'data-terrain': '', title: 'Raise the base map to ground elevation (3D only)' }, 'Terrain');
  // On a phone the sliders are folded away until asked for, so the bar is one row and the map keeps the screen.
  const moreBtn = h('button', { type: 'button', class: 'tb-btn tb-toggle', 'aria-expanded': 'false' }, 'Sliders');
  const aboutBtn = h('button', { type: 'button', class: 'tb-btn', 'data-about': '' }, 'About the data');

  const bar = h('div', { class: 'tb', role: 'group', 'aria-label': 'Time and view controls' },
    h('div', { class: 'tb-row' }, field('Time', time, timeOut), nowBtn),
    h('div', { class: 'tb-row' },
      field('Exaggeration', exag, exagOut),
      h('div', { class: 'tb-field' }, h('span', { class: 'tb-label' }, 'Altitude'), altMin, altMax, altOut),
      h('div', { class: 'tb-modes', role: 'group', 'aria-label': 'View mode' }, b2, b3, terrainBtn),
      moreBtn,
      aboutBtn));
  root.append(bar);

  function paint(): void {
    const s = settings();
    const mins = Math.max(0, Math.min(MAX_MIN, Math.round((s.timeMs - baseMs) / 60000)));
    time.value = String(mins);
    const isNow = mins < STEP_MIN;
    timeOut.textContent = `${isNow ? 'Now · ' : `+${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')} · `}${utc(s.timeMs)} (${local(s.timeMs)})`;
    exag.value = String(s.exaggeration);
    exagOut.textContent = `${s.exaggeration}×`;
    altMin.value = String(s.altitudeFilter.minFt);
    altMax.value = String(s.altitudeFilter.maxFt);
    altOut.textContent = `${s.altitudeFilter.minFt.toLocaleString('en-US')} to ${s.altitudeFilter.maxFt.toLocaleString('en-US')} ft MSL`;
    for (const b of [b2, b3]) b.setAttribute('aria-pressed', String(b.dataset.mode === s.mode));
    terrainBtn.setAttribute('aria-pressed', String(!!s.terrain && s.mode === '3d'));
    terrainBtn.disabled = s.mode !== '3d';
  }

  time.addEventListener('input', () => store.setSettings({ timeMs: baseMs + Number(time.value) * 60000 }));
  nowBtn.addEventListener('click', () => {
    baseMs = Date.now();
    store.setSettings({ timeMs: baseMs });
  });
  exag.addEventListener('input', () => store.setSettings({ exaggeration: Number(exag.value) }));
  altMin.addEventListener('input', () => {
    const minFt = Number(altMin.value);
    store.setSettings({ altitudeFilter: { minFt, maxFt: Math.max(minFt, settings().altitudeFilter.maxFt) } });
  });
  altMax.addEventListener('input', () => {
    const maxFt = Number(altMax.value);
    store.setSettings({ altitudeFilter: { minFt: Math.min(maxFt, settings().altitudeFilter.minFt), maxFt } });
  });
  b2.addEventListener('click', () => store.setSettings({ mode: '2d' }));
  b3.addEventListener('click', () => store.setSettings({ mode: '3d' }));
  terrainBtn.addEventListener('click', () => store.setSettings({ terrain: !settings().terrain }));
  moreBtn.addEventListener('click', () => moreBtn.setAttribute('aria-expanded', String(bar.classList.toggle('tb-open'))));
  aboutBtn.addEventListener('click', () => store.set({ aboutOpen: true }));

  // "Now" stays now: while the slider sits at 0, the clock follows real time, so active-now filtering does not freeze at page load.
  const tick = window.setInterval(() => {
    const s = settings();
    if (Math.abs(s.timeMs - baseMs) < STEP_MIN * 60000) {
      baseMs = Date.now();
      store.setSettings({ timeMs: baseMs });
    }
  }, 60_000);

  const off = store.subscribe(paint);
  paint();
  return () => {
    off();
    window.clearInterval(tick);
    bar.remove();
  };
};

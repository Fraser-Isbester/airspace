/**
 * Map buttons: zoom in and out, tilt more and less, a compass that turns the map north-up, reset view, and
 * show my location.
 *
 * Everything here except the location button can also be done with gestures or keys; the buttons are for touch
 * screens, where the gestures are not discoverable, and for anyone who cannot make a two-finger gesture.
 */
import './ui.css';
import './map-controls.css';
import { DEFAULT_3D_PITCH_DEG } from '../scene/camera';
import type { UiMount, ViewState } from '../types';
import { h } from './dom';

const TILT_STEP_DEG = 15;
/** Closest the location button zooms out to: about a metro area. A closer current zoom is kept. */
export const LOCATE_MIN_ZOOM = 9;
const LOCATE_LABEL = 'Show my location';
const LOCATE_BUSY_LABEL = 'Finding your location';
const LOCATE_FAILED_LABEL = 'Location unavailable';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** A ring with four ticks, drawn with DOM calls so no markup string is parsed. */
function locateIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('class', 'mc-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const ring = document.createElementNS(SVG_NS, 'circle');
  ring.setAttribute('cx', '9');
  ring.setAttribute('cy', '9');
  ring.setAttribute('r', '4.5');
  const ticks = document.createElementNS(SVG_NS, 'path');
  ticks.setAttribute('d', 'M9 1.5v3M9 13.5v3M1.5 9h3M13.5 9h3');
  svg.append(ring, ticks);
  return svg;
}

/** The copy of `lon` (plus or minus whole turns) nearest `near`, so the map does not fly the long way round. */
function nearestLon(lon: number, near: number): number {
  return lon + 360 * Math.round((near - lon) / 360);
}

export const mountMapControls: UiMount = (root, { store, scene }) => {
  let view: ViewState | null = null;
  let mounted = true;
  const btn = (label: string, text: string, act: (v: ViewState) => Partial<ViewState>, keys?: string) => {
    const b = h('button', { type: 'button', class: 'mc-btn', 'aria-label': label, title: label, 'aria-keyshortcuts': keys }, text);
    b.addEventListener('click', () => view && scene.setView(act(view), true));
    return b;
  };
  const needle = h('span', { class: 'mc-needle', 'aria-hidden': 'true' }, '▲');
  const north = h('button', { type: 'button', class: 'mc-btn', 'aria-label': 'Turn north up', title: 'Turn north up' }, needle);
  north.addEventListener('click', () => scene.setView({ bearingDeg: 0 }, true));
  // The key names match the map's own key handling in scene/camera.ts, which applies while the map has focus.
  const steeper = btn('Tilt more', '⌃', (v) => ({ pitchDeg: v.pitchDeg + TILT_STEP_DEG }), 'Shift+ArrowUp');
  const flatter = btn('Tilt less', '⌄', (v) => ({ pitchDeg: v.pitchDeg - TILT_STEP_DEG }), 'Shift+ArrowDown');

  // Reset: north up and the starting tilt for the current mode. The centre and zoom stay where they are.
  const reset = h('button', { type: 'button', class: 'mc-btn mc-gap', 'aria-label': 'Reset view', title: 'Reset view' },
    h('span', { 'aria-hidden': 'true' }, '⌂'));
  reset.addEventListener('click', () => {
    const flat = store.get().settings.mode === '2d';
    scene.setView({ bearingDeg: 0, pitchDeg: flat ? 0 : DEFAULT_3D_PITCH_DEG }, true);
  });

  const geo: Geolocation | undefined = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
  let locate: HTMLButtonElement | null = null;
  if (geo && typeof geo.getCurrentPosition === 'function') {
    const b = h('button', { type: 'button', class: 'mc-btn', 'aria-label': LOCATE_LABEL, title: LOCATE_LABEL }, locateIcon());
    locate = b;
    let busy = false;
    const label = (text: string, failed: boolean): void => {
      b.setAttribute('aria-label', text);
      b.title = text;
      b.classList.toggle('mc-failed', failed);
    };
    const done = (text: string, failed: boolean): void => {
      busy = false;
      b.removeAttribute('aria-busy');
      label(text, failed);
    };
    b.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      b.setAttribute('aria-busy', 'true');
      label(LOCATE_BUSY_LABEL, false);
      try {
        geo.getCurrentPosition(
          (pos) => {
            if (!mounted) return;
            const { longitude, latitude } = pos.coords;
            if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return done(LOCATE_FAILED_LABEL, true);
            done(LOCATE_LABEL, false);
            try {
              scene.setView({
                lon: view ? nearestLon(longitude, view.lon) : longitude,
                lat: latitude,
                zoom: Math.max(view?.zoom ?? 0, LOCATE_MIN_ZOOM),
              }, true);
            } catch {
              label(LOCATE_FAILED_LABEL, true);
            }
          },
          () => {
            if (mounted) done(LOCATE_FAILED_LABEL, true);
          },
          { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 },
        );
      } catch {
        done(LOCATE_FAILED_LABEL, true);
      }
    });
  }

  const box = h('div', { class: 'mc', role: 'group', 'aria-label': 'Map controls' },
    btn('Zoom in', '+', (v) => ({ zoom: v.zoom + 1 }), '+'),
    btn('Zoom out', '−', (v) => ({ zoom: v.zoom - 1 }), '-'),
    north, steeper, flatter, reset, locate);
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
    mounted = false;
    offView?.();
    offStore();
    box.remove();
  };
};

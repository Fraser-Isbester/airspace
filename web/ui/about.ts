/**
 * "About the data" panel. Owner: W10.
 *
 * Opens on `store.aboutOpen`; lists each layer's source and data date, what is NOT shown (PLAN 3.5), the
 * not-for-navigation disclaimer and the Esri-hosting note (PLAN section 9 item 4).
 */
import './ui.css';
import type { Manifest } from '../../shared/contract';
import type { UiMount } from '../types';
import { fmtDate, h } from './dom';

export const NOT_SHOWN: readonly string[] = [
  'ATC sector boundaries',
  'Controlled Firing Areas',
  'ATCAAs (Air Traffic Control Assigned Airspace)',
  'Stadium TFR geometry (only the NOTAM text exists as an official source)',
  'Class E7 (offshore) airspace',
];

export const mountAbout: UiMount = (root, { store, data }) => {
  const dialog = h('div', { class: 'about', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'about-title', hidden: true, tabindex: -1 });
  root.append(dialog);
  let lastFocus: Element | null = null;

  function render(): void {
    const manifest: Manifest | null = data.manifest();
    const close = h('button', { type: 'button', class: 'dp-close', 'aria-label': 'Close' }, '×');
    close.addEventListener('click', () => store.set({ aboutOpen: false }));
    const body = h('div', { class: 'about-body' },
      h('div', { class: 'about-head' }, h('h2', { id: 'about-title' }, 'About the data'), close),
      h('p', { class: 'about-warn' },
        'Not for navigation. This is an informational view of public US government data and may be incomplete or out of date. Check official sources, current NOTAMs and charts before flight.'),
      h('h3', {}, 'Not shown, no official source'),
      h('ul', {}, ...NOT_SHOWN.map((t) => h('li', {}, t))),
      h('h3', {}, 'Hosting'),
      h('p', {}, 'FAA charts and the FAA aeronautical layers are FAA data hosted on Esri ArcGIS Online. The default basemap avoids USGS Topo, which credits Natural Earth among its inputs.'),
      h('h3', {}, 'Terrain'),
      h('p', {}, 'The optional terrain takes ground heights from the open Terrain Tiles data set hosted on AWS, not from a government server. Its United States heights are derived from the USGS 3D Elevation Program. The USGS elevation service itself answers too slowly to drape a map.'),
      h('h3', {}, 'Sources'));
    if (!manifest) body.append(h('p', {}, 'Layer list not loaded yet.'));
    else {
      const ul = h('ul', { class: 'about-sources' });
      for (const g of manifest.groups) for (const l of g.layers) {
        let date = '';
        try { date = fmtDate(data.status(l.id).dataDate); } catch { /* status not available yet */ }
        ul.append(h('li', {}, h('strong', {}, l.title), ': ', `${l.source.publisher}, `,
          h('a', { href: l.source.url, target: '_blank', rel: 'noopener noreferrer' }, l.source.name),
          ` · ${l.source.cadence}`, date ? ` · fetched ${date}` : '', l.enabled ? '' : ' · unavailable'));
      }
      body.append(ul);
    }
    dialog.replaceChildren(body);
  }

  function paint(): void {
    const open = store.get().aboutOpen;
    if (open === !dialog.hidden) return;
    dialog.hidden = !open;
    root.classList.toggle('about-open', open);
    if (open) {
      lastFocus = document.activeElement;
      render();
      dialog.querySelector<HTMLElement>('.dp-close')?.focus();
    } else (lastFocus as HTMLElement | null)?.focus?.();
  }

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && store.get().aboutOpen) store.set({ aboutOpen: false });
  };
  document.addEventListener('keydown', onKey);
  const off = store.subscribe(paint);
  const offManifest = data.on('manifest', () => { if (store.get().aboutOpen) render(); });
  paint();
  return () => {
    off();
    offManifest();
    document.removeEventListener('keydown', onKey);
    dialog.remove();
  };
};

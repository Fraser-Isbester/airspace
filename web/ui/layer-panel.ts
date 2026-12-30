/**
 * Layer panel. Owner: W10.
 *
 * A floating, collapsible card: presets on top, a filter box, then one collapsible group per manifest group with
 * an "n on" count and a group switch. Each row is a switch, swatch, name and load state; opacity and the source
 * line sit behind the row's disclosure button. `enabled: false` layers are shown disabled as unavailable.
 * Writes only through `deps.store`.
 */
import './ui.css';
import type { LayerDef, Manifest } from '../../shared/contract';
import { BASE_LAYER_IDS } from '../../shared/layers';
import type { LayerLoadState, LayerStatus, LayerUiState, UiMount } from '../types';
import { inkFor } from '../ink';
import { fmtDate, h } from './dom';

const STATE_TEXT: Record<LayerLoadState, string> = {
  off: '',
  idle: '',
  loading: 'loading…',
  partial: 'partial data',
  ready: 'loaded',
  stale: 'stale, refreshing',
  failed: 'failed, retrying',
  unavailable: 'unavailable',
  'zoom-in': 'zoom in to load',
};

/** Presets leave this group alone: the basemap is a separate choice from what is drawn on it. */
const BASEMAP_GROUP = 'basemap';

/** `layers: null` means the manifest defaults. */
export const PRESETS: { id: string; title: string; layers: readonly string[] | null }[] = [
  { id: 'essentials', title: 'Essentials', layers: null },
  {
    id: 'vfr',
    title: 'VFR',
    layers: ['class-b', 'class-c', 'class-d', 'class-e-surface', 'mode-c', 'sua-p', 'sua-r', 'sua-w', 'sua-a', 'sua-moa', 'tfr', 'boundary-adiz', 'airports'],
  },
  {
    id: 'ifr',
    title: 'IFR',
    layers: ['class-b', 'class-c', 'airways-low', 'navaids', 'fixes', 'boundary-artcc-l', 'sua-p', 'sua-r', 'tfr', 'airports'],
  },
  {
    id: 'restricted',
    title: 'Restrictions',
    layers: ['sua-p', 'sua-r', 'sua-w', 'sua-a', 'sua-moa', 'mtr', 'tfr', 'boundary-adiz', 'boundary-nsa', 'boundary-sata', 'boundary-def', 'uas-nsr', 'notam'],
  },
  { id: 'weather', title: 'Weather', layers: ['wx-airsigmet', 'wx-gairmet', 'wx-cwa', 'wx-radar'] },
  { id: 'clear', title: 'Clear', layers: [] },
];

const isBase = (id: string): boolean => (BASE_LAYER_IDS as readonly string[]).includes(id);

interface Row {
  def: LayerDef;
  groupId: string;
  el: HTMLElement;
  state: HTMLElement;
  box: HTMLInputElement;
  range: HTMLInputElement;
  src: HTMLElement;
}
interface Group {
  id: string;
  el: HTMLDetailsElement;
  count: HTMLElement;
  master: HTMLInputElement | null;
  rows: Row[];
}

export const mountLayerPanel: UiMount = (root, { store, data }) => {
  const rows = new Map<string, Row>();
  const groups: Group[] = [];
  const presetButtons = new Map<string, HTMLButtonElement>();
  const narrow = typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;

  const body = h('div', { class: 'lp-body', id: 'lp-body' });
  const collapse = h('button', { type: 'button', class: 'lp-collapse', 'aria-controls': 'lp-body', 'aria-expanded': 'true', title: 'Show or hide layers' }, 'Layers');
  const summary = h('span', { class: 'lp-summary' });
  const container = h('div', { class: 'lp' }, h('div', { class: 'lp-head' }, collapse, summary), body);
  root.append(container);
  let offManifest: (() => void) | undefined;

  function setCollapsed(c: boolean): void {
    container.dataset.collapsed = String(c);
    collapse.setAttribute('aria-expanded', String(!c));
    body.hidden = c;
  }
  collapse.addEventListener('click', () => setCollapsed(!body.hidden));
  setCollapsed(narrow);

  const uiState = (def: LayerDef): LayerUiState =>
    store.get().layers[def.id] ?? { enabled: def.defaultOn && def.enabled, opacity: 1 };
  const isOn = (def: LayerDef): boolean => def.enabled && uiState(def).enabled;

  function paintStatus(def: LayerDef, st: LayerStatus | undefined): void {
    const row = rows.get(def.id)!;
    const on = uiState(def).enabled;
    const state: LayerLoadState = !def.enabled ? 'unavailable' : !on ? 'off' : (st?.state ?? 'idle');
    const text = STATE_TEXT[state];
    row.state.textContent = st?.message && on && state !== 'ready' ? [text, st.message].filter(Boolean).join(': ') : text;
    row.state.title = row.state.textContent;
    row.state.dataset.state = state;
    const date = on || st?.dataDate ? fmtDate(st?.dataDate) : '';
    row.src.textContent = '';
    row.src.append(
      `${def.source.publisher}, `,
      def.source.url ? h('a', { href: def.source.url, target: '_blank', rel: 'noopener noreferrer' }, def.source.name) : def.source.name,
      ` · ${def.source.cadence}`,
      date ? ` · fetched ${date}` : '',
    );
  }

  const readStatus = (id: string): LayerStatus | undefined => {
    try {
      return data.status(id);
    } catch {
      return undefined;
    }
  };

  /** The layer ids a preset switches on, limited to layers that exist and are available. */
  function presetIds(p: (typeof PRESETS)[number]): Set<string> {
    const out = new Set<string>();
    for (const [id, row] of rows) {
      if (row.groupId === BASEMAP_GROUP || !row.def.enabled) continue;
      if (p.layers ? p.layers.includes(id) : row.def.defaultOn) out.add(id);
    }
    return out;
  }

  /** One commit for the whole change: every `setLayer` call would notify each subscriber. */
  function setMany(change: (row: Row) => boolean | undefined): void {
    const layers = { ...store.get().layers };
    for (const [id, row] of rows) {
      const enabled = change(row);
      if (enabled === undefined) continue;
      layers[id] = { ...(layers[id] ?? { enabled: false, opacity: 1 }), enabled: enabled && row.def.enabled };
    }
    store.set({ layers });
  }

  function paintAll(): void {
    let total = 0;
    for (const [id, row] of rows) {
      const s = uiState(row.def);
      row.box.checked = s.enabled && row.def.enabled;
      row.el.dataset.on = String(row.box.checked);
      row.range.value = String(Math.round(s.opacity * 100));
      row.range.disabled = !row.def.enabled || !s.enabled;
      paintStatus(row.def, readStatus(id));
    }
    for (const g of groups) {
      const on = g.rows.filter((r) => isOn(r.def)).length;
      total += on;
      g.count.textContent = on ? `${on} on` : '';
      if (g.master) g.master.checked = on > 0;
    }
    summary.textContent = `${total} on`;
    for (const p of PRESETS) {
      const want = presetIds(p);
      let same = true;
      for (const [id, row] of rows) {
        if (row.groupId === BASEMAP_GROUP) continue;
        if (isOn(row.def) !== want.has(id)) same = false;
      }
      presetButtons.get(p.id)?.setAttribute('aria-pressed', String(same));
    }
  }

  function buildRow(def: LayerDef, groupId: string): Row {
    const box = h('input', { type: 'checkbox', class: 'lp-switch', id: `lp-t-${def.id}`, disabled: !def.enabled, 'data-layer': def.id });
    const swatch = h('span', { class: 'lp-swatch', 'aria-hidden': 'true' });
    swatch.style.setProperty('--on-dark', def.style.color);
    swatch.style.setProperty('--on-light', inkFor(def.style.color, true).getStyle());
    // Not a live region: one per row had a screen reader announce every load state of every layer.
    const state = h('span', { class: 'lp-state' });
    const range = h('input', { type: 'range', min: 0, max: def.kind === 'volume' ? 400 : 100, step: 5, class: 'lp-opacity', title: def.kind === 'volume' ? 'Past a quarter of the way the fill goes from its normal tint toward solid' : undefined, 'aria-label': `${def.title} opacity` });
    const src = h('div', { class: 'lp-src' });
    const extra = h('div', { class: 'lp-extra', id: `lp-x-${def.id}`, hidden: true },
      h('label', { class: 'lp-opacity-line' }, h('span', {}, 'Opacity'), range), src);
    const more = h('button', {
      type: 'button', class: 'lp-more', 'aria-expanded': 'false', 'aria-controls': extra.id,
      'aria-label': `${def.title}: opacity and source`, title: 'Opacity and source',
    }, '⋯');
    more.addEventListener('click', () => {
      extra.hidden = !extra.hidden;
      more.setAttribute('aria-expanded', String(!extra.hidden));
    });
    const label = h('label', { for: box.id, class: 'lp-name' }, swatch, h('span', { class: 'lp-title' }, def.title));
    const el = h('div', { class: 'lp-row', 'data-layer': def.id }, h('div', { class: 'lp-line' }, box, label, state, more), extra);
    box.addEventListener('change', () => {
      const on = box.checked; // store updates repaint the boxes, so read it once
      if (on && isBase(def.id)) {
        for (const other of BASE_LAYER_IDS) if (other !== def.id) store.setLayer(other, { enabled: false });
      }
      store.setLayer(def.id, { enabled: on });
    });
    range.addEventListener('input', () => store.setLayer(def.id, { opacity: Number(range.value) / 100 }));
    return { def, groupId, el, state, box, range, src };
  }

  function build(manifest: Manifest): void {
    body.replaceChildren();
    rows.clear();
    groups.length = 0;
    presetButtons.clear();

    const presets = h('div', { class: 'lp-presets', role: 'group', 'aria-label': 'Layer presets' });
    for (const p of PRESETS) {
      const b = h('button', { type: 'button', class: 'lp-preset', 'aria-pressed': 'false', 'data-preset': p.id }, p.title);
      b.addEventListener('click', () => {
        const want = presetIds(p);
        setMany((row) => (row.groupId === BASEMAP_GROUP ? undefined : want.has(row.def.id)));
      });
      presetButtons.set(p.id, b);
      presets.append(b);
    }
    const filter = h('input', { type: 'search', class: 'lp-filter', placeholder: 'Find a layer', 'aria-label': 'Find a layer', 'aria-keyshortcuts': '/' });
    const list = h('div', { class: 'lp-list' });
    const none = h('p', { class: 'lp-note', role: 'status' }, 'No layers match.');
    body.append(presets, filter, list);

    manifest.groups.forEach((g, i) => {
      const count = h('span', { class: 'lp-count' });
      // The basemap group holds one-at-a-time base layers, so a switch for the whole group would be wrong there.
      const master = g.id === BASEMAP_GROUP
        ? null
        : h('input', { type: 'checkbox', class: 'lp-switch', 'aria-label': `${g.title}: all layers` });
      const el = h('details', { class: 'lp-group', 'data-group': g.id },
        h('summary', {}, h('span', { class: 'lp-gtitle', id: `lp-g-${g.id}` }, g.title), count, master));
      el.open = i === 0;
      const group: Group = { id: g.id, el, count, master, rows: [] };
      for (const def of g.layers) {
        const row = buildRow(def, g.id);
        rows.set(def.id, row);
        group.rows.push(row);
        el.append(row.el);
      }
      master?.addEventListener('click', (e) => e.stopPropagation()); // do not open or close the group
      master?.addEventListener('change', () => {
        const on = master.checked;
        // Switching a group on brings back its default layers, or all of them when it has no defaults.
        const anyDefault = group.rows.some((r) => r.def.defaultOn);
        setMany((row) => (row.groupId !== g.id ? undefined : on && (!anyDefault || row.def.defaultOn)));
      });
      groups.push(group);
      list.append(el);
    });

    const openBefore = new Map<Group, boolean>();
    const runFilter = (): void => {
      const q = filter.value.trim().toLowerCase();
      let any = 0;
      for (const g of groups) {
        if (q && !openBefore.has(g)) openBefore.set(g, g.el.open);
        let shown = 0;
        for (const r of g.rows) {
          const hit = !q || r.def.title.toLowerCase().includes(q) || g.el.dataset.group!.includes(q);
          r.el.hidden = !hit;
          if (hit) shown++;
        }
        any += shown;
        g.el.hidden = shown === 0;
        if (q) g.el.open = shown > 0;
        else if (openBefore.has(g)) g.el.open = openBefore.get(g)!;
      }
      if (!q) openBefore.clear();
      if (q && any === 0) list.after(none);
      else none.remove();
    };
    filter.addEventListener('input', runFilter);
    filter.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !filter.value) return;
      e.stopPropagation(); // the same key closes the detail panel; here it only clears the box
      filter.value = '';
      runFilter();
    });
    paintAll();
  }

  const offStore = store.subscribe(() => paintAll());
  const offStatus = data.on('status', (st) => {
    const row = rows.get(st.layerId);
    if (row) paintStatus(row.def, st);
  });
  const existing = data.manifest();
  if (existing) build(existing);
  else {
    body.append(h('p', { class: 'lp-note' }, 'Loading layers…'));
    offManifest = data.on('manifest', (m) => {
      build(m);
      offManifest?.();
      offManifest = undefined;
    });
  }

  /** "/" from anywhere but a text field opens the panel and puts the cursor in the filter box. */
  const onSlash = (e: KeyboardEvent): void => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target as HTMLElement | null;
    if (t && typeof t.closest === 'function') {
      const tag = t.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable || t.closest('[contenteditable]:not([contenteditable="false"])')) return;
    }
    const filter = body.querySelector<HTMLInputElement>('.lp-filter');
    if (!filter) return;
    e.preventDefault();
    if (body.hidden) setCollapsed(false);
    filter.focus();
  };
  document.addEventListener('keydown', onSlash);

  return () => {
    offStore();
    offStatus();
    offManifest?.();
    document.removeEventListener('keydown', onSlash);
    container.remove();
  };
};

/**
 * Detail panel and picking glue. Owner: W10.
 *
 * Registers `scene.onPick`, writes `store.selection`, renders every hit (overlapping volumes list all) with the
 * true floor and ceiling (`raw` plus reference, never `drawRange`), times, source and data date, enrichment.
 * For a TFR, asks `data.loadTfrDetail(notamId)`.
 */
import './ui.css';
import type { Limit } from '../../shared/contract';
import type { JoinedFeature, PickHit, UiMount } from '../types';
import { fmtDate, fmtFt, h } from './dom';

export function formatLimit(l: Limit | undefined, groundFt?: number): string {
  if (!l) return 'not given';
  const raw = l.raw?.trim();
  let text = raw || (l.ft == null ? 'unlimited' : `${fmtFt(l.ft)} ${l.ref}`);
  if (raw && !raw.toUpperCase().includes(l.ref) && l.ref !== 'UNL') text += ` (${l.ref})`;
  if (l.ft != null && (l.ref === 'AGL' || l.ref === 'SFC') && groundFt) text += `, about ${fmtFt(l.ft + groundFt)} MSL over ${fmtFt(groundFt)} ground`;
  return text;
}

function timesText(f: JoinedFeature): string[] {
  const p = f.properties;
  const out: string[] = [];
  if (p.times?.text) out.push(p.times.text);
  else if (p.times?.start || p.times?.end) out.push(`${p.times.start ?? '?'} to ${p.times.end ?? 'open ended'}`);
  for (const w of p.windows ?? []) out.push(`${w.start ?? 'start'} to ${w.end ?? 'open ended'} UTC`);
  return out;
}

export const mountDetailPanel: UiMount = (root, { store, data, scene }) => {
  const panel = h('div', { class: 'dp', hidden: true, role: 'region', 'aria-label': 'Selected airspace', tabindex: -1 });
  root.append(panel);
  const requested = new Set<string>();
  /** TFR ids whose detail is on its way: the panel says so instead of showing a floor and ceiling that are not there. */
  const loading = new Set<string>();

  function renderHit(hit: PickHit, manifestTitle: (id: string) => string | undefined): HTMLElement {
    const p = hit.feature.properties;
    const dl = h('dl', { class: 'dp-dl' });
    const add = (k: string, ...v: (Node | string)[]) => dl.append(h('dt', {}, k), h('dd', {}, ...v));
    if (p.type) add('Class / type', p.type);
    if (p.lower || p.upper) {
      add('Floor', formatLimit(p.lower, p.groundFt));
      add('Ceiling', formatLimit(p.upper, p.groundFt));
    }
    for (const t of timesText(hit.feature)) add('Times', t);
    for (const [piece, attrs] of Object.entries(p.enriched ?? {})) {
      add(piece, Object.entries(attrs).map(([k, v]) => `${k}: ${v}`).join(', '));
    }
    if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) add(k, String(v));
    const s = p.source;
    if (s) {
      add('Source', `${s.pieceId}, fetched ${fmtDate(s.fetchedAt)}`, s.partial ? ` (partial: ${s.partial})` : '');
    }
    const title = p.name || p.ident || p.id;
    if (hit.layerId === 'tfr' && p.notamId && !p.fromDetail && loading.has(p.notamId)) add('Details', 'Loading floor, ceiling and times…');
    return h('article', { class: 'dp-hit', 'data-layer': hit.layerId },
      h('h3', {}, title),
      h('p', { class: 'dp-layer' }, manifestTitle(hit.layerId) ?? hit.layerId, p.ident && p.ident !== title ? ` · ${p.ident}` : ''),
      dl);
  }

  function render(): void {
    const hits = store.get().selection;
    panel.replaceChildren();
    panel.hidden = hits.length === 0;
    if (!hits.length) return;
    const m = data.manifest();
    const titles = new Map<string, string>();
    for (const g of m?.groups ?? []) for (const l of g.layers) titles.set(l.id, l.title);
    const close = h('button', { type: 'button', class: 'dp-close', 'aria-label': 'Close details', 'aria-keyshortcuts': 'Escape' }, '×');
    close.addEventListener('click', () => store.set({ selection: [] }));
    panel.append(h('div', { class: 'dp-head' },
      h('span', { class: 'dp-count', 'aria-live': 'polite' }, hits.length === 1 ? '1 feature here' : `${hits.length} overlapping features here`), close));
    const wanted: string[] = [];
    for (const hit of hits) {
      const p = hit.feature.properties;
      if (hit.layerId === 'tfr' && p.notamId && !p.fromDetail && !requested.has(p.notamId)) {
        requested.add(p.notamId);
        loading.add(p.notamId);
        wanted.push(p.notamId);
      }
    }
    for (const hit of hits) panel.append(renderHit(hit, (id) => titles.get(id)));
    for (const id of wanted) {
      Promise.resolve(data.loadTfrDetail(id)).then(
        () => {
          loading.delete(id);
          upgradeSelection(id);
        },
        () => {
          loading.delete(id);
          requested.delete(id);
          render();
        },
      );
    }
  }

  /** The detail piece replaced the outline in the layer data: swap the open panel's hit for the per-area features. */
  function upgradeSelection(notamId: string): void {
    const sel = store.get().selection;
    const detail = data.data('tfr').features.filter((f) => f.properties.notamId === notamId && f.properties.fromDetail);
    if (!detail.length || !sel.some((x) => x.layerId === 'tfr' && x.feature.properties.notamId === notamId && !x.feature.properties.fromDetail)) {
      render();
      return;
    }
    let done = false;
    const next = sel.flatMap((x) => {
      if (x.layerId !== 'tfr' || x.feature.properties.notamId !== notamId || x.feature.properties.fromDetail) return [x];
      if (done) return [];
      done = true;
      return detail.map((f) => ({ ...x, feature: f }));
    });
    store.set({ selection: next });
  }

  const offPick = scene.onPick((hits) => store.set({ selection: hits }));
  const offStore = store.subscribe((s, prev) => { if (s.selection !== prev.selection) render(); });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && !store.get().aboutOpen && store.get().selection.length) store.set({ selection: [] });
  };
  document.addEventListener('keydown', onKey);
  render();
  return () => {
    offPick();
    offStore();
    document.removeEventListener('keydown', onKey);
    panel.remove();
  };
};

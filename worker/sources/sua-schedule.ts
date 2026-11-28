/**
 * SUA / TFR schedule feed from sua.faa.gov (PLAN 3.3). Owner: W4.
 *
 *   sua/schedule   UTC start and end, floor and ceiling in hundreds of feet, geometry.
 *
 * ttl piece. One Feature per schedule row; a SUA with several windows yields several features
 * sharing `ident`. SAA rows carry `ident = suaJoinKey(name, type)`, TFR rows (`type_class` TFR)
 * carry `notamId` so the client can join on either. `status_id` is never used as an activation
 * flag: active-now is computed in the client from the times (shared/time.ts).
 */
import type { Feature, FeatureGeometry, Limit, PieceBody } from '../../shared/contract';
import { unwrapGeometry } from '../../shared/geo';
import { suaJoinKey } from '../../shared/keys';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, UpstreamError } from './http';

export const SUA_HOST = 'sua.faa.gov';

const SCHEDULE_URL =
  `https://${SUA_HOST}/geoserver/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=SUA:schedule` +
  `&outputFormat=application/json&srsName=EPSG:4326&CQL_FILTER=${encodeURIComponent('start_time IS NOT NULL')}`;

interface Row {
  geometry: FeatureGeometry | null;
  properties: Record<string, unknown>;
}

/** Schedule altitudes are hundreds of feet with a separate AGL flag; 999 means unlimited. */
function scheduleLimit(hundreds: unknown, agl: unknown, side: 'lower' | 'upper'): Limit {
  const v = Number(hundreds);
  // An upper of 0 is the feed's placeholder on TFR rows (seen with AGL=1): a ceiling at the surface is not a limit.
  if (hundreds == null || !Number.isFinite(v) || v >= 999 || v < 0 || (side === 'upper' && v === 0)) {
    return side === 'upper' ? { ft: null, ref: 'UNL', raw: `${hundreds ?? ''} (hundreds of ft)`.trim() } : { ft: null, ref: 'SFC', raw: `${hundreds ?? ''} (hundreds of ft)`.trim() };
  }
  const isAgl = Number(agl) === 1;
  const ft = v * 100;
  const raw = `${v} ${isAgl ? 'AGL' : 'MSL'} (hundreds of ft)`;
  if (isAgl) return { ft, ref: ft === 0 ? 'SFC' : 'AGL', raw };
  // At and above 18,000 ft the altitudes are flight levels (standard pressure).
  return { ft, ref: ft >= 18000 ? 'STD' : 'MSL', raw };
}

const r5 = (n: number): number => Math.round(n * 1e5) / 1e5;
function roundCoords(c: unknown): unknown {
  return typeof c === 'number' ? r5(c) : (c as unknown[]).map(roundCoords);
}

export function normalizeScheduleRow(row: Row): Feature | null {
  const p = row.properties;
  const rowId = p.id;
  const name = typeof p.airspace_name === 'string' ? p.airspace_name.trim() : '';
  const start = typeof p.start_time === 'string' ? p.start_time : '';
  if ((typeof rowId !== 'number' && typeof rowId !== 'string') || !name || !start) return null;
  const type = typeof p.airspace_type === 'string' ? p.airspace_type : '';
  const isTfr = p.type_class === 'TFR';
  const id = `sua/schedule#${rowId}`;
  const times: { start: string; end?: string } = { start };
  if (typeof p.end_time === 'string' && p.end_time) times.end = p.end_time;
  const attrs: Record<string, string | number> = {};
  const put = (k: string, v: unknown): void => {
    if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) attrs[k] = v as string | number;
  };
  put('schedId', p.sched_id);
  put('agency', p.agency_abbr);
  put('center', p.center_abbr);
  put('state', p.state);
  put('typeClass', p.type_class);
  const geometry = row.geometry ? ({ ...unwrapGeometry(row.geometry), coordinates: roundCoords(unwrapGeometry(row.geometry).coordinates) } as FeatureGeometry) : null;
  return {
    type: 'Feature',
    id,
    geometry,
    properties: {
      id,
      layer: 'sua-scheduled',
      ...(isTfr ? { notamId: name } : { ident: suaJoinKey(name, type) }),
      name,
      type,
      lower: scheduleLimit(p.low_altitude, p.low_altitude_agl, 'lower'),
      upper: scheduleLimit(p.high_altitude, p.high_altitude_agl, 'upper'),
      times,
      attrs,
    },
  };
}

export const suaScheduleSource: PieceSource<Record<string, never>> = {
  name: 'sua-schedule',
  host: SUA_HOST,
  match: (pieceId) => (pieceId === 'sua/schedule' ? {} : null),
  checkIntervalMs: () => 4 * 60_000,
  async version(): Promise<string | null> {
    return null;
  },
  async load(_p: Record<string, never>, ctx: SourceContext): Promise<PieceBody> {
    const json = await fetchJson<{ features?: Row[]; totalFeatures?: number }>(ctx, SCHEDULE_URL);
    if (!json || !Array.isArray(json.features)) throw new UpstreamError('schedule: no features array');
    if (typeof json.totalFeatures === 'number' && json.features.length < json.totalFeatures) {
      throw new UpstreamError(`schedule truncated: ${json.features.length} of ${json.totalFeatures}`);
    }
    const features = json.features.map(normalizeScheduleRow).filter((f): f is Feature => f !== null);
    if (features.length === 0) throw new UpstreamError('schedule: no usable rows');
    const iso = ctx.now().toISOString();
    return { piece: 'sua/schedule', version: iso, fetchedAt: iso, features };
  },
};

/**
 * State outlines from Census TIGERweb (PLAN 3.4). Owner: W5.
 *
 *   outline/20m  (MapServer/9, 297 KB, zoom < 6)    outline/5m  (MapServer/8, 1.9 MB, zoom >= 6)
 *
 * Version: 1 year ttl (version() returns null, checkIntervalMs is a year). One Feature per state,
 * `Polygon`/`MultiPolygon`, `type: 'STATE'`, `name`, `ident` = state abbreviation, longitudes
 * unwrapped (D9; the Aleutians cross 180). Coordinates are rounded to 5 decimals (about 1 m).
 */
import type { Feature, FeatureGeometry, PieceBody } from '../../shared/contract';
import { unwrapGeometry } from '../../shared/geo';
import { layerIdForPiece } from '../../shared/layers';
import type { PieceSource, SourceContext } from '../pieces/source';
import { fetchJson, UpstreamError } from './http';

export const CENSUS_HOST = 'tigerweb.geo.census.gov';
export interface CensusParams {
  resolution: '20m' | '5m';
}

const MAPSERVER = `https://${CENSUS_HOST}/arcgis/rest/services/Generalized_ACS2025/State_County/MapServer`;
const LAYER_ID: Record<CensusParams['resolution'], number> = { '20m': 9, '5m': 8 };
/** 50 states + DC + PR is 52; anything much smaller is a truncated answer. */
const MIN_STATES = 50;

type Coords = number | Coords[];
function round(c: Coords): Coords {
  return typeof c === 'number' ? Math.round(c * 1e5) / 1e5 : c.map(round);
}

/** Pure: TIGERweb GeoJSON (outSR=4326) to a PieceBody. Exported for tests. */
export function normalizeCensus(resolution: CensusParams['resolution'], raw: unknown, fetchedAt: string): PieceBody {
  const pieceId = `outline/${resolution}`;
  const layer = layerIdForPiece(pieceId) ?? 'outline-states';
  const coll = raw as { features?: unknown; exceededTransferLimit?: boolean; error?: unknown } | null;
  if (!coll || !Array.isArray(coll.features)) {
    throw new UpstreamError(`${pieceId}: no features in answer${coll?.error ? ` (${JSON.stringify(coll.error).slice(0, 120)})` : ''}`);
  }
  if (coll.exceededTransferLimit) throw new UpstreamError(`${pieceId}: answer truncated by the server`);
  const features: Feature[] = [];
  for (const f of coll.features as { properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: Coords } }[]) {
    const g = f.geometry;
    if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon') || !g.coordinates) continue;
    const p = f.properties ?? {};
    const abbr = typeof p.STUSAB === 'string' ? p.STUSAB : undefined;
    const geoid = String(p.GEOID ?? abbr ?? features.length);
    const geometry = unwrapGeometry({ type: g.type, coordinates: round(g.coordinates) } as FeatureGeometry);
    features.push({
      type: 'Feature',
      geometry,
      properties: {
        id: `${pieceId}#${geoid}`,
        layer,
        ...(abbr ? { ident: abbr } : {}),
        ...(typeof p.NAME === 'string' ? { name: p.NAME } : {}),
        type: 'STATE',
      },
    });
  }
  if (features.length < MIN_STATES) {
    throw new UpstreamError(`${pieceId}: only ${features.length} states in answer`);
  }
  return { piece: pieceId, version: fetchedAt, fetchedAt, features };
}

export const censusSource: PieceSource<CensusParams> = {
  name: 'census',
  host: CENSUS_HOST,
  match(pieceId) {
    const m = /^outline\/(20m|5m)$/.exec(pieceId);
    return m ? { resolution: m[1] as CensusParams['resolution'] } : null;
  },
  checkIntervalMs: () => 365 * 24 * 3600_000,
  async version(): Promise<string | null> {
    return null;
  },
  async load(p: CensusParams, ctx: SourceContext): Promise<PieceBody> {
    const q = new URLSearchParams({
      where: '1=1',
      outFields: 'STUSAB,NAME,GEOID',
      outSR: '4326',
      returnGeometry: 'true',
      f: 'geojson',
    });
    const raw = await fetchJson<unknown>(ctx, `${MAPSERVER}/${LAYER_ID[p.resolution]}/query?${q}`);
    return normalizeCensus(p.resolution, raw, ctx.now().toISOString());
  },
};

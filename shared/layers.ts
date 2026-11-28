/**
 * The manifest data: every layer from PLAN.md sections 3, 4 and 6. Complete (W0).
 * Packages read this; they never edit it. A missing layer or piece is reported back.
 *
 * Zoom values are fractional Web Mercator zoom levels. Piece ids that contain
 * {lat}/{lon}/{key} are templates: the data client substitutes them, the Worker
 * registry matches them (worker/pieces/registry.ts).
 */
import type { LayerDef, Manifest, PieceRef } from './contract';

const ARC = 'https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services';
const adds = (name: string, service: string): LayerDef['source'] => ({
  publisher: 'FAA Aeronautical Information Services',
  name,
  url: `${ARC}/${service}/FeatureServer/0`,
  cadence: '56-day cycle',
});
const nasr = (name: string): LayerDef['source'] => ({
  publisher: 'FAA National Flight Data Center',
  name,
  url: 'https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/',
  cadence: '28-day cycle',
});
const tfrSource: LayerDef['source'] = {
  publisher: 'FAA',
  name: 'Temporary Flight Restrictions',
  url: 'https://tfr.faa.gov/',
  cadence: 'live, cached 3 to 5 minutes',
};
const schedSource: LayerDef['source'] = {
  publisher: 'FAA',
  name: 'Special Use Airspace schedule',
  url: 'https://sua.faa.gov/',
  cadence: 'live, cached 3 to 5 minutes',
};
const awc = (name: string): LayerDef['source'] => ({
  publisher: 'NOAA Aviation Weather Center',
  name,
  url: 'https://aviationweather.gov/data/api/',
  cadence: 'live, cached 1 to 3 minutes',
});
const usgs = (name: string): LayerDef['source'] => ({
  publisher: 'U.S. Geological Survey',
  name,
  url: 'https://basemap.nationalmap.gov/',
  cadence: 'periodic',
});
const faaChart = (name: string): LayerDef['source'] => ({
  publisher: 'FAA Aeronautical Information Services',
  name,
  url: 'https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/vfr/',
  cadence: '56-day cycle',
});

const geo = (id: string, extra: Partial<PieceRef> = {}): PieceRef => ({ role: 'geometry', id, ...extra });
const enrich = (id: string, joinKey: PieceRef['joinKey'], extra: Partial<PieceRef> = {}): PieceRef => ({
  role: 'enrich',
  id,
  joinKey,
  ...extra,
});

/** Layers whose airspace tops/bottoms use AGL ground from the airport with the same ident (D12). */
const withAirportGround = (...pieces: PieceRef[]): PieceRef[] => [...pieces, enrich('airports', 'ident')];

/** Below this zoom one 250 nm circle (the most the feed gives per request) no longer covers the view. */
const TRAFFIC_MIN_ZOOM = 7;

const USGS_TILE = (svc: string) =>
  `https://basemap.nationalmap.gov/arcgis/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`;
const FAA_TILE = (svc: string) =>
  `https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`;

/**
 * Raster templates support {z} {x} {y} and {bbox} (EPSG:3857 "minx,miny,maxx,maxy" of the tile, for WMS).
 */
export const RADAR_URL =
  'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS&version=1.3.0&request=GetMap' +
  '&layers=conus_bref_qcd&styles=&format=image/png&transparent=true&crs=EPSG:3857&width=256&height=256&bbox={bbox}';

const volume = (
  id: string,
  title: string,
  color: string,
  opacity: number,
  pieces: PieceRef[],
  source: LayerDef['source'],
  extra: Partial<LayerDef> = {},
): LayerDef => ({
  id,
  title,
  kind: 'volume',
  defaultOn: false,
  pieces,
  style: { color, opacity },
  source,
  enabled: true,
  ...extra,
});

const CLASS_SRC = adds('Class Airspace', 'Class_Airspace');
const SUA_SRC = adds('Special Use Airspace', 'Special_Use_Airspace');
const BND_SRC = adds('Boundary Airspace', 'Boundary_Airspace');

export const GROUPS: { id: string; title: string; layers: LayerDef[] }[] = [
  {
    id: 'controlled',
    title: 'Controlled',
    layers: [
      volume('class-b', 'Class B', '#2f6fed', 0.28, withAirportGround(geo('class/b')), CLASS_SRC, { defaultOn: true }),
      volume('class-c', 'Class C', '#c026a3', 0.28, withAirportGround(geo('class/c')), CLASS_SRC, { defaultOn: true }),
      volume('class-d', 'Class D', '#1d4ed8', 0.22, withAirportGround(geo('class/d')), CLASS_SRC, {
        defaultOn: true,
        minZoom: 5,
        style: { color: '#1d4ed8', opacity: 0.22, dashed: true },
      }),
      volume(
        'class-e-surface',
        'Class E surface areas and extensions',
        '#d946a8',
        0.2,
        withAirportGround(geo('class/e2'), geo('class/e3'), geo('class/e4'), geo('class/e6')),
        CLASS_SRC,
        { minZoom: 5, style: { color: '#d946a8', opacity: 0.2, dashed: true } },
      ),
      volume('class-e5-700', 'Class E from 700 ft AGL', '#e879b9', 0.1, [geo('class/e5-700')], CLASS_SRC, {
        minZoom: 5,
      }),
      volume('class-e5-other', 'Class E from 1,200 ft AGL and other', '#a78bfa', 0.08, [geo('class/e5-other')], CLASS_SRC, {
        minZoom: 4,
      }),
      volume('mode-c', 'Mode C veils', '#64748b', 0.12, [geo('class/modec')], CLASS_SRC, { minZoom: 5 }),
    ],
  },
  {
    id: 'special-use',
    title: 'Special use',
    layers: [
      volume('sua-p', 'Prohibited areas', '#dc2626', 0.35, [geo('sua/p')], SUA_SRC, { defaultOn: true }),
      volume('sua-r', 'Restricted areas', '#ef4444', 0.28, [geo('sua/r'), enrich('sua/schedule', 'ident')], SUA_SRC, {
        defaultOn: true,
      }),
      volume('sua-w', 'Warning areas', '#f97316', 0.22, [geo('sua/w'), enrich('sua/schedule', 'ident')], SUA_SRC, {
        defaultOn: false,
      }),
      volume('sua-a', 'Alert areas', '#eab308', 0.2, [geo('sua/a'), enrich('sua/schedule', 'ident')], SUA_SRC),
      volume('sua-moa', 'Military operations areas', '#f59e0b', 0.16, [geo('sua/moa'), enrich('sua/schedule', 'ident')], SUA_SRC, {
        minZoom: 4,
      }),
      volume('sua-scheduled', 'SUA scheduled / active now', '#fb7185', 0.3, [geo('sua/schedule')], schedSource),
      // Centerlines only: NASR has no altitudes and ArcGIS segments are polylines, so there is nothing to extrude.
      line('mtr', 'Military training routes', '#a16207', [geo('mtr/arcgis'), geo('nasr/mtr')], adds('Military Training Routes', 'MTRSegment'), 5),
      {
        id: 'pja',
        title: 'Parachute jump areas',
        kind: 'point',
        defaultOn: false,
        minZoom: 6,
        pieces: [geo('nasr/pja')],
        style: { color: '#14b8a6', opacity: 0.9 },
        source: nasr('Parachute Jump Areas'),
        enabled: true,
      },
    ],
  },
  {
    id: 'restrictions',
    title: 'Restrictions',
    layers: [
      volume(
        'tfr',
        'Temporary flight restrictions',
        '#e11d48',
        0.35,
        [
          geo('tfr/index'),
          enrich('sua/schedule', 'notamId'),
          { role: 'detail', id: 'tfr/detail/{key}', joinKey: 'notamId' },
        ],
        tfrSource,
        { defaultOn: true },
      ),
      {
        id: 'boundary-adiz',
        title: 'Air Defense Identification Zones',
        kind: 'outline',
        defaultOn: true,
        pieces: [geo('boundary/adiz')],
        style: { color: '#f43f5e', opacity: 0.9, dashed: true },
        source: BND_SRC,
        enabled: true,
      },
      volume('boundary-nsa', 'National security areas', '#f87171', 0.2, [geo('boundary/nsa')], BND_SRC, { minZoom: 4 }),
      volume('boundary-sata', 'SFRA, FRZ and special rules areas', '#fb923c', 0.2, [geo('boundary/sata')], BND_SRC, {
        minZoom: 4,
      }),
      volume('boundary-def', 'Defense areas', '#fca5a5', 0.2, [geo('boundary/def')], BND_SRC, { minZoom: 4 }),
      volume(
        'uas-nsr',
        'National security UAS restrictions',
        '#ef4444',
        0.3,
        [geo('uas-nsr/{lat}/{lon}', { tileDeg: 5, minZoom: 8 })],
        adds('National Security UAS Flight Restrictions', 'DoD_Mar_13'),
        { minZoom: 8 },
      ),
      volume(
        'notam',
        'General NOTAMs',
        '#facc15',
        0.3,
        [geo('notam/{lat}/{lon}', { tileDeg: 2, minZoom: 8 })],
        {
          publisher: 'FAA NOTAM Management Service',
          name: 'NMS-API NOTAMs',
          url: 'https://nms.aim.faa.gov/',
          cadence: 'live, cached 5 minutes',
        },
        { minZoom: 8 },
      ),
    ],
  },
  {
    id: 'en-route',
    title: 'En route',
    layers: [
      line('airways-low', 'Low altitude airways (V)', '#38bdf8', [geo('airways/low')], adds('ATS Routes', 'ATS_Route'), 5),
      line('airways-high', 'High altitude airways (J, Q)', '#818cf8', [geo('airways/high')], adds('ATS Routes', 'ATS_Route'), 4),
      line('airways-ocean', 'Oceanic routes', '#2dd4bf', [geo('airways/ocean')], adds('ATS Routes', 'ATS_Route'), 3),
      // The upstream geometry is the hold fix (a Point) with turn and speed attrs, so it draws as a point layer.
      { ...line('holds', 'Holding patterns', '#94a3b8', [geo('holds')], adds('Holding Patterns', 'HoldingPattern'), 7), kind: 'point' },
      outline('boundary-artcc-l', 'ARTCC (low)', '#a78bfa', [geo('boundary/artcc-l')], BND_SRC),
      outline('boundary-artcc-h', 'ARTCC (high)', '#8b5cf6', [geo('boundary/artcc-h')], BND_SRC),
      outline('boundary-fir', 'Flight information regions', '#6366f1', [geo('boundary/fir')], BND_SRC),
      outline('boundary-cta', 'Control areas (CTA)', '#7c8cf8', [geo('boundary/cta')], BND_SRC),
    ],
  },
  {
    id: 'airports-navaids',
    title: 'Airports and navaids',
    layers: [
      {
        id: 'airports',
        title: 'Airports',
        kind: 'point',
        defaultOn: true,
        minZoom: 4,
        pieces: [geo('airports'), enrich('nasr/apt', 'ident'), enrich('nasr/frq', 'ident')],
        style: { color: '#f8fafc', opacity: 0.95 },
        source: adds('Airports', 'US_Airport'),
        enabled: true,
      },
      {
        id: 'runways',
        title: 'Runways',
        kind: 'outline',
        defaultOn: false,
        minZoom: 10,
        pieces: [geo('runways')],
        style: { color: '#e2e8f0', opacity: 0.9 },
        source: adds('Runways', 'Runways'),
        enabled: true,
      },
      {
        id: 'navaids',
        title: 'NAVAIDs',
        kind: 'point',
        defaultOn: false,
        minZoom: 5,
        pieces: [geo('navaids'), enrich('nasr/nav', 'ident')],
        style: { color: '#22d3ee', opacity: 0.95 },
        source: adds('NAVAIDs', 'NAVAIDSystem'),
        enabled: true,
      },
      {
        id: 'fixes',
        title: 'Fixes and waypoints',
        kind: 'point',
        defaultOn: false,
        minZoom: 8,
        pieces: [geo('fixes')],
        style: { color: '#fbbf24', opacity: 0.9 },
        source: adds('Designated Points', 'DesignatedPoints'),
        enabled: true,
      },
    ],
  },
  {
    id: 'traffic',
    title: 'Live traffic',
    layers: [
      {
        id: 'traffic',
        title: 'Aircraft (ADS-B)',
        kind: 'point',
        defaultOn: false,
        minZoom: TRAFFIC_MIN_ZOOM,
        pieces: [geo('traffic/{key}', { minZoom: TRAFFIC_MIN_ZOOM })],
        style: { color: '#fde047', opacity: 1 },
        source: {
          publisher: 'adsb.lol community receivers (not a government source)',
          name: 'ADS-B positions',
          url: 'https://www.adsb.lol/',
          cadence: 'live, about 10 to 20 seconds behind',
        },
        enabled: true,
      },
    ],
  },
  {
    id: 'obstacles',
    title: 'Obstacles',
    layers: [
      {
        id: 'obstacles',
        title: 'Obstacles',
        kind: 'point',
        defaultOn: false,
        pieces: [
          geo('obstacles/1000', { maxZoom: 7 }),
          geo('obstacles/500/{lat}/{lon}', { tileDeg: 10, minZoom: 7, maxZoom: 10 }),
          geo('obstacles/200/{lat}/{lon}', { tileDeg: 1, minZoom: 10 }),
        ],
        style: { color: '#fb923c', opacity: 0.9 },
        source: adds('Digital Obstacle File', 'Digital_Obstacle_File'),
        enabled: true,
      },
    ],
  },
  {
    id: 'weather',
    title: 'Weather',
    layers: [
      volume('wx-airsigmet', 'SIGMET and AIRMET (international and domestic)', '#f59e0b', 0.2, [geo('wx/airsigmet')], awc('AIRSIGMET')),
      volume('wx-gairmet', 'G-AIRMET', '#38bdf8', 0.16, [geo('wx/gairmet')], awc('G-AIRMET')),
      volume('wx-cwa', 'Center weather advisories', '#c084fc', 0.2, [geo('wx/cwa')], awc('CWA')),
      {
        id: 'wx-radar',
        title: 'NEXRAD radar (CONUS)',
        kind: 'raster',
        defaultOn: false,
        pieces: [],
        raster: {
          urlTemplate: RADAR_URL,
          minZoom: 3,
          maxZoom: 10,
          attribution: 'NOAA National Weather Service',
        },
        style: { color: '#ffffff', opacity: 0.7 },
        source: {
          publisher: 'NOAA National Weather Service',
          name: 'CONUS base reflectivity',
          url: 'https://opengeo.ncep.noaa.gov/',
          cadence: 'live',
        },
        enabled: true,
      },
    ],
  },
  {
    id: 'basemap',
    title: 'Basemap and charts',
    layers: [
      raster('base-relief', 'Shaded relief', USGS_TILE('USGSShadedReliefOnly'), 0, 16, 'USGS The National Map', 0.55, usgs('Shaded Relief'), true),
      raster('base-hydro', 'Water', USGS_TILE('USGSHydroCached'), 0, 16, 'USGS The National Map', 0.5, usgs('Hydrography'), true),
      raster('base-imagery', 'Imagery', USGS_TILE('USGSImageryOnly'), 0, 16, 'USGS The National Map', 0.8, usgs('Imagery')),
      raster('base-topo', 'Topographic (credits Natural Earth)', USGS_TILE('USGSTopo'), 0, 16, 'USGS The National Map', 0.8, usgs('Topo')),
      raster('chart-sectional', 'VFR sectional chart', FAA_TILE('VFR_Sectional'), 8, 12, 'FAA Aeronautical Information Services', 0.85, faaChart('VFR Sectional')),
      raster('chart-terminal', 'VFR terminal area chart', FAA_TILE('VFR_Terminal'), 10, 12, 'FAA Aeronautical Information Services', 0.85, faaChart('VFR Terminal')),
      raster('chart-ifr-low', 'IFR area low chart', FAA_TILE('IFR_AreaLow'), 8, 12, 'FAA Aeronautical Information Services', 0.85, faaChart('IFR Area Low')),
      raster('chart-ifr-high', 'IFR high chart', FAA_TILE('IFR_High'), 7, 9, 'FAA Aeronautical Information Services', 0.85, faaChart('IFR High')),
      {
        id: 'outline-states',
        title: 'State outlines',
        kind: 'outline',
        defaultOn: true,
        pieces: [geo('outline/20m', { maxZoom: 6 }), geo('outline/5m', { minZoom: 6 })],
        style: { color: '#cbd5e1', opacity: 0.6 },
        source: {
          publisher: 'U.S. Census Bureau',
          name: 'TIGERweb Generalized ACS 2025 states',
          url: 'https://tigerweb.geo.census.gov/arcgis/rest/services/Generalized_ACS2025/State_County/MapServer',
          cadence: 'annual',
        },
        enabled: true,
      },
    ],
  },
];

function line(id: string, title: string, color: string, pieces: PieceRef[], source: LayerDef['source'], minZoom: number): LayerDef {
  return { id, title, kind: 'line', defaultOn: false, minZoom, pieces, style: { color, opacity: 0.8 }, source, enabled: true };
}
function outline(id: string, title: string, color: string, pieces: PieceRef[], source: LayerDef['source']): LayerDef {
  return { id, title, kind: 'outline', defaultOn: false, pieces, style: { color, opacity: 0.7 }, source, enabled: true };
}
function raster(
  id: string,
  title: string,
  urlTemplate: string,
  minZoom: number,
  maxZoom: number,
  attribution: string,
  opacity: number,
  source: LayerDef['source'],
  defaultOn = false,
): LayerDef {
  return {
    id,
    title,
    kind: 'raster',
    defaultOn,
    pieces: [],
    raster: { urlTemplate, minZoom, maxZoom, attribution },
    style: { color: '#ffffff', opacity },
    source,
    enabled: true,
  };
}

export const ALL_LAYERS: LayerDef[] = GROUPS.flatMap((g) => g.layers);

/** Ids of raster layers that behave as mutually exclusive base layers (one at a time). */
export const BASE_LAYER_IDS = ['base-relief', 'base-imagery', 'base-topo'] as const;

/** The only layer that depends on a Worker secret (NMS_CLIENT_ID / NMS_CLIENT_SECRET). */
export const NOTAM_LAYER_ID = 'notam';

export interface BuildManifestOptions {
  now?: Date;
  /** From worker/sources/notam.ts `notamEnabled(env)`. */
  notamEnabled?: boolean;
}

export function buildManifest(opts: BuildManifestOptions = {}): Manifest {
  const notamOn = opts.notamEnabled ?? false;
  return {
    generatedAt: (opts.now ?? new Date()).toISOString(),
    groups: GROUPS.map((g) => ({
      ...g,
      layers: g.layers.map((l) => (l.id === NOTAM_LAYER_ID ? { ...l, enabled: notamOn } : l)),
    })),
  };
}

/** Piece templates -> RegExp. {lat}/{lon} are signed integers, {key} is any non-empty string (may contain "/"). */
export function templateToRegExp(template: string): RegExp {
  const esc = template.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const body = esc
    .replace(/\{lat\}/g, '(-?\\d+)')
    .replace(/\{lon\}/g, '(-?\\d+)')
    .replace(/\{key\}/g, '(.+)');
  return new RegExp(`^${body}$`);
}

let pieceToLayer: { re: RegExp; layer: string; geometry: boolean }[] | undefined;
/**
 * The layer a concrete piece id belongs to, for `Props.layer`. A piece that is
 * geometry for one layer and enrichment for others ("airports", "sua/schedule")
 * belongs to the layer it is geometry of; enrich-only pieces ("nasr/apt") belong
 * to the first layer that lists them.
 */
export function layerIdForPiece(pieceId: string): string | undefined {
  pieceToLayer ??= ALL_LAYERS.flatMap((l) =>
    l.pieces.map((p) => ({ re: templateToRegExp(p.id), layer: l.id, geometry: p.role === 'geometry' })),
  );
  return (pieceToLayer.find((e) => e.geometry && e.re.test(pieceId)) ?? pieceToLayer.find((e) => e.re.test(pieceId)))?.layer;
}

/** Concrete id for a template: tile SW corner snapped to tileDeg; {key} verbatim. */
export function fillTemplate(template: string, vars: { lat?: number; lon?: number; key?: string }): string {
  return template
    .replace('{lat}', String(vars.lat ?? ''))
    .replace('{lon}', String(vars.lon ?? ''))
    .replace('{key}', vars.key ?? '');
}

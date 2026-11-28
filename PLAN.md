# Airspace — plan

A three.js viewer for all United States airspace: pan, zoom and tilt over the
whole country, every layer toggleable, every byte of data from an official US
government source. Served at `fraser.isbester.com/labs/airspace/`.

Status: built and verified locally (2026-11-28); not committed or deployed. Sources below were
probed live on 2026-11-27; "verified" means real data came back that day.

## 1. Decisions

| # | Decision | Why |
|---|---|---|
| D1 | One Cloudflare Worker, `airspace`, serves the SPA (Workers Static Assets) and a JSON API. Route `fraser.isbester.com/labs/airspace*`. | The labs hub only reverse-proxies to GitHub Pages. TFR, SUA-schedule, weather and NASR hosts send no CORS headers, so a server side is required. A more specific route wins over the hub's `fraser.isbester.com/*` with no change to the hub's routing. |
| D2 | The Worker loads data itself, one piece at a time, on first request. No ingest script, no build-time data bake. Cron only refreshes pieces that are already loaded. | Global rule: every feature works on a fresh deploy with no job having run. |
| D3 | A piece is one sub-layer, one tile or one record (table in §4). A miss answers `202` at once and starts a background load of that piece only. | Global rule: lazy loads are small and off the request path. Generalized ArcGIS pages took up to 32 s. |
| D4 | Blobs in R2. One `HostLoader` Durable Object per upstream host (`idFromName(host)`) holds the queue, the in-flight set and each piece's state: loaded version, `checkedAt`, failures, next retry. Both stores are private to this Worker. | R2 has no size cap and is strongly consistent. KV is not a lock and allows 1,000 writes a day on Free. `ctx.waitUntil` is capped at 30 s; a DO alarm gets 15 minutes. Keying by host is what lets the loader cap concurrency per government host (2 at a time), which per-piece objects could not. |
| D5 | The Worker normalizes every source to one feature schema (§5) before caching. | The client stays source-agnostic, and altitude sentinels and unit codes are handled once. Needs Workers Paid (see §9). |
| D6 | FAA ADDS ArcGIS FeatureServers are the primary source for static airspace. NASR 28-day CSV zips fill named gaps only. | ADDS is keyless, queryable by attribute and bbox, and can generalize geometry server-side. The NASR class-airspace shapefile is a 150 MB zip. |
| D7 | Always request ArcGIS geometry generalized (`maxAllowableOffset`, `geometryPrecision`, `outSR=4326`, trimmed `outFields`). | Ungeneralized Class Airspace is 468 MB of GeoJSON because arcs are densified. At 0.001° the whole layer is 2.5 MB gzipped. |
| D8 | Flat Web Mercator world, map-style camera with tilt, altitude on the vertical axis with an exaggeration slider. | Matches the z/x/y scheme of the USGS and FAA tile caches. A globe adds cost and nothing for a US-only view. |
| D9 | Longitudes are unwrapped into one continuous range: `lon > 20 ? lon - 360 : lon`. | Keeps Alaska's ADIZ, the Aleutians, Guam and Hawaii contiguous with CONUS with no antimeridian split. |
| D10 | Raster tiles (USGS basemap, FAA charts, NOAA radar) load straight from the government host in the browser. | Those hosts send CORS headers. No storage or Worker requests spent on them. |
| D11 | TFRs ship in v1 from `tfr.faa.gov` and `sua.faa.gov`. General NOTAMs are built behind a flag that turns on when NMS-API credentials exist as Worker secrets. | No official NOTAM source works without credentials (§3.3). |
| D12 | Proposed, see §9: AGL limits are drawn above a per-feature ground level taken from the associated airport's elevation (official, already loaded); features with no airport use 0 ft. The detail panel always shows the true limit and reference. | Drawing AGL above zero while MSL is true puts a 700 ft Class E floor thousands of feet under a Class B shelf wherever terrain is high. A DEM under every polygon (USGS 3DEP) is phase 2. |
| D13 | The client joins pieces. A layer lists its pieces with roles; enrichment and detail pieces are optional and arrive later. | Keeps every piece independently loadable. |

## 2. Architecture

```
browser (Vite + three.js SPA)
  ├─ GET /labs/airspace/api/manifest          layer + piece catalogue
  ├─ GET /labs/airspace/api/pieces/*          200 data | 202 loading | 503 failed  (ids contain slashes)
  └─ raster tiles direct: USGS, FAA charts, NOAA radar

airspace Worker
  ├─ static assets  (assets.base_path = "/labs/airspace", Vite base "/labs/airspace/")
  ├─ api router     (run_worker_first: ["/labs/airspace/api/*"])
  ├─ HostLoader     Durable Object, idFromName(upstreamHost): queue, dedupe, state, backoff, alarm
  ├─ R2 bucket      pieces/<pieceId>/<version>.json(.gz)
  └─ cron           refresh loaded pieces whose upstream version changed
```

Request path for a piece:

1. Read R2. Hit: return it. If the piece's `checkedAt` is older than its
   check interval (TTL for live feeds; 6 h for cycle-versioned layers), also
   ask the DO to revalidate in the background: it compares the upstream
   version and reloads only on change. A reload in progress or failed adds
   `X-Airspace-Stale: 1`. Freshness therefore needs no cron either.
2. Miss: ask the DO for state. Return `202 {status:"loading", retryAfterMs}`,
   or `503 {status:"failed", retryAtMs}` while a backoff is running.
3. The DO enqueues the piece unless it is queued, in flight or in backoff,
   sets an alarm and returns. The alarm drains the queue two at a time:
   fetch upstream, validate, normalize, write R2, record the version.
4. Failure: exponential backoff, 1 min doubling to a 1 h cap. The previous
   version keeps being served. Requests during backoff do not trigger a fetch.
   The alarm handler catches every error itself, so Cloudflare's automatic
   alarm retries never stack on top of this backoff.

The client polls `202` pieces with backoff and shows each layer's state
(loading, partial, stale, unavailable) in the layer panel.

Upstream bodies are validated before caching: the ArcGIS host returned HTTP
200 with ~250-byte bodies and a transient 503 during probing. Follow
`exceededTransferLimit` with `resultOffset` paging ordered by `OBJECTID`.

Worker behaviours to implement explicitly:

- Redirect bare `/labs/airspace` to `/labs/airspace/`.
- 404 anything matching the route that is not `/labs/airspace` or under
  `/labs/airspace/` (the pattern also catches `/labs/airspace-foo`).
- Pin Wrangler ≥ 4.148.0; `assets.base_path` shipped 2026-11-11. Fallback is
  nesting build output as `dist/labs/airspace/`.

## 3. Sources

All ArcGIS layers live under
`https://services6.arcgis.com/ssFJjBXIUyZDrSYZ/arcgis/rest/services/<Service>/FeatureServer/0`.
They are FAA Aeronautical Information Services data, anonymous, with
`access-control-allow-origin: *`, on a 56-day cycle (last edit 2026-10-29,
next 2026-12-24). The cache version is the layer's
`editingInfo.dataLastEditDate`.

### 3.1 Static airspace (all verified)

| Layer | Service and filter | Count | Notes |
|---|---|---|---|
| Class B | `Class_Airspace`, `LOCAL_TYPE='CLASS_B'` | 369 | One row per shelf (`SECTOR`) with its own floor and ceiling. 80 KB gzip at 0.001°. |
| Class C | `LOCAL_TYPE='CLASS_C'` | 340 | |
| Class D | `LOCAL_TYPE='CLASS_D'` | 578 | `WKHR_CODE`/`WKHR_RMK` carry part-time hours. |
| Class E surface and extensions | `CLASS_E2`, `E3`, `E4`, `E6` | 511 / 69 / 272 / 66 | One piece each. |
| Class E 700 ft | `CLASS_E5 AND LOWER_VAL=700` | 2,866 | Two pages. State-sized polygons (Texas 32k vertices). |
| Class E 1,200 ft and other | `CLASS_E5 AND LOWER_VAL<>700` | 472 | |
| Mode C veils | `TYPE_CODE='MODE-C'` | 46 | Do not filter by `CLASS`. |
| SUA: P, R, W, A, MOA | `Special_Use_Airspace` by `TYPE_CODE` | 14 / 555 / 212 / 39 / 720 | 326 KB gzip whole at 0.0005°. `TIMESOFUSE` is free text. Altitude values are strings. |
| ADIZ, NSA, SFRA/SATA, defense areas | `Boundary_Airspace`, `TYPE_CODE IN ('ADIZ','NSA','SATA','DEF')` | 13 / 16 / 40 / 8 | Includes DC SFRA and FRZ, Grand Canyon, Hudson. |
| ARTCC low / high, FIR, CTA, OCA | `Boundary_Airspace` by `TYPE_CODE`, `LEVEL_` | 21 / 22 / 44 / 47 / 2 | No vertical limits published (`-9998`); draw as outlines. |
| Airways | `ATS_Route`, by `LEVEL_` (L, U) and type | 18,447 segments | Trim fields: a page drops from 588 KB to 60 KB. Group by `IDENT`. |
| Military training routes | `MTRSegment` | 4,194 | Per-segment floor, ceiling and widths. Only 134 of 304 VR routes. |
| National security UAS restrictions | `DoD_Mar_13` (+ `Part_Time_National_Security_UAS_Flight_Restrictions`) | 2,292 (+5) | SFC to 400 ft AGL. Bbox-tiled. |
| Holding patterns | `HoldingPattern` | 549 | 68 KB. |
| Airports | `US_Airport` | 19,558 (5,283 public-use) | No tower flag. |
| Runways | `Runways` | 23,389 | Polygons. |
| NAVAIDs | `NAVAIDSystem` | 1,370 | |
| Fixes | `DesignatedPoints` | 17,228 | ~240 have null geometry; parse the `LATITUDE`/`LONGITUDE` DMS strings. |
| Obstacles | `Digital_Obstacle_File` | 662,254 | Never whole. 1° tiles, gated by zoom with `AGL>=1000` (939), `>=500` (24,569), `>=200` (201,465). |

Avoid the stale look-alike services `ATSRoute`, `DesignatedPoint` and
`Airspace` (last edited 2016).

### 3.2 NASR 28-day subscription (verified; gap-fill only)

`https://nfdc.faa.gov/webContent/28DaySub/extra/DD_Mon_YYYY_<PROD>_CSV.zip`,
no auth, no CORS. `HEAD` returns 503 on this host; probe with
`GET` + `Range: bytes=0-0`. Cycle dates are `2026-11-26 + 28n` days; compute
them, and fall back to scraping the "Current" link on the NASR index page.
The `external-api.faa.gov/apra` edition API was one cycle stale.

| Product | Zip | Used for |
|---|---|---|
| `APT` | 8.5 MB (46 MB unzipped) | Tower flag (`TWR_TYPE_CODE`, 737 towered), public/private use. Read only `APT_BASE.csv`; join `ARPT_ID` to ArcGIS `IDENT`. |
| `FRQ`, `NAV` | 1.4 MB, 0.7 MB | Tower, approach and CTAF frequencies; NAVAID frequencies. |
| `MTR` | 0.95 MB | The 170 VR routes missing from ArcGIS. |
| `PJA` | 0.48 MB | Parachute jump areas (682), drawn as point plus radius. |

### 3.3 TFRs and NOTAMs

| Source | URL | State |
|---|---|---|
| TFR list | `https://tfr.faa.gov/tfrapi/getTfrList` (and `/noShapeTfrList`) | Verified. 56 TFRs, 16 KB. 12 have no shape; list them, do not map them. |
| TFR outlines | `https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&outputFormat=application/json&srsName=EPSG:4326` | Verified. 53 polygons, 67 KB. No altitudes or times. |
| TFR and SUA schedule | `https://sua.faa.gov/geoserver/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=SUA:schedule&outputFormat=application/json&srsName=EPSG:4326&CQL_FILTER=start_time IS NOT NULL` | Verified. 311 rows, 895 KB: UTC start and end, floor and ceiling in hundreds of feet, geometry. Its 56 TFR rows match the list exactly. Drives "TFRs" and "SUA scheduled / active now". |
| TFR detail | `https://tfr.faa.gov/download/detail_<id with / as _>.xml` | Verified. Per-area floors and ceilings, effective and expiry times, NOTAM text. One piece per TFR, keyed by `mod_abs_time`. |
| General NOTAMs | `https://api-nms.aim.faa.gov/nmsapi/v1/notams` | Not verified: 401 without credentials. OAuth client credentials, requested by email from `nms.aim.faa.gov`. Response shape is known only from an FAA briefing and a third-party client. |

Ruled out: the legacy `external-api.faa.gov/notamapi` (401, being retired),
FNS NOTAM Search (bot-blocked), SWIM/SCDS (push feed), aviationweather.gov
(no NOTAM product).

The `tfr.faa.gov` and `sua.faa.gov` endpoints are undocumented and send
`no-store`. Cache them 3–5 minutes in the Worker and fail soft. Do not use
`status_id` from the schedule feed as an activation flag; compute active-now
from the times.

### 3.4 Basemap, charts, weather (all verified)

| Layer | Source | Notes |
|---|---|---|
| State outlines, coastline | Census TIGERweb `Generalized_ACS2025/State_County/MapServer/9` (20M, 297 KB) and `/8` (5M, 1.9 MB) | Via the Worker. 20M omits territories other than Puerto Rico. |
| Basemap | USGS `https://basemap.nationalmap.gov/arcgis/rest/services/<USGSShadedReliefOnly\|USGSHydroCached\|USGSImageryOnly\|USGSTopo>/MapServer/tile/{z}/{y}/{x}` | Direct. Levels 0–16, CORS `*`. Default: shaded relief plus hydro, dimmed. |
| FAA charts | `https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/<VFR_Sectional\|VFR_Terminal\|IFR_AreaLow\|IFR_High>/MapServer/tile/{z}/{y}/{x}` | Direct. Zoom windows 8–12, 10–12, 7–12, 5–9. Content-type is `application/octet-stream`; test WebGL texture loading first and proxy if it fails. |
| SIGMET, G-AIRMET, CWA | `https://aviationweather.gov/api/data/<airsigmet\|gairmet\|cwa>?format=geojson` | Via the Worker (no CORS). 1–3 minute TTL. |
| Radar | `https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows` (WMS) | Direct, CORS `*`. CONUS only. |
| Terrain (phase 2) | USGS 3DEP `elevation.nationalmap.gov/.../3DEPElevation/ImageServer/exportImage` | 1.6 s per 256 px tile; one tile per piece. |

### 3.5 No official source found

ATC sector boundaries, Controlled Firing Areas, ATCAAs as a static layer,
stadium TFR geometry (only a points layer plus NOTAM text), and Class E7
(78 offshore areas exist only in the 150 MB NASR shapefile). These are out of
v1 and listed in the app's "About the data" panel as not shown.

## 4. Pieces

| Piece id | Unit | TTL / version |
|---|---|---|
| `class/<b\|c\|d\|e2\|e3\|e4\|e6\|e5-700\|e5-other\|modec>` | sub-layer | `dataLastEditDate` |
| `sua/<p\|r\|w\|a\|moa>`, `boundary/<adiz\|nsa\|sata\|def\|artcc-l\|artcc-h\|fir\|cta>` | sub-layer | `dataLastEditDate` |
| `airways/<low\|high\|ocean>`, `mtr/arcgis`, `holds` | sub-layer | `dataLastEditDate` |
| `airports`, `runways`, `navaids`, `fixes` | layer | `dataLastEditDate` |
| `obstacles/1000` | national, one piece (939 points), zoom < 7 | `dataLastEditDate` |
| `obstacles/500/<lat>/<lon>` | 10° tile, zoom 7–9 | `dataLastEditDate` |
| `obstacles/200/<lat>/<lon>` | 1° tile, zoom ≥ 10 | `dataLastEditDate` |
| `uas-nsr/<lat>/<lon>` | 5° tile, zoom ≥ 8 (areas are tiny below that) | `dataLastEditDate` |
| `nasr/<apt\|frq\|nav\|mtr\|pja>` | one product zip | NASR cycle date |
| `tfr/index`, `sua/schedule` | national snapshot | 3–5 min |
| `tfr/detail/<notamId>` | one TFR | `mod_abs_time` |
| `wx/<airsigmet\|gairmet\|cwa>` | national snapshot | 1–3 min |
| `outline/<20m\|5m>` | layer | 1 year |
| `notam/<lat>/<lon>` (flagged) | 2° tile, radius query, zoom ≥ 8 | 5 min |

Tiled pieces are only requested inside their zoom window, and the client
asks for at most the tiles in view (capped at 24 per layer; beyond that it
shows "zoom in").

No piece depends on another having loaded. Joins happen in the client:

| Layer | Geometry piece | Enrichment (optional, later) | On click |
|---|---|---|---|
| Airports | `airports` | `nasr/apt` on `ident` = `ARPT_ID` (tower, use); `nasr/frq` on the same key | |
| NAVAIDs | `navaids` | `nasr/nav` on `ident` | |
| MTRs | `mtr/arcgis` + `nasr/mtr` (the missing VR routes, as geometry) | | |
| TFRs | `tfr/index` (outlines, type, title) | `sua/schedule` on `notamId` (times, one altitude band) | `tfr/detail/<notamId>` (per-area prisms and text; replaces the outline when present) |
| SUA | `sua/<type>` | `sua/schedule` on normalized name (`R-5303A` ↔ `5303A`) for active-now | |

Table-only pieces (`nasr/apt`, `nasr/frq`, `nasr/nav`) return features with
`geometry: null`.

## 5. Contracts (frozen by the scaffold step)

**`GET /api/manifest`**

```ts
interface Manifest {
  generatedAt: string;
  groups: { id: string; title: string; layers: LayerDef[] }[];
}
interface LayerDef {
  id: string;                 // "class-b"
  title: string;
  kind: 'volume' | 'outline' | 'line' | 'point' | 'raster';
  defaultOn: boolean;
  minZoom?: number; maxZoom?: number;
  pieces: PieceRef[];
  raster?: { urlTemplate: string; minZoom: number; maxZoom: number; attribution: string };
  style: { color: string; opacity: number; dashed?: boolean };
  source: { publisher: string; name: string; url: string; cadence: string };
  enabled: boolean;           // false when a required secret is absent (NOTAMs)
}
interface PieceRef {
  role: 'geometry' | 'enrich' | 'detail';
  id: string;                 // "class/b", or a template: "obstacles/200/{lat}/{lon}", "tfr/detail/{key}"
  tileDeg?: number;           // set for tiled templates; {lat},{lon} are the tile's SW corner
  minZoom?: number; maxZoom?: number;
  joinKey?: string;           // Props field shared with the geometry piece ("ident", "notamId")
}
```

**`GET /api/pieces/<id>`** (wildcard route; ids contain slashes) returns `200` with a `PieceBody`, or `202` /
`503` with `{ status, retryAfterMs }`. Headers: `X-Airspace-Version`,
`X-Airspace-Fetched-At`, `X-Airspace-Stale`.

```ts
interface PieceBody {
  piece: string; version: string; fetchedAt: string;
  partial?: string;           // reason, when the piece is incomplete
  features: Feature[];        // GeoJSON features (geometry may be null), lon/lat WGS84, lon unwrapped per D9
}
interface Props {
  id: string; layer: string;
  ident?: string; name?: string; type?: string; notamId?: string;
  groundFt?: number;          // ground level used for AGL limits (D12), when known
  lower?: Limit; upper?: Limit;
  times?: { text?: string; start?: string; end?: string };   // ISO UTC
  attrs?: Record<string, string | number>;                    // layer-specific extras
}
interface Limit { ft: number | null; ref: 'MSL' | 'AGL' | 'SFC' | 'STD' | 'UNL'; raw: string }
```

Normalization rules, applied in the Worker:

- `-9998` and `999999` are "not specified": `ft: null`, `ref: 'UNL'` for uppers.
- UOM `FL` means hundreds of feet, `ref: 'STD'`.
- Code `SFC` with a non-zero value is AGL. `HEI` is AGL, `ALT`/`MSL` is MSL.
  The `HEI`/`ALT` reading is inferred from samples; keep `raw` so it can be shown.
- Coerce string altitude values to numbers. Trim space-padded codes.
- Drop rows where `COUNTRY` is not the United States unless the layer is ADIZ, FIR or CTA.
- Class E with no upper is capped at 17,999 MSL for drawing only.

## 6. Rendering

- **Scene.** Web Mercator plane, units of metres at the equator, origin near
  39°N 98°W to keep float precision. `MapControls`-style pan, wheel zoom to
  cursor, right-drag tilt and rotate, 2D/3D switch, URL hash holds camera and
  enabled layers.
- **Vertical.** `z = feet × 0.3048 × exaggeration`, slider 1× to 50×, default
  about 15×. Each feature's z is also multiplied by `1/cos(lat)` at its
  centroid so volumes keep their true proportions despite Mercator's
  horizontal stretch (Alaska would otherwise look squat). An altitude range filter (floor and ceiling sliders) hides
  volumes outside it.
- **Volumes** (classes, SUA, TFRs, MTR corridors). Extruded prisms from floor
  to ceiling: translucent sides, outlined top and bottom rings, no depth
  write, sorted by layer. Triangulate with earcut in a web worker. Each Class
  B and C shelf is its own prism.
- **Detail levels.** Below zoom 6, volumes draw as flat fills with outlines.
  State-sized Class E5 polygons draw as outlines plus a faint floor only,
  never as full prisms.
- **Lines** (airways, ARTCC, ADIZ, MTR centre lines): fat lines (`Line2`).
  **Points** (airports, NAVAIDs, fixes, obstacles): instanced sprites with
  zoom-gated labels through a collision pass.
- **Raster tiles.** A quadtree tile plane under the vector layers, textures
  loaded by z/x/y, wrapped for the unwrapped longitude range. One base layer
  at a time, charts and radar as overlays with opacity.
- **Picking.** GPU id buffer or raycast against prisms. Click opens a panel
  with name, class or type, true floor and ceiling with reference, times,
  source and data date. Overlapping volumes list all hits.
- **Time.** A "now / +24 h" scrubber filters TFRs and scheduled SUA by
  start and end.
- **Layer panel.** Grouped toggles (Controlled, Special use, Restrictions,
  En route, Airports and navaids, Obstacles, Weather, Basemap), per-layer
  load state, opacity, and source attribution with the data date.
- **Disclaimer.** Fixed footer: not for navigation; data date per layer.

## 7. Repository layout

```
package.json  wrangler.jsonc  vite.config.ts  tsconfig.json
shared/        contract.ts (§5 types), layers.ts (the manifest data)
worker/
  index.ts     router, redirects, manifest
  pieces/      loader-do.ts, store.ts, registry.ts
  sources/     arcgis.ts, nasr.ts, tfr.ts, sua-schedule.ts, wx.ts, census.ts, notam.ts
  normalize/   limits.ts, geometry.ts
web/
  main.ts  app.ts
  scene/       camera.ts, projection.ts, tiles.ts
  layers/      volumes.ts, lines.ts, points.ts, raster.ts
  data/        client.ts (fetch, 202 polling), worker.ts (triangulation)
  ui/          layer-panel.ts, detail-panel.ts, time-bar.ts, about.ts
test/          fixtures/ (small captured upstream samples), *.test.ts
```

## 8. Work packages

Run as: W0 alone, then W1–W10 in parallel, then W11, then W12.

| # | Package | Owns | Done when |
|---|---|---|---|
| W0 | Scaffold, leaving nothing shared for later packages to edit: all config and **every dependency installed**; `shared/contract.ts` and `shared/layers.ts` complete; router with the wildcard piece route; **every file in §7 stubbed with its final exported signatures** and the source registry already wired to those stubs; captured raw upstream samples **and hand-checked normalized `PieceBody` fixtures** for `class/b`, `class/e5-700` (one state-sized polygon), `sua/moa`, `boundary/adiz` (Alaska, crossing 180°), `airways/low`, `airports`, `nasr/apt`, `tfr/index`, `sua/schedule`, one `tfr/detail`; a dev flag that serves fixtures from the API | everything outside the files W1–W11 own | `npm run typecheck`, `npm test` and `wrangler dev` pass; `/labs/airspace/` serves the shell; `curl -i` shows the bare path redirecting, `/labs/airspace-x` 404ing and `/api/pieces/class/b` returning the fixture |
| W1 | Piece store and loader: R2 store, `HostLoader` DO (queue, per-host cap of 2, dedupe, alarm, backoff, version, `checkedAt` revalidation), cron refresh | `worker/pieces/` | Tests: two concurrent misses cause one upstream fetch; ten pieces for one host never exceed 2 in flight; a failure is not retried before backoff; an old `checkedAt` triggers one revalidation with no cron; stale is served while refreshing |
| W2 | ArcGIS source and normalizer: paging, generalization parameters, body validation, limit and longitude rules; all §3.1 sub-layer and tile pieces | `worker/sources/arcgis.ts`, `worker/normalize/` | Fixture tests for each rule in §5; a live smoke script fetches `class/b` and checks 369 features |
| W3 | NASR source: cycle computation, ranged probe, single-entry unzip, CSV parse for `apt`, `frq`, `nav`, `mtr`, `pja` | `worker/sources/nasr.ts` | Cycle-date tests; fixture parse tests; `APT_BASE` read without inflating the other entries |
| W4 | TFR and SUA schedule: index join, XNOTAM detail parser (vertex lists, arcs, per-area limits), active-now | `worker/sources/tfr.ts`, `sua-schedule.ts` | Fixture tests on a single-area and a five-area TFR; no-shape TFRs returned as a list |
| W5 | Weather, outlines, NOTAM adapter behind the flag | `worker/sources/wx.ts`, `census.ts`, `notam.ts` | Fixture tests; manifest reports NOTAMs `enabled: false` with no secret |
| W6 | Scene core: projection with unwrap, camera controls, raster tile quadtree, URL state | `web/scene/`, `web/layers/raster.ts` | Unit tests: projection round-trip including 172°E and Guam; tile z/x/y corners project to known Mercator coordinates; the tile set chosen for a given camera matches a snapshot |
| W7 | Volume renderer: triangulation worker, prisms, detail levels, altitude filter, exaggeration | `web/layers/volumes.ts`, `web/data/worker.ts` | Tests on fixtures: each Class B shelf yields one closed prism at the right z; the E5 fixture yields outline plus floor only; all class fixtures together stay within a stated triangle and draw-call budget (one merged mesh per layer) |
| W8 | Lines and points: airways, boundaries, MTRs, airports, NAVAIDs, fixes, obstacles, labels | `web/layers/lines.ts`, `points.ts` | Renders fixtures; label collision holds at national zoom |
| W9 | Data client: manifest, piece fetch, `202` polling, tile-piece selection from the viewport, per-layer state | `web/data/client.ts` | Tests against a mock API for 200, 202-then-200, 503 |
| W10 | UI: layer panel, detail panel, time bar, about and attribution, picking | `web/ui/` | Every manifest layer has a toggle; clicking a fixture volume shows its limits and source |
| W11 | Integration and review: wire `app.ts`, run against live sources in `wrangler dev`, adversarial review of each package against this plan and the global design rules | `web/app.ts`, `web/main.ts` | Fresh local R2: every default-on layer appears with no manual step; screenshots of CONUS, Alaska, Hawaii, a Class B in 3D |
| W12 | Ship (each step confirmed first): create the R2 bucket, deploy, CI workflow, add an `airspace` card to the hub. The hub's landing page is hand-written HTML in `labs/src/landing.ts`, so the card goes there. Do **not** add `airspace` to `PROJECTS` in `projects.ts`: that list drives the GitHub Pages proxy | `.github/`, one card in the `labs` repo | `curl -i` on `/labs/airspace`, `/labs/airspace/`, `/labs/airspace/api/manifest` |

W1–W10 only fill in files W0 stubbed and never edit `package.json`, config,
`shared/` or another package's files; a needed contract change is reported
back, not made. W6–W10 build against the normalized fixtures, so they do not
wait for W1–W5.

## 9. Needed from Fraser

Items 1 and 2 gate the build: do not start W0 until they are answered,
because they change the §5 contract and W1.

1. **Workers plan.** D5 assumes Workers Paid ($5 a month). Free allows 10 ms
   of CPU per invocation, which rules out parsing multi-megabyte responses;
   on Free the Worker would pass bytes through and the browser would
   normalize. Which plan is the account on?
2. **Storage rule.** D4 uses an R2 bucket plus Durable Object state,
   both private to this one Worker. If that reads as two databases under your
   rule, the alternative keeps load state as small marker objects in R2 and
   the Durable Object in-memory only.
3. **NOTAM credentials.** General NOTAMs need NMS-API access, requested by
   email from `nms.aim.faa.gov`. Turnaround and eligibility for a personal
   site are not published, so it is worth sending now. Until then the app
   ships with TFRs and the NOTAM layer marked unavailable.
4. **Hosting strictness.** FAA charts and the ADDS layers are FAA data hosted
   on Esri ArcGIS Online, and USGSTopo credits Natural Earth among its
   inputs. The default basemap avoids USGSTopo. Say so if Esri-hosted FAA
   services do not count as official.
5. **AGL drawing (D12).** Airport elevation as ground level for airport-tied
   airspace, 0 ft elsewhere, real terrain later. The alternative is everything
   above a flat 0 ft, which is simpler and wrong in the mountain West.
6. **Deploy access.** A Cloudflare API token that can edit Workers, routes on
   `isbester.com`, R2 and Durable Objects, as `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID` secrets on the airspace repo.

## 10. Open risks

- Cloudflare egress to `tfr.faa.gov` and `sua.faa.gov` (both behind Akamai)
  was not tested; probes ran from a home connection. W4 checks this first.
- `assets.base_path` is two weeks old. W0 tests the bare path, the SPA
  fallback and the Vite dev server under the prefix.
- Rate limits on `services6.arcgis.com` are unpublished. Piece loads are
  serialized per host with a small concurrency cap.
- XNOTAM times look like UTC from one sample; W4 confirms against the plain
  NOTAM text before the time bar relies on them.
- Mixed currency: ADDS is on a 56-day cycle, NASR on 28. Each layer shows its
  own data date.

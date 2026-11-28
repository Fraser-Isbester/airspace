/** The one Env type for the Worker, the Durable Object and tests. Complete (W0). */
import type { HostLoader } from './pieces/loader-do';

export interface Env {
  ASSETS: Fetcher;
  /** R2 bucket holding normalized pieces: pieces/<pieceId>/<version>.json (W1 may add a pointer object). */
  PIECES: R2Bucket;
  /** One HostLoader per upstream host: `env.HOST_LOADER.getByName(host)`. */
  HOST_LOADER: DurableObjectNamespace<HostLoader>;
  /** "1" serves normalized fixtures from /api/pieces/* instead of loading upstream (local dev and tests). */
  SERVE_FIXTURES?: string;
  /** NMS-API OAuth client credentials. Absent means the NOTAM layer is `enabled: false` (D11). */
  NMS_CLIENT_ID?: string;
  NMS_CLIENT_SECRET?: string;
}

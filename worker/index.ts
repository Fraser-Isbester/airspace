/**
 * Worker entry: router, manifest, piece route, cron. Complete (W0); packages do not edit it.
 * Everything behind `servePiece` / `refreshLoaded` belongs to W1.
 */
import { API_PREFIX, BASE_PATH, PIECES_PREFIX } from '../shared/contract';
import { buildManifest } from '../shared/layers';
import type { Env } from './env';
import { serveFixture } from './dev-fixtures';
import { refreshLoaded } from './pieces/loader-do';
import { resolvePiece } from './pieces/registry';
import { servePiece } from './pieces/store';
import { notamEnabled } from './sources/notam';

export { HostLoader } from './pieces/loader-do';

const json = (body: unknown, status = 200, headers: HeadersInit = {}): Response =>
  Response.json(body, { status, headers });

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  // The route pattern `/labs/airspace*` also catches `/labs/airspace-foo`.
  if (path === BASE_PATH) return Response.redirect(`${url.origin}${BASE_PATH}/${url.search}`, 301);
  if (!path.startsWith(`${BASE_PATH}/`)) return json({ error: 'not found' }, 404);

  if (!path.startsWith(`${API_PREFIX}/`)) return env.ASSETS.fetch(req);

  if (req.method !== 'GET' && req.method !== 'HEAD') return json({ error: 'method not allowed' }, 405, { Allow: 'GET, HEAD' });

  if (path === `${API_PREFIX}/manifest`) {
    return json(buildManifest({ notamEnabled: notamEnabled(env) }), 200, { 'Cache-Control': 'public, max-age=60' });
  }

  if (path.startsWith(PIECES_PREFIX)) {
    let pieceId: string;
    try {
      pieceId = decodeURIComponent(path.slice(PIECES_PREFIX.length));
    } catch {
      return json({ error: 'bad piece id' }, 400);
    }
    if (!resolvePiece(pieceId, env)) return json({ error: 'unknown piece' }, 404);
    if (env.SERVE_FIXTURES === '1') return serveFixture(pieceId, url);
    try {
      return await servePiece(pieceId, req, env, ctx);
    } catch (e) {
      console.error('servePiece failed', pieceId, e);
      return json({ error: 'piece store failure' }, 500, { 'Cache-Control': 'no-store' });
    }
  }

  return json({ error: 'not found' }, 404);
}

export default {
  fetch: route,
  async scheduled(_event, env, ctx) {
    // Refresh only: pieces that were never requested are never loaded by cron (global self-loading rule).
    ctx.waitUntil(refreshLoaded(env, ctx));
  },
} satisfies ExportedHandler<Env>;

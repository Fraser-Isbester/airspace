/**
 * Piece store and the request path of PLAN section 2. Owner: W1.
 *
 * R2 layout (D4): `pieces/<pieceId>/<version>.json` plus a small pointer `pieces/<pieceId>/current`
 * ({version, fetchedAt, checkedAt}) written by the HostLoader. A hit is two R2 reads and no DO call;
 * the DO is only asked when the piece is missing or its `checkedAt` is due.
 */
import {
  HEADER_FETCHED_AT,
  HEADER_STALE,
  HEADER_VERSION,
  type PieceFailedBody,
  type PieceBody,
  type PieceLoadingBody,
} from '../../shared/contract';
import type { Env } from '../env';
import type { HostLoader, PieceStatus } from './loader-do';
import { resolvePiece } from './registry';

export interface PiecePointer {
  version: string;
  fetchedAt: string;
  checkedAt: number;
  /** Set while a failed check is backing off, so the request path need not ask the DO until then. */
  retryAtMs?: number;
}

/** `pieces/<id>/<version>.json`. Complete (W0) so every package spells it the same way. */
export function pieceObjectKey(pieceId: string, version: string): string {
  return `pieces/${pieceId}/${version}.json`;
}

export function pointerKey(pieceId: string): string {
  return `pieces/${pieceId}/current`;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function statusResponse(st: PieceStatus): Response {
  if (st.state === 'backoff') {
    const body: PieceFailedBody = { status: 'failed', retryAtMs: st.retryAtMs, retryAfterMs: st.retryAfterMs, reason: st.reason };
    return json(body, 503, { 'Cache-Control': 'no-store', 'Retry-After': String(Math.ceil(st.retryAfterMs / 1000)) });
  }
  const body: PieceLoadingBody = { status: 'loading', retryAfterMs: st.state === 'ready' ? 2000 : st.retryAfterMs };
  return json(body, 202, { 'Cache-Control': 'no-store' });
}

const TFR_DETAIL_PREFIX = 'tfr/detail/';
/**
 * A detail piece is only worth loading when the current TFR list has it. Checked against the loaded
 * tfr/index (same host, same loader): unknown ids answer 404 without a DO record or an upstream request.
 * Returns a response to send instead of continuing, or null to proceed.
 */
async function tfrDetailGate(pieceId: string, loader: DurableObjectStub<HostLoader>, env: Env): Promise<Response | null> {
  let index = await readHit('tfr/index', env);
  if (!index) {
    const st = await loader.ensure('tfr/index');
    if (st.state === 'ready') index = await readHit('tfr/index', env);
    if (!index) return statusResponse(st);
  }
  const body = (await index.body.json()) as PieceBody;
  const notamId = pieceId.slice(TFR_DETAIL_PREFIX.length);
  if (body.features.some((f) => f.properties.notamId === notamId)) return null;
  return json({ error: 'not found' }, 404, { 'Cache-Control': 'public, max-age=30' });
}

async function readHit(pieceId: string, env: Env): Promise<{ ptr: PiecePointer; body: R2ObjectBody } | null> {
  // A reload deletes the previous object after moving the pointer; one retry covers a read racing it.
  for (let i = 0; i < 2; i++) {
    const p = await env.PIECES.get(pointerKey(pieceId));
    if (!p) return null;
    const ptr = (await p.json()) as PiecePointer;
    const body = await env.PIECES.get(pieceObjectKey(pieceId, ptr.version));
    if (body) return { ptr, body };
  }
  return null;
}

/**
 * Handles GET /api/pieces/<pieceId> for a piece the registry resolves.
 *  - hit:  200 + PieceBody JSON with version headers; when due, asks the DO to revalidate. `X-Airspace-Stale: 1`
 *          while a reload runs or the last attempt failed.
 *  - miss: 202 while the HostLoader loads it, 503 during backoff. Never fetches upstream here.
 */
export async function servePiece(pieceId: string, _req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const resolved = resolvePiece(pieceId, env);
  if (!resolved) return json({ error: 'not found' }, 404, { 'Cache-Control': 'no-store' });
  const loader = env.HOST_LOADER.getByName(resolved.source.host);

  let hit = await readHit(pieceId, env);
  if (!hit) {
    if (pieceId.startsWith(TFR_DETAIL_PREFIX)) {
      const gate = await tfrDetailGate(pieceId, loader, env);
      if (gate) return gate;
    }
    const st = await loader.ensure(pieceId);
    if (st.state === 'ready') hit = await readHit(pieceId, env);
    if (!hit) return statusResponse(st);
  }

  let stale = false;
  const now = Date.now();
  if (hit.ptr.retryAtMs !== undefined && hit.ptr.retryAtMs > now) {
    stale = true; // a check failed and is backing off: serve the old data without a DO round trip
  } else if (now - hit.ptr.checkedAt >= resolved.source.checkIntervalMs(resolved.params)) {
    try {
      const st = await loader.ensure(pieceId, { revalidate: true });
      stale = st.state !== 'ready' || st.stale;
    } catch {
      stale = true;
    }
  }
  // A browser must not hold a piece for longer than the feed's own refresh interval (live traffic is 10 s).
  const maxAge = Math.max(1, Math.min(stale ? 30 : 60, Math.floor(resolved.source.checkIntervalMs(resolved.params) / 2000)));
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': `public, max-age=${maxAge}`,
    [HEADER_VERSION]: hit.ptr.version,
    [HEADER_FETCHED_AT]: hit.ptr.fetchedAt,
  });
  if (stale) headers.set(HEADER_STALE, '1');
  return new Response(hit.body.body, { status: 200, headers });
}

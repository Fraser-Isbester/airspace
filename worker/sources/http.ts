/** Shared upstream HTTP helpers for every source. Complete (W0). */
import type { SourceContext } from '../pieces/source';

/** Generic on purpose: no names, no project, no contact details go to government hosts. */
export const UPSTREAM_USER_AGENT = 'Mozilla/5.0 (compatible; airspace-viewer)';
export const UPSTREAM_TIMEOUT_MS = 90_000;

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly url?: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** fetch with the generic User-Agent and a timeout; throws UpstreamError on a non-2xx status. */
export async function fetchUpstream(ctx: SourceContext, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('User-Agent', UPSTREAM_USER_AGENT);
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch (e) {
    throw new UpstreamError(`fetch failed: ${(e as Error).message}`, undefined, url);
  }
  if (!res.ok && res.status !== 206) throw new UpstreamError(`HTTP ${res.status}`, res.status, url);
  return res;
}

/** fetchUpstream + JSON parse; a body that is not JSON is an UpstreamError (the ArcGIS host sometimes answers 200 with junk). */
export async function fetchJson<T>(ctx: SourceContext, url: string, init?: RequestInit): Promise<T> {
  const res = await fetchUpstream(ctx, url, init);
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(`body is not JSON (${text.length} bytes)`, res.status, url);
  }
}

/** The upstream says this piece no longer exists (an expired TFR): the loader drops it instead of retrying. */
export class PieceGoneError extends UpstreamError {
  constructor(message: string, url?: string) {
    super(message, 404, url);
    this.name = 'PieceGoneError';
  }
}

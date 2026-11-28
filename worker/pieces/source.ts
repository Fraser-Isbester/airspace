/**
 * The contract between the piece loader (W1) and every upstream source (W2-W5).
 * Complete (W0): sources implement `PieceSource`; the loader only calls it.
 *
 * A source never touches R2, the Durable Object or the request. It turns a piece
 * id into upstream requests and a normalized `PieceBody`. Everything about
 * queues, dedupe, caps, backoff and storage belongs to the loader.
 */
import type { PieceBody } from '../../shared/contract';
import type { Env } from '../env';

/** Everything a source may use. Tests pass a fake `fetch` and a fixed clock. */
export interface SourceContext {
  env: Env;
  /** Use this, not the global: it is how fixtures and tests replace the network. See worker/sources/http.ts. */
  fetch: typeof fetch;
  now(): Date;
}

/**
 * Versioning modes (all expressed through `version()`):
 *  - probe:   a cheap upstream request returns a version string (ArcGIS `dataLastEditDate`,
 *             NASR cycle date after a ranged probe).
 *  - ttl:     no cheap probe exists (tfr/index, sua/schedule, wx, outlines): `version()` returns
 *             `null`, and the loader reloads whenever `checkIntervalMs` has elapsed.
 *  - derived: the version comes from another upstream feed (`tfr/detail` uses the TFR list's
 *             `mod_abs_time`): `version()` fetches that feed (the source may memoize it for a
 *             few seconds) and returns the matching value. Same shape as probe.
 */
export interface PieceSource<P = unknown> {
  /** Short stable name, used in logs and error reasons: "arcgis". */
  readonly name: string;

  /**
   * Upstream host. The loader keys its Durable Object by it (`idFromName(host)`) and
   * caps in-flight loads per host (2). Two sources on one host share the cap. Every
   * request `load`/`version` makes must go to this host (the cap would be meaningless otherwise).
   */
  readonly host: string;

  /** Parses a concrete piece id; null when this source does not serve it. Pure, no I/O. */
  match(pieceId: string): P | null;

  /** False for feeds that are only worth loading while somebody watches (live traffic): the cron skips them. Default true. */
  readonly refreshOnCron?: boolean;

  /** False when a required secret is missing; the piece then does not exist (404). Default true. */
  enabled?(env: Env): boolean;

  /**
   * How long a loaded piece is served before the loader asks `version()` again
   * (background revalidation, no cron needed). 6 h for cycle-versioned layers, 3-5 min for live feeds.
   */
  checkIntervalMs(params: P): number;

  /**
   * Current upstream version, as cheaply as possible, or null for ttl mode. The loader
   * reloads when it differs from the stored version, or always when null.
   * Must be the same string `load()` puts in `PieceBody.version` for that data.
   */
  version(params: P, ctx: SourceContext): Promise<string | null>;

  /**
   * Fetches, validates, pages and normalizes the whole piece. Throw on any failure
   * (upstream error, malformed or truncated body); the loader owns backoff. Never return an
   * empty body to mean "failed". Set `partial` when the piece is knowingly incomplete.
   * For ttl sources `version` is `ctx.now().toISOString()`.
   */
  load(params: P, ctx: SourceContext): Promise<PieceBody>;
}

/** `SourceContext` for production code paths. */
export function defaultContext(env: Env): SourceContext {
  return { env, fetch: (input, init) => fetch(input, init), now: () => new Date() };
}

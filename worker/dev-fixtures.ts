/**
 * Fixture mode (env.SERVE_FIXTURES = "1"): /api/pieces/* answers from the hand-checked normalized
 * pieces in test/fixtures/pieces so web packages run with no upstream, no R2 and no Durable Object.
 * Complete (W0). The JSON is bundled into the Worker (about 100 KB); that is the price of needing
 * no build step for it.
 *
 * Rules, deterministic:
 *  - an id with a fixture returns it (200);
 *  - any other id the registry knows returns 200 with `features: []` and `partial: "no fixture"`;
 *  - `?simulate=loading` answers 202 and `?simulate=failed` answers 503 (for client and UI states).
 * Adding a fixture means adding one import and one map entry below (W0 owns this file; ask for it).
 */
import type { PieceBody, PieceFailedBody, PieceLoadingBody } from '../shared/contract';
import { HEADER_FETCHED_AT, HEADER_VERSION } from '../shared/contract';
import airports from '../test/fixtures/pieces/airports.json';
import adiz from '../test/fixtures/pieces/boundary/adiz.json';
import airwaysLow from '../test/fixtures/pieces/airways/low.json';
import classB from '../test/fixtures/pieces/class/b.json';
import e5Other from '../test/fixtures/pieces/class/e5-other.json';
import e5700 from '../test/fixtures/pieces/class/e5-700.json';
import nasrApt from '../test/fixtures/pieces/nasr/apt.json';
import suaMoa from '../test/fixtures/pieces/sua/moa.json';
import suaSchedule from '../test/fixtures/pieces/sua/schedule.json';
import tfrDetail9661 from '../test/fixtures/pieces/tfr/detail/6_9661.json';
import tfrDetail9880 from '../test/fixtures/pieces/tfr/detail/6_9880.json';
import tfrIndex from '../test/fixtures/pieces/tfr/index.json';

const FIXTURES: Record<string, unknown> = {
  'airports': airports,
  'airways/low': airwaysLow,
  'boundary/adiz': adiz,
  'class/b': classB,
  'class/e5-700': e5700,
  'class/e5-other': e5Other,
  'nasr/apt': nasrApt,
  'sua/moa': suaMoa,
  'sua/schedule': suaSchedule,
  'tfr/detail/6/9661': tfrDetail9661,
  'tfr/detail/6/9880': tfrDetail9880,
  'tfr/index': tfrIndex,
};

export function fixtureIds(): string[] {
  return Object.keys(FIXTURES);
}

export function serveFixture(pieceId: string, url: URL): Response {
  const simulate = url.searchParams.get('simulate');
  if (simulate === 'loading') {
    const body: PieceLoadingBody = { status: 'loading', retryAfterMs: 500 };
    return Response.json(body, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  }
  if (simulate === 'failed') {
    const body: PieceFailedBody = { status: 'failed', retryAtMs: Date.now() + 5000, retryAfterMs: 5000, reason: 'simulated' };
    return Response.json(body, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  const body = (FIXTURES[pieceId] as PieceBody | undefined) ?? {
    piece: pieceId,
    version: 'fixture',
    fetchedAt: new Date(0).toISOString(),
    partial: 'no fixture',
    features: [],
  };
  return Response.json(body, {
    headers: { [HEADER_VERSION]: body.version, [HEADER_FETCHED_AT]: body.fetchedAt, 'Cache-Control': 'no-store' },
  });
}

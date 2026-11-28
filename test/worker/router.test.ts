import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../../worker/index';
import type { Env } from '../../worker/env';
import type { Manifest, PieceBody } from '../../shared/contract';

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const assets = { fetch: async (r: Request) => new Response(`asset:${new URL(r.url).pathname}`) } as unknown as Fetcher;
const mkEnv = (extra: Partial<Env> = {}): Env => ({ ...(env as unknown as Env), ASSETS: assets, ...extra });
const call = (path: string, e: Env = mkEnv(), init?: RequestInit) => worker.fetch(new Request(`https://x.test${path}`, init), e, ctx);

describe('router', () => {
  it('redirects the bare path and keeps the query', async () => {
    const r = await call('/labs/airspace?a=1');
    expect(r.status).toBe(301);
    expect(r.headers.get('Location')).toBe('https://x.test/labs/airspace/?a=1');
  });
  it('404s anything else the route pattern catches', async () => {
    expect((await call('/labs/airspace-x')).status).toBe(404);
    expect((await call('/labs/airspacefoo/api/manifest')).status).toBe(404);
  });
  it('hands non-api paths under the prefix to assets', async () => {
    expect(await (await call('/labs/airspace/')).text()).toBe('asset:/labs/airspace/');
  });
  it('serves the manifest with NOTAMs disabled without secrets, enabled with them', async () => {
    const m = (await (await call('/labs/airspace/api/manifest')).json()) as Manifest;
    const notam = m.groups.flatMap((g) => g.layers).find((l) => l.id === 'notam');
    expect(notam?.enabled).toBe(false);
    const on = (await (await call('/labs/airspace/api/manifest', mkEnv({ NMS_CLIENT_ID: 'a', NMS_CLIENT_SECRET: 'b' }))).json()) as Manifest;
    expect(on.groups.flatMap((g) => g.layers).find((l) => l.id === 'notam')?.enabled).toBe(true);
  });
  it('rejects non-GET on the api', async () => {
    expect((await call('/labs/airspace/api/manifest', mkEnv(), { method: 'POST' })).status).toBe(405);
  });
  it('404s unknown pieces and unknown api paths; NOTAM tiles 404 without secrets', async () => {
    expect((await call('/labs/airspace/api/pieces/nope/x')).status).toBe(404);
    expect((await call('/labs/airspace/api/pieces/class/zz')).status).toBe(404);
    expect((await call('/labs/airspace/api/pieces/notam/38/-98')).status).toBe(404);
    expect((await call('/labs/airspace/api/zzz')).status).toBe(404);
  });
});

describe('fixture mode (SERVE_FIXTURES=1)', () => {
  const fx = mkEnv({ SERVE_FIXTURES: '1' });
  it('serves the wildcard piece route, ids with slashes', async () => {
    const r = await call('/labs/airspace/api/pieces/class/b', fx);
    expect(r.status).toBe(200);
    const body = (await r.json()) as PieceBody;
    expect(body.piece).toBe('class/b');
    expect(r.headers.get('X-Airspace-Version')).toBe(body.version);
    const d = (await (await call('/labs/airspace/api/pieces/tfr/detail/6/9880', fx)).json()) as PieceBody;
    expect(d.piece).toBe('tfr/detail/6/9880');
  });
  it('answers a known piece with no fixture as 200 empty and partial', async () => {
    const body = (await (await call('/labs/airspace/api/pieces/class/c', fx)).json()) as PieceBody;
    expect(body.features).toEqual([]);
    expect(body.partial).toBe('no fixture');
  });
  it('simulates 202 and 503', async () => {
    expect((await call('/labs/airspace/api/pieces/class/b?simulate=loading', fx)).status).toBe(202);
    expect((await call('/labs/airspace/api/pieces/class/b?simulate=failed', fx)).status).toBe(503);
  });
  it('without the flag, an unknown piece is a JSON 404 (a known miss would start a live load)', async () => {
    const r = await call('/labs/airspace/api/pieces/no/such/piece');
    expect(r.status).toBe(404);
    expect(r.headers.get('Content-Type')).toContain('json');
  });
});

describe('scheduled', () => {
  it('is wired and exported with the Durable Object class', async () => {
    expect(typeof worker.scheduled).toBe('function');
    const mod = await import('../../worker/index');
    expect(typeof mod.HostLoader).toBe('function');
  });
});

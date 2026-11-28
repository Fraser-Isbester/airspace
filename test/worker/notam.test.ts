import { beforeEach, describe, expect, it } from 'vitest';
import raw from '../fixtures/raw/notam-synthetic.json';
import { defaultContext } from '../../worker/pieces/source';
import { findRecords, notamEnabled, notamSource, normalizeNotams, resetNotamTokenCache } from '../../worker/sources/notam';
import { buildManifest } from '../../shared/layers';
import { resolvePiece } from '../../worker/pieces/registry';
import type { Env } from '../../worker/env';

const NOW = '2026-11-28T15:00:00.000Z';
const TILE = { lat: 38, lon: -106, deg: 2 };
const env = { NMS_CLIENT_ID: 'id', NMS_CLIENT_SECRET: 'secret' } as Env;

beforeEach(() => resetNotamTokenCache());

describe('notam flag', () => {
  it('is off without secrets: 404 from the registry and enabled:false in the manifest', () => {
    expect(notamEnabled({} as Env)).toBe(false);
    expect(notamEnabled({ NMS_CLIENT_ID: 'a' } as Env)).toBe(false);
    expect(resolvePiece('notam/38/-106', {} as Env)).toBeNull();
    expect(resolvePiece('notam/38/-106', env)).not.toBeNull();
    const layer = (e: boolean) => buildManifest({ notamEnabled: e }).groups.flatMap((g) => g.layers).find((l) => l.id === 'notam')!;
    expect(layer(notamEnabled({} as Env)).enabled).toBe(false);
    expect(layer(notamEnabled(env)).enabled).toBe(true);
  });
});

describe('notam normalize (defensive)', () => {
  const recs = findRecords(raw)!;
  const body = normalizeNotams({ tile: TILE }, recs, NOW);
  it('keeps NOTAMs in the tile, drops the unusable and the foreign', () => {
    expect(recs.length).toBe(4);
    expect(body.features.map((f) => f.properties.id)).toEqual(['notam/38/-106#NMS-1', 'notam/38/-106#NMS-2']);
    expect(body.partial).toMatch(/1 NOTAMs without a usable id or position skipped/);
    expect(body.partial).not.toMatch(/point NOTAMs/);
  });
  it('maps limits and times', () => {
    const [a, b] = body.features.map((f) => f.properties);
    expect(a).toMatchObject({ layer: 'notam', ident: 'DEN', name: 'DEN 11/045' });
    expect(a.lower).toMatchObject({ ft: 0, ref: 'SFC' });
    expect(a.upper).toMatchObject({ ft: 5000, ref: 'MSL' });
    expect(a.times).toEqual({ start: '2026-11-28T12:00:00.000Z', end: '2026-11-29T12:00:00.000Z' });
    expect(b.lower).toMatchObject({ ft: 18000, ref: 'STD' });
    expect(b.upper).toMatchObject({ ft: null, ref: 'UNL' });
    expect(b.times).toEqual({ start: '2026-11-28T12:00:00.000Z' });
  });
  it('turns points into circles; Q-line radius is used when the geometry is missing', () => {
    const [a, b] = body.features;
    expect(a.geometry!.type).toBe('Polygon');
    expect(b.geometry!.type).toBe('Polygon');
    expect(body.partial).not.toBeUndefined();
    const withPoint = normalizeNotams({ tile: TILE }, [{ properties: { notam: { id: 'P', text: 'no q line' } }, geometry: { type: 'Point', coordinates: [-105.5, 39] } }], NOW);
    expect(withPoint.partial).toMatch(/1 NM circles/);
  });
  it('findRecords accepts other plausible shapes and rejects junk', () => {
    expect(findRecords({ features: [1] })).toEqual([1]);
    expect(findRecords({ data: { notams: [2] } })).toEqual([2]);
    expect(findRecords([3])).toEqual([3]);
    expect(findRecords({ message: 'nope' })).toBeNull();
  });
});

describe('notamSource.load', () => {
  function mockFetch(opts: { tokenStatus?: number; firstQuery401?: boolean } = {}) {
    const calls: { url: string; init?: RequestInit }[] = [];
    let queries = 0;
    const f = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('/auth/token')) {
        return opts.tokenStatus ? new Response('no', { status: opts.tokenStatus }) : new Response(JSON.stringify({ access_token: `tok${calls.length}`, expires_in: 3600 }));
      }
      queries++;
      if (opts.firstQuery401 && queries === 1) return new Response('expired', { status: 401 });
      return new Response(JSON.stringify(raw));
    };
    return { calls, ctx: { ...defaultContext(env), env, now: () => new Date(NOW), fetch: f as any } };
  }
  it('gets a token, queries by lat/lon/radius at the tile center, caches the token', async () => {
    const { calls, ctx } = mockFetch();
    const p = notamSource.match('notam/38/-106')!;
    const body = await notamSource.load(p, ctx);
    expect(body.features.length).toBe(2);
    expect(calls[0].url).toContain('/v1/auth/token');
    expect(String((calls[0].init!.headers as Headers).get('authorization'))).toBe(`Basic ${btoa('id:secret')}`);
    const q = new URL(calls[1].url).searchParams;
    expect(q.get('location_latitude')).toBe('39');
    expect(q.get('location_longitude')).toBe('-105');
    expect(q.get('location_radius')).toBe('85');
    expect((calls[1].init!.headers as Headers).get('authorization')).toMatch(/^Bearer tok1/);
    await notamSource.load(p, ctx);
    expect(calls.filter((c) => c.url.includes('/auth/token')).length).toBe(1);
  });
  it('form-urlencodes the credentials, re-authenticates after a secret rotation, and never leaks the secret', async () => {
    const calls: { url: string; auth: string }[] = [];
    let status = 200;
    const f = async (u: string, init?: RequestInit) => {
      calls.push({ url: u, auth: String(new Headers(init?.headers).get('authorization')) });
      if (u.includes('/auth/token')) return status === 200 ? new Response(JSON.stringify({ access_token: `tok${calls.length}`, expires_in: 3600 })) : new Response('nope', { status });
      return new Response(JSON.stringify(raw));
    };
    const mk = (secret: string) => ({ ...defaultContext(env), env: { NMS_CLIENT_ID: 'id é', NMS_CLIENT_SECRET: secret } as Env, now: () => new Date(NOW), fetch: f as any });
    const p = notamSource.match('notam/38/-106')!;
    await notamSource.load(p, mk('s&cret/é'));
    expect(calls[0].auth).toBe(`Basic ${btoa(`${encodeURIComponent('id é')}:${encodeURIComponent('s&cret/é')}`)}`);
    await notamSource.load(p, mk('rotated'));
    expect(calls.filter((c) => c.url.includes('/auth/token')).length).toBe(2);
    resetNotamTokenCache();
    status = 401;
    const err = await notamSource.load(p, mk('topsecretvalue')).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toContain('topsecretvalue');
    expect(String((err as Error).message)).not.toContain(btoa(`${encodeURIComponent('id é')}:topsecretvalue`));
  });
  it('refreshes the token once on a 401', async () => {
    const { calls, ctx } = mockFetch({ firstQuery401: true });
    await notamSource.load(notamSource.match('notam/38/-106')!, ctx);
    expect(calls.filter((c) => c.url.includes('/auth/token')).length).toBe(2);
  });
  it('throws on token failure and on unrecognizable bodies', async () => {
    await expect(notamSource.load(notamSource.match('notam/38/-106')!, mockFetch({ tokenStatus: 401 }).ctx)).rejects.toThrow();
    resetNotamTokenCache();
    const ctx = { ...mockFetch().ctx, fetch: (async (u: string) => (u.includes('token') ? new Response('{"access_token":"t"}') : new Response('{"hello":1}'))) as any };
    await expect(notamSource.load(notamSource.match('notam/38/-106')!, ctx)).rejects.toThrow(/recognizable/);
  });
});

import { env } from 'cloudflare:workers';
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PieceBody } from '../../shared/contract';
import { backoffMs } from '../../worker/pieces/loader-do';
import { withSources } from '../../worker/pieces/registry';
import type { PieceSource } from '../../worker/pieces/source';
import { servePiece } from '../../worker/pieces/store';
import type { Env } from '../../worker/env';
import { PieceGoneError, UpstreamError } from '../../worker/sources/http';

const e = env as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

interface Fake extends PieceSource<string> {
  loads: string[];
  versions: string[];
  inflight: number;
  maxInflight: number;
  fail: boolean;
  gate: Promise<void> | null;
  ver: string | null;
  interval: number;
  gone: boolean;
  notFound: boolean;
}

let n = 0;
function fakeSource(): Fake {
  const prefix = `f${++n}`;
  const f: Fake = {
    name: 'fake',
    host: `${prefix}.test`,
    loads: [],
    versions: [],
    inflight: 0,
    maxInflight: 0,
    fail: false,
    gate: null,
    ver: 'v1',
    interval: 1000,
    gone: false,
    notFound: false,
    match: (id) => (id.startsWith(`${prefix}/`) ? id : null),
    checkIntervalMs: () => f.interval,
    async version(id) {
      f.versions.push(id);
      if (f.gone) throw new PieceGoneError('gone');
      return f.ver;
    },
    async load(id): Promise<PieceBody> {
      f.loads.push(id);
      f.inflight++;
      f.maxInflight = Math.max(f.maxInflight, f.inflight);
      try {
        await (f.gate ?? Promise.resolve());
        if (f.fail) throw new UpstreamError('HTTP 503', 503);
        if (f.notFound) throw new UpstreamError('HTTP 404', 404);
        return { piece: id, version: f.ver ?? 'ttl', fetchedAt: new Date().toISOString(), features: [] };
      } finally {
        f.inflight--;
      }
    },
  };
  pending.add(f.host);
  return f;
}
const prefixOf = (f: Fake) => f.host.replace('.test', '');
const get = (f: Fake, name: string) => servePiece(`${prefixOf(f)}/${name}`, new Request('https://x.test/'), e, ctx);
// Tests move the faked clock forward, which puts the DO's `setAlarm(Date.now())` in the real future,
// so the alarm is also run by hand here.
const pending = new Set<string>();
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await fn();
    if (ok(v)) return v;
    for (const h of pending) void runDurableObjectAlarm(e.HOST_LOADER.getByName(h)).catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
}
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => vi.useRealTimers());

describe('loader', () => {
  it('202 then 200 with version headers', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      const first = await get(f, 'a');
      expect(first.status).toBe(202);
      expect(((await first.json()) as { status: string }).status).toBe('loading');
      const ok = await until(() => get(f, 'a'), (r) => r.status === 200);
      expect(ok.headers.get('X-Airspace-Version')).toBe('v1');
      expect(ok.headers.get('X-Airspace-Fetched-At')).toBeTruthy();
      expect(ok.headers.get('X-Airspace-Stale')).toBeNull();
      expect(((await ok.json()) as PieceBody).piece).toBe(`${prefixOf(f)}/a`);
    });
  });

  it('two concurrent misses cause one upstream fetch', async () => {
    const f = fakeSource();
    const g = gate();
    f.gate = g.p;
    await withSources([f], async () => {
      const rs = await Promise.all([get(f, 'a'), get(f, 'a'), get(f, 'a')]);
      expect(rs.map((r) => r.status)).toEqual([202, 202, 202]);
      await until(async () => f.loads.length, (c) => c > 0);
      expect((await get(f, 'a')).status).toBe(202);
      g.open();
      await until(() => get(f, 'a'), (r) => r.status === 200);
      expect(f.loads).toHaveLength(1);
    });
  });

  it('ten pieces for one host never exceed 2 in flight', async () => {
    const f = fakeSource();
    const g = gate();
    f.gate = g.p;
    await withSources([f], async () => {
      await Promise.all(Array.from({ length: 10 }, (_, i) => get(f, `p${i}`)));
      await until(async () => f.inflight, (c) => c === 2);
      await new Promise((r) => setTimeout(r, 50));
      expect(f.inflight).toBe(2);
      g.open();
      for (let i = 0; i < 10; i++) await until(() => get(f, `p${i}`), (r) => r.status === 200);
      expect(f.maxInflight).toBe(2);
      expect(f.loads).toHaveLength(10);
    });
  });

  it('a failure answers 503 and is not retried before the backoff', async () => {
    const f = fakeSource();
    f.fail = true;
    await withSources([f], async () => {
      await get(f, 'a');
      const r = await until(() => get(f, 'a'), (r) => r.status === 503);
      const body = (await r.json()) as { status: string; retryAtMs: number; reason: string };
      expect(body.status).toBe('failed');
      expect(body.retryAtMs).toBeGreaterThan(Date.now());
      expect(body.reason).toBe('upstream-unavailable'); // a coarse code, never upstream text
      for (let i = 0; i < 5; i++) expect((await get(f, 'a')).status).toBe(503);
      expect(f.loads).toHaveLength(1);
      vi.setSystemTime(Date.now() + 61_000);
      f.fail = false;
      expect((await get(f, 'a')).status).toBe(202);
      await until(() => get(f, 'a'), (r) => r.status === 200);
      expect(f.loads).toHaveLength(2);
    });
  });

  it('backoff doubles from 1 min up to 1 h', () => {
    expect([1, 2, 3, 4, 7, 8, 20].map(backoffMs)).toEqual([60e3, 120e3, 240e3, 480e3, 3600e3, 3600e3, 3600e3]);
  });

  it('an old checkedAt triggers one revalidation without cron; unchanged version means no reload', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      await get(f, 'a');
      await until(() => get(f, 'a'), (r) => r.status === 200);
      expect(f.versions).toHaveLength(0);
      vi.setSystemTime(Date.now() + 5000);
      const rs = await Promise.all([get(f, 'a'), get(f, 'a')]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      await until(async () => f.versions.length, (c) => c >= 1);
      await new Promise((r) => setTimeout(r, 50));
      expect(f.versions).toHaveLength(1);
      expect(f.loads).toHaveLength(1);
      // checkedAt moved forward, so a following request does not ask again
      await get(f, 'a');
      expect(f.versions).toHaveLength(1);
    });
  });

  it('serves stale while a changed version reloads, then the new one', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      await get(f, 'a');
      await until(() => get(f, 'a'), (r) => r.status === 200);
      f.ver = 'v2';
      const g = gate();
      f.gate = g.p;
      vi.setSystemTime(Date.now() + 5000);
      await get(f, 'a'); // triggers the check
      await until(async () => f.loads.length, (c) => c === 2);
      const mid = await get(f, 'a');
      expect(mid.status).toBe(200);
      expect(mid.headers.get('X-Airspace-Version')).toBe('v1');
      expect(mid.headers.get('X-Airspace-Stale')).toBe('1');
      g.open();
      const done = await until(() => get(f, 'a'), (r) => r.headers.get('X-Airspace-Version') === 'v2');
      expect(done.headers.get('X-Airspace-Stale')).toBeNull();
      expect(await e.PIECES.head(`pieces/${prefixOf(f)}/a/v1.json`)).toBeNull();
    });
  });

  it('keeps serving the old version, marked stale, when a reload fails; cron refresh skips unrequested pieces', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      await get(f, 'a');
      await until(() => get(f, 'a'), (r) => r.status === 200);
      f.ver = 'v2';
      f.fail = true;
      vi.setSystemTime(Date.now() + 5000);
      await get(f, 'a');
      const r = await until(() => get(f, 'a'), (r) => r.headers.get('X-Airspace-Stale') === '1' && f.loads.length === 2);
      expect(r.status).toBe(200);
      expect(r.headers.get('X-Airspace-Version')).toBe('v1');
      await get(f, 'a');
      expect(f.loads).toHaveLength(2);
      // cron: only already-loaded pieces; 'never' was never requested
      f.fail = false;
      vi.setSystemTime(Date.now() + 3_700_000);
      const { refreshLoaded } = await import('../../worker/pieces/loader-do');
      await refreshLoaded(e, ctx);
      await until(async () => f.loads.length, (c) => c === 3);
      expect(f.loads.every((id) => id.endsWith('/a'))).toBe(true);
    });
  });

  it('ttl sources (version null) reload on every due check', async () => {
    const f = fakeSource();
    f.ver = null;
    await withSources([f], async () => {
      await get(f, 'a');
      await until(() => get(f, 'a'), (r) => r.status === 200);
      vi.setSystemTime(Date.now() + 5000);
      await get(f, 'a');
      await until(async () => f.loads.length, (c) => c === 2);
    });
  });

  it('a piece upstream no longer has is retired, not retried forever', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      await get(f, 'a');
      await until(() => get(f, 'a'), (r) => r.status === 200);
      f.gone = true;
      vi.setSystemTime(Date.now() + 5000);
      await get(f, 'a'); // due: triggers the check, which finds the piece gone
      await until(() => e.PIECES.head(`pieces/${prefixOf(f)}/a/current`), (o) => o === null);
      expect(await e.PIECES.head(`pieces/${prefixOf(f)}/a/v1.json`)).toBeNull();
      const st = await runInDurableObject(e.HOST_LOADER.getByName(f.host), (_i, state) => state.storage.get(`p:${prefixOf(f)}/a`));
      expect(st).toBeUndefined();
    });
  });

  it('a 404 for a piece that never loaded leaves no permanent record', async () => {
    const f = fakeSource();
    f.notFound = true;
    await withSources([f], async () => {
      await get(f, 'nope');
      const r = await until(() => get(f, 'nope'), (r) => r.status === 503);
      expect(((await r.json()) as { reason: string }).reason).toBe('not-found');
      expect(f.loads).toHaveLength(1);
      const keys = await runInDurableObject(e.HOST_LOADER.getByName(f.host), (_i, state) => state.storage.list({ prefix: 'p:' }));
      expect(keys.size).toBe(0);
    });
  });

  it('a job found half-run after the isolate died backs off instead of restarting at once', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      const id = `${prefixOf(f)}/crashy`;
      const stub = e.HOST_LOADER.getByName(f.host);
      await runInDurableObject(stub, (_i, state) => state.storage.put(`j:${id}`, { kind: 'load', startedAt: Date.now() }));
      await abortAllDurableObjects(); // the next call constructs a fresh instance that reads `j:` from storage
      await stub.status(id).catch(() => {}); // the first call on an aborted stub reports the abort
      const fresh = e.HOST_LOADER.getByName(f.host);
      expect(await fresh.status(id)).toMatchObject({ state: 'backoff' });
      await new Promise((r) => setTimeout(r, 50));
      expect(f.loads).toHaveLength(0);
      const jobs = await runInDurableObject(fresh, (_i, state) => state.storage.list({ prefix: 'j:' }));
      expect(jobs.size).toBe(0);
    });
  });

  it('answers 404 for a tfr/detail id that is not in the loaded TFR list, with no Durable Object record', async () => {
    const index = { piece: 'tfr/index', version: 'v', fetchedAt: '2026-11-28T00:00:00Z', features: [{ type: 'Feature', geometry: null, properties: { id: 'tfr/index#6/1', layer: 'tfr', notamId: '6/1' } }] };
    await e.PIECES.put('pieces/tfr/index/v.json', JSON.stringify(index));
    await e.PIECES.put('pieces/tfr/index/current', JSON.stringify({ version: 'v', fetchedAt: index.fetchedAt, checkedAt: Date.now() }));
    const res = await servePiece('tfr/detail/9/9999', new Request('https://x.test/'), e, ctx);
    expect(res.status).toBe(404);
    const recs = await runInDurableObject(e.HOST_LOADER.getByName('tfr.faa.gov'), (_i, state) => state.storage.list());
    expect([...recs.keys()].filter((k) => k.includes('tfr/detail'))).toEqual([]);
  });

  it('404s pieces the registry does not resolve', async () => {
    const f = fakeSource();
    await withSources([f], async () => {
      expect((await servePiece('zz/none', new Request('https://x.test/'), e, ctx)).status).toBe(404);
    });
  });
});

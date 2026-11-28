/**
 * HostLoader Durable Object, one per upstream host (D4). Owner: W1.
 *
 * Storage: `p:<pieceId>` -> PieceRecord (loaded version, checkedAt, failures, backoff) and
 * `j:<pieceId>` -> pending job kind (so a job survives eviction). Queue and in-flight set live in memory.
 * The alarm drains the queue with at most MAX_IN_FLIGHT loads for the host; every error is caught
 * inside so Cloudflare's automatic alarm retries never stack on the backoff (1 min doubling to 1 h).
 * Nothing retries by itself after a failure: the next request (or cron) past `retryAtMs` does.
 */
import { DurableObject } from 'cloudflare:workers';
import type { PieceBody } from '../../shared/contract';
import type { Env } from '../env';
import { defaultContext } from './source';
import { resolvePiece, sourceHosts } from './registry';
import { PieceGoneError, UpstreamError } from '../sources/http';
import { pieceObjectKey, pointerKey, type PiecePointer } from './store';

export type PieceStatus =
  | { state: 'ready'; version: string; fetchedAt: string; checkedAt: number; stale: boolean }
  | { state: 'queued' | 'loading'; retryAfterMs: number; previousVersion?: string }
  | { state: 'backoff'; retryAtMs: number; retryAfterMs: number; reason?: string; previousVersion?: string };

export const MAX_IN_FLIGHT = 2;
export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_MAX_MS = 3_600_000;
/** Jobs started per alarm invocation: one invocation's CPU budget is not shared by an unbounded queue. */
export const MAX_JOBS_PER_ALARM = 4;
/** Queued plus in-flight jobs per host; a flood of distinct ids gets a Retry-After instead of storage. */
export const MAX_QUEUE = 200;
const NEGATIVE_MS = 60_000;
const NEGATIVE_MAX = 256;

/** What clients see: a coarse code, never upstream text (that stays in the log). */
export function coarseReason(e: unknown): string {
  if (e instanceof UpstreamError && (e.status !== undefined || /^fetch failed/.test(e.message))) return 'upstream-unavailable';
  return 'upstream-invalid';
}

export function backoffMs(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

interface PieceRecord {
  version?: string;
  fetchedAt?: string;
  checkedAt?: number;
  failures: number;
  retryAtMs?: number;
  reason?: string;
}

/** `load` fetches the whole piece; `check` asks `version()` first and upgrades itself to `load` on change. */
type JobKind = 'load' | 'check';
interface Job {
  kind: JobKind;
  inflight: boolean;
}
/** Persisted job. `startedAt` is written before the load runs: finding it on boot means the isolate died mid-load. */
interface SavedJob {
  kind: JobKind;
  startedAt?: number;
}

const recKey = (id: string) => `p:${id}`;
const jobKey = (id: string) => `j:${id}`;

export class HostLoader extends DurableObject<Env> {
  private jobs = new Map<string, Job>();
  private running = new Set<Promise<void>>();
  private draining: Promise<void> | null = null;
  private startedThisAlarm = 0;
  /** Ids that upstream said do not exist, remembered briefly in memory so they leave no permanent record. */
  private negative = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.list<SavedJob | JobKind>({ prefix: 'j:' });
      const now = Date.now();
      for (const [k, v] of saved) {
        const id = k.slice(2);
        const job: SavedJob = typeof v === 'string' ? { kind: v } : v;
        if (job.startedAt === undefined) {
          this.jobs.set(id, { kind: job.kind, inflight: false });
          continue;
        }
        // The isolate died while this job ran (memory or CPU limit, eviction): count it as a failure and back off.
        const rec = (await ctx.storage.get<PieceRecord>(recKey(id))) ?? { failures: 0 };
        rec.failures += 1;
        rec.retryAtMs = now + backoffMs(rec.failures);
        rec.reason = 'upstream-invalid';
        await ctx.storage.put(recKey(id), rec);
        if (rec.version !== undefined) await this.writePointer(id, rec).catch(() => {});
        await ctx.storage.delete(k);
        console.error('HostLoader job interrupted, backing off', id, rec.failures);
      }
      if (this.jobs.size) await ctx.storage.setAlarm(now);
    });
  }

  private async rec(id: string): Promise<PieceRecord> {
    return (await this.ctx.storage.get<PieceRecord>(recKey(id))) ?? { failures: 0 };
  }

  private statusOf(id: string, rec: PieceRecord, now: number): PieceStatus | null {
    const job = this.jobs.get(id);
    const loaded = rec.version !== undefined;
    if (job && (job.kind === 'load' || !loaded)) {
      return { state: job.inflight ? 'loading' : 'queued', retryAfterMs: job.inflight ? 3000 : 2000, previousVersion: rec.version };
    }
    if (rec.retryAtMs !== undefined && rec.retryAtMs > now) {
      return { state: 'backoff', retryAtMs: rec.retryAtMs, retryAfterMs: rec.retryAtMs - now, reason: rec.reason, previousVersion: rec.version };
    }
    if (loaded) {
      return { state: 'ready', version: rec.version!, fetchedAt: rec.fetchedAt!, checkedAt: rec.checkedAt ?? 0, stale: rec.failures > 0 };
    }
    return null;
  }

  /** Current state without side effects. */
  async status(pieceId: string): Promise<PieceStatus | null> {
    return this.statusOf(pieceId, await this.rec(pieceId), Date.now());
  }

  /**
   * Enqueue the piece unless it is queued, in flight or in backoff; schedule the alarm; return the state.
   * With `revalidate`, the piece is already loaded: compare `source.version()` and reload only on change.
   */
  async ensure(pieceId: string, opts: { revalidate?: boolean } = {}): Promise<PieceStatus> {
    const resolved = resolvePiece(pieceId, this.env);
    if (!resolved) throw new Error(`unknown piece ${pieceId}`);
    const now = Date.now();
    const gone = this.negative.get(pieceId);
    if (gone !== undefined && gone > now) return { state: 'backoff', retryAtMs: gone, retryAfterMs: gone - now, reason: 'not-found' };
    let rec = await this.rec(pieceId);
    let loaded = rec.version !== undefined;
    // The pointer says loaded but the object may be gone (R2 lifecycle, manual delete): treat as a miss.
    if (loaded && !this.jobs.has(pieceId) && !(await this.env.PIECES.head(pieceObjectKey(pieceId, rec.version!)))) {
      rec = { failures: rec.failures, retryAtMs: rec.retryAtMs, reason: rec.reason };
      loaded = false;
    }
    // No awaits between here and the enqueue: dedupe relies on it.
    const existing = this.statusOf(pieceId, rec, now);
    if (existing && existing.state !== 'ready') return existing;
    if (this.jobs.has(pieceId)) return existing ?? this.statusOf(pieceId, rec, now)!;
    let kind: JobKind | null = null;
    if (!loaded) kind = 'load';
    else if (opts.revalidate && now - (rec.checkedAt ?? 0) >= resolved.source.checkIntervalMs(resolved.params)) kind = 'check';
    if (!kind) return existing!;
    if (this.jobs.size >= MAX_QUEUE) return { state: 'backoff', retryAtMs: now + 30_000, retryAfterMs: 30_000, reason: 'busy' };
    this.jobs.set(pieceId, { kind, inflight: false });
    await this.ctx.storage.put(jobKey(pieceId), { kind } satisfies SavedJob);
    await this.kick();
    return this.statusOf(pieceId, rec, now) ?? { state: 'queued', retryAfterMs: 2000 };
  }

  /** Cron entry: revalidate every piece this host has loaded whose `checkedAt` is due. */
  async refreshLoaded(): Promise<void> {
    const now = Date.now();
    const all = await this.ctx.storage.list<PieceRecord>({ prefix: 'p:' });
    let added = false;
    for (const [k, rec] of all) {
      const id = k.slice(2);
      if (rec.version === undefined || this.jobs.has(id)) continue;
      if (rec.retryAtMs !== undefined && rec.retryAtMs > now) continue;
      const resolved = resolvePiece(id, this.env);
      if (!resolved || now - (rec.checkedAt ?? 0) < resolved.source.checkIntervalMs(resolved.params)) continue;
      if (this.jobs.size >= MAX_QUEUE) break;
      this.jobs.set(id, { kind: 'check', inflight: false });
      await this.ctx.storage.put(jobKey(id), { kind: 'check' } satisfies SavedJob);
      added = true;
    }
    if (added) await this.kick();
  }

  private async kick(): Promise<void> {
    if (this.draining) this.pump();
    else await this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm(): Promise<void> {
    this.startedThisAlarm = 0;
    try {
      this.draining ??= this.drain().finally(() => {
        this.draining = null;
      });
      await this.draining;
    } catch (e) {
      console.error('HostLoader alarm failed', e);
    }
    if ([...this.jobs.values()].some((j) => !j.inflight) && !this.draining) {
      await this.ctx.storage.setAlarm(Date.now() + 1000).catch(() => {});
    }
  }

  private async drain(): Promise<void> {
    this.pump();
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  private pump(): void {
    for (const [id, job] of this.jobs) {
      if (this.running.size >= MAX_IN_FLIGHT || this.startedThisAlarm >= MAX_JOBS_PER_ALARM) return;
      if (job.inflight) continue;
      job.inflight = true;
      this.startedThisAlarm++;
      const p: Promise<void> = this.run(id, job)
        .catch((e) => console.error('HostLoader job crashed', id, e))
        .finally(() => {
          this.running.delete(p);
          this.pump();
        });
      this.running.add(p);
    }
  }

  private async run(id: string, job: Job): Promise<void> {
    try {
      await this.ctx.storage.put(jobKey(id), { kind: job.kind, startedAt: Date.now() } satisfies SavedJob);
      await this.execute(id, job);
    } catch (e) {
      console.error('piece job failed', id, e instanceof Error ? e.message : e);
      const rec = await this.rec(id);
      if (e instanceof PieceGoneError) {
        await this.retire(id, rec);
        this.remember(id);
      } else if (e instanceof UpstreamError && e.status === 404 && rec.version === undefined) {
        // Asked for something upstream does not have: answer "not found" for a minute, keep no permanent record.
        this.remember(id);
      } else {
        rec.failures += 1;
        rec.retryAtMs = Date.now() + backoffMs(rec.failures);
        rec.reason = coarseReason(e);
        await this.ctx.storage.put(recKey(id), rec);
        // The request path reads the pointer, so it learns about the backoff without a DO call per request.
        if (rec.version !== undefined) await this.writePointer(id, rec).catch(() => {});
      }
    } finally {
      this.jobs.delete(id);
      await this.ctx.storage.delete(jobKey(id)).catch(() => {});
    }
  }

  private remember(id: string): void {
    if (this.negative.size >= NEGATIVE_MAX) this.negative.delete(this.negative.keys().next().value!);
    this.negative.set(id, Date.now() + NEGATIVE_MS);
  }

  /** The piece is gone upstream (expired TFR): delete record, pointer and object so it is no longer served. */
  private async retire(id: string, rec: PieceRecord): Promise<void> {
    await this.env.PIECES.delete(pointerKey(id)).catch(() => {});
    if (rec.version) await this.env.PIECES.delete(pieceObjectKey(id, rec.version)).catch(() => {});
    await this.ctx.storage.delete(recKey(id)).catch(() => {});
  }

  private async execute(id: string, job: Job): Promise<void> {
    const resolved = resolvePiece(id, this.env);
    if (!resolved) throw new Error('piece no longer resolves');
    const { source, params } = resolved;
    const sctx = defaultContext(this.env);
    const rec = await this.rec(id);

    if (job.kind === 'check' && rec.version !== undefined) {
      const v = await source.version(params, sctx);
      if (v !== null && v === rec.version) {
        const next: PieceRecord = { ...rec, checkedAt: Date.now(), failures: 0, retryAtMs: undefined, reason: undefined };
        await this.ctx.storage.put(recKey(id), next);
        await this.writePointer(id, next);
        return;
      }
      job.kind = 'load';
    }

    const body: PieceBody = await source.load(params, sctx);
    if (!body || body.piece !== id || typeof body.version !== 'string' || !body.version || !Array.isArray(body.features)) {
      throw new Error('source returned an invalid piece body');
    }
    await this.env.PIECES.put(pieceObjectKey(id, body.version), JSON.stringify(body), { httpMetadata: { contentType: 'application/json' } });
    const next: PieceRecord = { version: body.version, fetchedAt: body.fetchedAt, checkedAt: Date.now(), failures: 0 };
    await this.ctx.storage.put(recKey(id), next);
    await this.writePointer(id, next);
    if (rec.version && rec.version !== body.version) {
      await this.env.PIECES.delete(pieceObjectKey(id, rec.version)).catch(() => {});
    }
  }

  private async writePointer(id: string, rec: PieceRecord): Promise<void> {
    const p: PiecePointer = { version: rec.version!, fetchedAt: rec.fetchedAt!, checkedAt: rec.checkedAt ?? 0 };
    if (rec.retryAtMs !== undefined) p.retryAtMs = rec.retryAtMs;
    await this.env.PIECES.put(pointerKey(id), JSON.stringify(p), { httpMetadata: { contentType: 'application/json' } });
  }
}

/**
 * Scheduled handler body: for each host in `sourceHosts()`, ask its HostLoader to refresh what it has loaded.
 * Never loads anything that was never requested (cron is a refresh, never the only way data arrives).
 */
export async function refreshLoaded(env: Env, ctx: ExecutionContext): Promise<void> {
  await Promise.allSettled(
    sourceHosts().map((host) => {
      const p = env.HOST_LOADER.getByName(host).refreshLoaded();
      ctx.waitUntil(p.catch(() => {}));
      return p;
    }),
  );
}

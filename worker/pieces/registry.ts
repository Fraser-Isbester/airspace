/**
 * Registers every source stub. Complete (W0): W2-W5 fill in their source files, never this one.
 * W1 and tests inject fakes with `withSources` instead of editing the list.
 */
import { arcgisSource } from '../sources/arcgis';
import { censusSource } from '../sources/census';
import { nasrSource } from '../sources/nasr';
import { notamSource } from '../sources/notam';
import { suaScheduleSource } from '../sources/sua-schedule';
import { tfrDetailSource, tfrIndexSource } from '../sources/tfr';
import { trafficSource } from '../sources/traffic';
import { wxSource } from '../sources/wx';
import type { Env } from '../env';
import type { PieceSource } from './source';

// Order matters only for overlap: ids are disjoint by construction (see test/scaffold/registry.test.ts).
export const SOURCES: readonly PieceSource<any>[] = [
  arcgisSource,
  nasrSource,
  tfrIndexSource,
  tfrDetailSource,
  suaScheduleSource,
  wxSource,
  censusSource,
  notamSource,
  trafficSource,
];

let override: readonly PieceSource<any>[] | null = null;

/** Test hook: runs `fn` with `sources` in place of SOURCES (restored afterwards, also on throw). */
export async function withSources<T>(sources: readonly PieceSource<any>[], fn: () => Promise<T>): Promise<T> {
  const prev = override;
  override = sources;
  try {
    return await fn();
  } finally {
    override = prev;
  }
}

export function activeSources(): readonly PieceSource<any>[] {
  return override ?? SOURCES;
}

export interface ResolvedPiece<P = unknown> {
  pieceId: string;
  source: PieceSource<P>;
  params: P;
}

/** The source that serves `pieceId` and its parsed params; null for unknown ids and for disabled sources (NOTAM without secrets). */
export function resolvePiece(pieceId: string, env: Env): ResolvedPiece | null {
  for (const source of activeSources()) {
    const params = source.match(pieceId);
    if (params !== null) return source.enabled && !source.enabled(env) ? null : { pieceId, source, params };
  }
  return null;
}

/**
 * Every upstream host, for the cron: it cannot enumerate Durable Objects, so it asks each host's
 * HostLoader to refresh what it has loaded.
 */
export function sourceHosts(): string[] {
  return [...new Set(activeSources().filter((s) => s.refreshOnCron !== false).map((s) => s.host))];
}

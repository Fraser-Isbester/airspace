/**
 * Triangulation Web Worker (earcut). Owner: W7 (volumes.ts is its only client).
 *
 * Loaded by volumes.ts as `new Worker(new URL('../data/worker.ts', import.meta.url), { type: 'module' })`
 * (Vite bundles it). Keep the triangulation itself a pure exported function so tests call it directly.
 *
 * Protocol: `TriangulateRequest` in, `TriangulateResponse` out. Vertex buffers are transferred, not copied.
 */
import earcut from 'earcut';

export interface Triangulation {
  /** Flat x,y pairs (lon, lat as given), one pair per ring vertex; the closing duplicate point is dropped. */
  vertices: Float32Array;
  /** Triangle corners as vertex indices (3 per triangle). */
  indices: Uint32Array;
}

/**
 * Pure core, exported for tests: one polygon (outer ring first, then holes) in, earcut triangles out.
 * Rings are GeoJSON-style closed rings; a repeated last point is dropped. Degenerate rings (< 3 points)
 * are skipped, and a degenerate outer ring yields an empty result.
 */
export function triangulateRings(rings: number[][][]): Triangulation {
  const flat: number[] = [];
  const holes: number[] = [];
  let kept = 0;
  for (let r = 0; r < rings.length; r++) {
    let ring = rings[r];
    if (ring.length > 1) {
      const a = ring[0];
      const b = ring[ring.length - 1];
      if (a[0] === b[0] && a[1] === b[1]) ring = ring.slice(0, -1);
    }
    if (ring.length < 3) {
      if (r === 0) return { vertices: new Float32Array(0), indices: new Uint32Array(0) };
      continue;
    }
    if (kept > 0) holes.push(flat.length / 2);
    for (const p of ring) flat.push(p[0], p[1]);
    kept++;
  }
  const indices = earcut(flat, holes.length ? holes : undefined, 2);
  return { vertices: Float32Array.from(flat), indices: Uint32Array.from(indices) };
}

export interface TriangulateRequest {
  job: number;
  /** One entry per polygon; `key` is echoed back so the caller can map results to features. */
  items: { key: number; rings: number[][][] }[];
}

export interface TriangulateResponse {
  job: number;
  results: { key: number; vertices: Float32Array; indices: Uint32Array }[];
}

export function handleRequest(req: TriangulateRequest): TriangulateResponse {
  return {
    job: req.job,
    results: req.items.map((it) => ({ key: it.key, ...triangulateRings(it.rings) })),
  };
}

// Only wire up the message handler inside a real worker global scope (importing this file elsewhere is inert).
declare const WorkerGlobalScope: unknown;
if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof (WorkerGlobalScope as never)) {
  const scope = self as unknown as {
    onmessage: ((e: MessageEvent<TriangulateRequest>) => void) | null;
    postMessage(msg: TriangulateResponse, transfer: Transferable[]): void;
  };
  scope.onmessage = (e) => {
    const res = handleRequest(e.data);
    scope.postMessage(
      res,
      res.results.flatMap((r) => [r.vertices.buffer, r.indices.buffer]),
    );
  };
}

import { describe, expect, it } from 'vitest';
import { ALL_LAYERS, fillTemplate, layerIdForPiece } from '../../shared/layers';
import type { Env } from '../../worker/env';
import { resolvePiece, SOURCES, sourceHosts, withSources } from '../../worker/pieces/registry';
import type { PieceSource } from '../../worker/pieces/source';

const env = {} as Env;
const withNms = { NMS_CLIENT_ID: 'a', NMS_CLIENT_SECRET: 'b' } as Env;

/** A concrete id for each manifest template, with an aligned tile. */
function concrete(id: string, tileDeg?: number): string {
  // {key} is a NOTAM id for TFR details and a view circle for traffic (shared/traffic.ts).
  const key = id.startsWith('traffic/') ? '296/-976/250' : '6/9880';
  return fillTemplate(id, { lat: tileDeg ? 30 : undefined, lon: tileDeg ? -100 : undefined, key });
}

describe('registry', () => {
  it('resolves every manifest piece id to exactly one source', () => {
    for (const layer of ALL_LAYERS) {
      for (const ref of layer.pieces) {
        const id = concrete(ref.id, ref.tileDeg);
        const hits = SOURCES.filter((s) => s.match(id) !== null);
        expect(hits.length, `${layer.id}: ${id}`).toBe(1);
        expect(resolvePiece(id, withNms), id).not.toBeNull();
      }
    }
  });
  it('maps every manifest piece to its layer', () => {
    for (const layer of ALL_LAYERS) {
      for (const ref of layer.pieces.filter((p) => p.role === 'geometry')) {
        expect(layerIdForPiece(concrete(ref.id, ref.tileDeg))).toBe(layer.id);
      }
    }
  });
  it('rejects unaligned tiles and unknown ids', () => {
    expect(resolvePiece('uas-nsr/31/-100', env)).toBeNull();
    expect(resolvePiece('obstacles/200/39/-105', env)).not.toBeNull();
    expect(resolvePiece('obstacles/200/39.5/-105', env)).toBeNull();
    expect(resolvePiece('class/x', env)).toBeNull();
    expect(resolvePiece('tfr/detail/abc', env)).toBeNull();
  });
  it('hides the NOTAM source without secrets', () => {
    expect(resolvePiece('notam/38/-98', env)).toBeNull();
    expect(resolvePiece('notam/38/-98', withNms)).not.toBeNull();
  });
  it('lists one host per upstream, with the host cap shared by sources on it', () => {
    expect(sourceHosts().sort()).toEqual(
      ['api-nms.aim.faa.gov', 'aviationweather.gov', 'nfdc.faa.gov', 'services6.arcgis.com', 'sua.faa.gov', 'tfr.faa.gov', 'tigerweb.geo.census.gov'].sort(),
    );
  });
  it('accepts injected fake sources without editing the registry', async () => {
    const fake: PieceSource<{ n: number }> = {
      name: 'fake',
      host: 'fake.test',
      match: (id) => (id === 'fake/1' ? { n: 1 } : null),
      checkIntervalMs: () => 1,
      version: async () => 'v1',
      load: async (_p, ctx) => ({ piece: 'fake/1', version: 'v1', fetchedAt: ctx.now().toISOString(), features: [] }),
    };
    await withSources([fake], async () => {
      expect(resolvePiece('fake/1', env)?.source).toBe(fake);
      expect(resolvePiece('class/b', env)).toBeNull();
      expect(sourceHosts()).toEqual(['fake.test']);
    });
    expect(resolvePiece('class/b', env)).not.toBeNull();
  });
});

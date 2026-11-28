/**
 * The normalized fixtures are the contract W6-W10 build against. These checks keep them honest:
 * every invariant here is a rule the Worker's normalizers must also satisfy.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Feature, PieceBody } from '../../shared/contract';
import { isLargePolygon } from '../../shared/geo';
import { suaJoinKey } from '../../shared/keys';
import { layerIdForPiece } from '../../shared/layers';

const ROOT = join(__dirname, '..', 'fixtures', 'pieces');
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = walk(ROOT).filter((f) => f.endsWith('.json'));
const pieces = new Map<string, PieceBody>(files.map((f) => {
  const body = JSON.parse(readFileSync(f, 'utf8')) as PieceBody;
  return [body.piece, body] as const;
}));
const get = (id: string): PieceBody => {
  const p = pieces.get(id);
  if (!p) throw new Error(`missing fixture ${id}`);
  return p;
};

function maxLon(f: Feature): number {
  let m = -Infinity;
  const visit = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') m = Math.max(m, c[0]);
    else if (Array.isArray(c)) c.forEach(visit);
  };
  if (f.geometry) visit(f.geometry.coordinates);
  return m;
}

describe('fixture files', () => {
  it('cover every required piece', () => {
    for (const id of ['class/b', 'class/e5-700', 'class/e5-other', 'sua/moa', 'boundary/adiz', 'airways/low', 'airports', 'nasr/apt', 'tfr/index', 'sua/schedule', 'tfr/detail/6/9880', 'tfr/detail/6/9661']) {
      expect(pieces.has(id), id).toBe(true);
    }
  });

  for (const f of files) {
    const rel = relative(ROOT, f);
    describe(rel, () => {
      const body = JSON.parse(readFileSync(f, 'utf8')) as PieceBody;
      it('has the PieceBody envelope', () => {
        expect(typeof body.piece).toBe('string');
        expect(typeof body.version).toBe('string');
        expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);
        expect(body.features.length).toBeGreaterThan(0);
      });
      it('has unique, prefixed ids and the right layer', () => {
        const ids = new Set<string>();
        for (const ft of body.features) {
          expect(ft.type).toBe('Feature');
          expect(ft.properties.id).toBe(ft.id);
          expect(ft.properties.id.startsWith(`${body.piece}#`)).toBe(true);
          expect(ids.has(ft.properties.id)).toBe(false);
          ids.add(ft.properties.id);
          expect(ft.properties.layer).toBe(layerIdForPiece(body.piece));
        }
      });
      it('keeps longitudes unwrapped (D9) and limits well formed', () => {
        for (const ft of body.features) {
          expect(maxLon(ft)).toBeLessThanOrEqual(20);
          for (const l of [ft.properties.lower, ft.properties.upper]) {
            if (!l) continue;
            expect(['MSL', 'AGL', 'SFC', 'STD', 'UNL']).toContain(l.ref);
            expect(l.ft === null || typeof l.ft === 'number').toBe(true);
            expect(typeof l.raw).toBe('string');
          }
        }
      });
    });
  }
});

describe('fixture content the packages rely on', () => {
  it('class/b shelves: one feature per shelf, DEN present with real limits', () => {
    const b = get('class/b');
    expect(b.features.some((f) => f.properties.ident === 'DEN')).toBe(true);
    expect(b.features.every((f) => f.geometry?.type === 'Polygon' && f.properties.lower && f.properties.upper)).toBe(true);
    expect(b.features.some((f) => f.properties.lower?.ref === 'MSL')).toBe(true);
  });
  it('class/e5-700 is AGL with no ident, and has a polygon above the large-polygon threshold', () => {
    const e = get('class/e5-700');
    expect(e.features.every((f) => f.properties.lower?.ref === 'AGL' && f.properties.lower.ft === 700)).toBe(true);
    expect(e.features.some((f) => isLargePolygon(f.geometry))).toBe(true);
    expect(e.features.some((f) => !isLargePolygon(f.geometry))).toBe(true);
  });
  it('class/e5-other has a state-scale polygon with a null upper', () => {
    const e = get('class/e5-other');
    expect(e.features.some((f) => isLargePolygon(f.geometry) && f.properties.upper?.ref === 'UNL')).toBe(true);
  });
  it('boundary/adiz has the Alaska polygon crossing 180, unwrapped', () => {
    const lons = get('boundary/adiz').features
      .filter((f) => f.properties.name?.startsWith('ALASKA'))
      .flatMap((f) => (f.geometry!.coordinates as number[][][]).flat().map((c) => c[0]));
    expect(Math.min(...lons)).toBeLessThan(-180);
    expect(Math.max(...lons)).toBeGreaterThan(-180);
    expect(lons.some((l) => l > 20)).toBe(false);
  });
  it('airports carry elevation, DEN is there, and overlap nasr/apt', () => {
    const a = get('airports');
    const den = a.features.find((f) => f.properties.ident === 'DEN');
    expect(typeof den?.properties.attrs?.elevFt).toBe('number');
    const apt = get('nasr/apt');
    expect(apt.features.every((f) => f.geometry === null)).toBe(true);
    const overlap = apt.features.filter((f) => a.features.some((x) => x.properties.ident === f.properties.ident));
    expect(overlap.length).toBeGreaterThan(0);
  });
  it('airways/low lines grouped by ident', () => {
    const w = get('airways/low');
    expect(w.features.every((f) => f.geometry && /LineString/.test(f.geometry.type) && f.properties.ident)).toBe(true);
  });
  it('tfr/index lists a TFR with no shape, and the schedule joins on notamId', () => {
    const idx = get('tfr/index');
    expect(idx.features.some((f) => f.geometry === null)).toBe(true);
    expect(idx.features.some((f) => f.geometry !== null)).toBe(true);
    const ids = new Set(idx.features.map((f) => f.properties.notamId));
    const sched = get('sua/schedule').features.filter((f) => f.properties.notamId);
    expect(sched.some((f) => ids.has(f.properties.notamId))).toBe(true);
  });
  it('SUA joins between sua/moa and sua/schedule on suaJoinKey', () => {
    const moa = new Set(get('sua/moa').features.map((f) => suaJoinKey(f.properties.ident ?? f.properties.name ?? '')));
    const sched = get('sua/schedule').features.filter((f) => f.properties.ident);
    expect(sched.some((f) => moa.has(suaJoinKey(f.properties.ident!, f.properties.type)))).toBe(true);
    expect(sched.some((f) => f.properties.times?.start)).toBe(true);
  });
  it('tfr detail fixtures: one feature per area, each with its own limits and times', () => {
    const multi = get('tfr/detail/6/9661');
    expect(multi.features).toHaveLength(3); // the raw XML has 3 areas
    expect(new Set(multi.features.map((f) => f.properties.times?.start)).size).toBeGreaterThan(1);
    const single = get('tfr/detail/6/9880');
    expect(single.features).toHaveLength(1);
    expect(single.features.every((f) => f.properties.notamId?.length)).toBe(true);
  });
});

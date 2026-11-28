/**
 * Limit construction for the PLAN section 5 normalization rules. Complete (W0).
 * Any source that has (value, unit, code) triples uses this instead of
 * re-deriving the rules: ArcGIS (W2), XNOTAM (W4), schedule feed (W4).
 *
 * - -9998 and 999999 (and NaN/empty) mean "not specified": ft null; uppers get ref UNL.
 *   An unspecified lower is { ft: null, ref: 'SFC' }; renderers treat a null lower as 0.
 * - UOM FL: value is hundreds of feet, ref STD.
 * - Code SFC: value 0 is the surface itself (ref SFC), any other value is AGL.
 *   HEI and AGL are AGL; ALT and MSL are MSL (HEI/ALT is inferred from samples, `raw` keeps the text).
 *   No code at all is MSL.
 * - `raw` is "<value> <uom> <code>" with absent parts left out, e.g. "1200 FT SFC", "180 FL STD".
 */
import type { Limit } from './contract';

export interface LimitInput {
  value: number | string | null | undefined;
  uom?: string | null;
  code?: string | null;
}

export const NOT_SPECIFIED = [-9998, 999999];

export function makeLimit(input: LimitInput, side: 'lower' | 'upper'): Limit {
  const uom = input.uom?.trim().toUpperCase() || '';
  const code = input.code?.trim().toUpperCase() || '';
  const text = typeof input.value === 'string' ? input.value.trim() : input.value;
  const raw = [text ?? '', uom, code].filter((p) => p !== '').join(' ');
  const v = text === '' || text == null ? NaN : Number(text);
  if (!Number.isFinite(v) || NOT_SPECIFIED.includes(v)) {
    return side === 'upper' ? { ft: null, ref: 'UNL', raw } : { ft: null, ref: 'SFC', raw };
  }
  if (uom === 'FL') return { ft: v * 100, ref: 'STD', raw };
  if (code === 'SFC') return { ft: v, ref: v === 0 ? 'SFC' : 'AGL', raw };
  if (code === 'HEI' || code === 'AGL') return { ft: v, ref: 'AGL', raw };
  if (code === 'STD') return { ft: v, ref: 'STD', raw };
  return { ft: v, ref: 'MSL', raw };
}

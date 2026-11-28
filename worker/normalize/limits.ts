/**
 * ArcGIS-only attribute normalization. Owner: W2. (W3-W5 use shared/limit.ts, shared/geo.ts instead.)
 *
 * `makeLimit` (shared/limit.ts) encodes the section 5 rules for a (value, uom, code) triple. This file is
 * the ArcGIS field mapping around it: the LOWER_ and UPPER_ columns, string altitude values on SUA,
 * space-padded codes, the free-text Floor/Ceiling of the UAS restriction layers, and the COUNTRY filter.
 */
import type { Limit } from '../../shared/contract';
import { makeLimit, NOT_SPECIFIED } from '../../shared/limit';

export type ArcgisAttrs = Record<string, string | number | null | undefined>;

function specified(v: string | number | null | undefined): boolean {
  if (v === null || v === undefined) return false;
  const text = typeof v === 'string' ? v.trim() : v;
  if (text === '') return false;
  const n = Number(text);
  return Number.isFinite(n) && !NOT_SPECIFIED.includes(n);
}

/**
 * LOWER_VAL/LOWER_UOM/LOWER_CODE and UPPER_* to Limits.
 * Absent when neither side has a value (ARTCC, FIR, ADIZ publish -9998 on both). When only one side is
 * specified both are returned, so a Class E with no ceiling keeps `{ ft: null, ref: 'UNL', raw: '-9998' }`.
 */
export function arcgisLimits(attrs: ArcgisAttrs): { lower?: Limit; upper?: Limit } {
  if (!specified(attrs.LOWER_VAL) && !specified(attrs.UPPER_VAL)) return {};
  return {
    lower: makeLimit({ value: attrs.LOWER_VAL, uom: asText(attrs.LOWER_UOM), code: asText(attrs.LOWER_CODE) }, 'lower'),
    upper: makeLimit({ value: attrs.UPPER_VAL, uom: asText(attrs.UPPER_UOM), code: asText(attrs.UPPER_CODE) }, 'upper'),
  };
}

function asText(v: string | number | null | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

/**
 * Free-text altitude as printed on the UAS restriction layers: "Surface", "400' AGL", "1,200 ft MSL".
 * `raw` keeps the original text. Unparseable text yields ft null (lower: SFC, upper: UNL).
 */
export function limitFromText(text: string | null | undefined, side: 'lower' | 'upper'): Limit {
  const raw = (text ?? '').trim();
  if (/^(surface|sfc|gnd|ground)$/i.test(raw)) return { ft: 0, ref: 'SFC', raw };
  const m = /^(?:FL\s*)?(\d[\d,]*(?:\.\d+)?)\s*(?:'|ft|feet)?\s*(AGL|AMSL|MSL|SFC)?$/i.exec(raw);
  if (!m) return side === 'upper' ? { ft: null, ref: 'UNL', raw } : { ft: null, ref: 'SFC', raw };
  const value = Number(m[1].replace(/,/g, ''));
  if (/^FL/i.test(raw)) return { ft: value * 100, ref: 'STD', raw };
  const ref = m[2]?.toUpperCase() === 'MSL' || m[2]?.toUpperCase() === 'AMSL' ? 'MSL' : 'AGL';
  return { ft: value, ref, raw };
}

/** COUNTRY spellings that mean the United States or one of its territories, upper case. Blank counts as US (Class and SUA rows leave it empty). */
const US_COUNTRY = new Set([
  'UNITED STATES',
  'US',
  'USA',
  'UNITED STATES OF AMERICA',
  'GU',
  'GUAM',
  'PR',
  'PUERTO RICO',
  '--PUERTO RICO',
  'VI',
  'AS',
  'AMERICAN SAMOA',
  'AMERICAN SOMOA', // sic, upstream spelling on a CTA row
  'MP',
  'NORTHERN MARIANA IS',
  'NORTHERN MARIANA ISLANDS',
  'US MISC PACIFIC IS',
  'WAKE ISLAND',
  'MIDWAY ISLANDS',
  'VIRGIN ISLANDS',
  'VIRGIN ISLANDS, U.S.',
]);

/** Boundary pieces that keep every country (an ADIZ, FIR or CTA is drawn wherever it is). */
const ANY_COUNTRY = new Set(['boundary/adiz', 'boundary/fir', 'boundary/cta']);

/** Section 5: drop rows whose COUNTRY is not the United States unless the layer is ADIZ, FIR or CTA. */
export function keepForCountry(attrs: ArcgisAttrs, pieceId: string): boolean {
  if (ANY_COUNTRY.has(pieceId)) return true;
  const raw = attrs.COUNTRY ?? attrs.Country;
  if (raw === null || raw === undefined) return true;
  const c = String(raw).trim().toUpperCase();
  return c === '' || US_COUNTRY.has(c);
}

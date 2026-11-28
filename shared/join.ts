/**
 * Pure join and altitude rules shared by the data client (W9) and the renderers
 * (W7, W8). Complete (W0). Decisions D12 and D13 live here so nobody re-derives them.
 */
import { CLASS_E_DRAW_CAP_FT, type Feature, type Props } from './contract';

/** Upper limit used for drawing when the data says unlimited (not Class E). */
export const UNLIMITED_DRAW_FT = 60000;

/** ident -> airport elevation in feet, from the `airports` piece (`attrs.elevFt`). */
export function airportGroundIndex(airports: Feature[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const f of airports) {
    const elev = f.properties.attrs?.elevFt;
    if (f.properties.ident && typeof elev === 'number') m.set(f.properties.ident, elev);
  }
  return m;
}

/** D12: airport elevation for airport-tied airspace, otherwise undefined (callers treat that as 0 ft). */
export function groundFtFor(props: Props, index: ReadonlyMap<string, number>): number | undefined {
  return props.ident ? index.get(props.ident) : undefined;
}

export interface DrawRange {
  /** MSL feet. */
  floorFt: number;
  ceilFt: number;
}

/**
 * Floor and ceiling in MSL feet for drawing. AGL and SFC limits sit above
 * `props.groundFt` (0 when unknown); MSL and STD are taken as is. A null lower is 0;
 * a null upper is the Class E cap for Class E types and UNLIMITED_DRAW_FT otherwise.
 * The detail panel never uses this: it shows `lower`/`upper` as published.
 */
export function drawRange(props: Props): DrawRange {
  const ground = props.groundFt ?? 0;
  const msl = (l: Props['lower']): number | null => {
    if (!l || l.ft === null) return null;
    return l.ref === 'AGL' || l.ref === 'SFC' ? l.ft + ground : l.ft;
  };
  const floorFt = msl(props.lower) ?? 0;
  const capped = props.type?.startsWith('CLASS_E') ? CLASS_E_DRAW_CAP_FT : UNLIMITED_DRAW_FT;
  const ceilFt = Math.max(msl(props.upper) ?? capped, floorFt);
  return { floorFt, ceilFt };
}

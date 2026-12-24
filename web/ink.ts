/** Layer colours are chosen for the dark map. On the light one, the same hue is darkened until it can be read. */
import { Color } from 'three';

/** The map's own background, behind and between base map tiles. Keep in step with --bg in style.css. */
export const PAPER = { dark: 0x0b1118, light: 0xeef1f4 } as const;
const MIN_CONTRAST = 5;

const luminance = (c: Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; // three keeps r, g, b linear
const PAPER_LUMINANCE = luminance(new Color(PAPER.light));

export function inkFor(color: string, light: boolean | undefined): Color {
  const c = new Color(color);
  if (!light) return c;
  const max = (PAPER_LUMINANCE + 0.05) / MIN_CONTRAST - 0.05;
  const l = luminance(c);
  // Scaling linear light keeps the hue and lands exactly on the wanted luminance.
  return l > max ? c.multiplyScalar(max / l) : c;
}

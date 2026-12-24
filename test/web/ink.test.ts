import { Color } from 'three';
import { describe, expect, it } from 'vitest';
import { ALL_LAYERS } from '../../shared/layers';
import { inkFor, PAPER } from '../../web/ink';

const lum = (c: Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

describe('inkFor', () => {
  it('leaves the dark map alone', () => {
    for (const l of ALL_LAYERS) expect(inkFor(l.style.color, false).getHexString()).toBe(new Color(l.style.color).getHexString());
  });
  it('gives every layer enough contrast on the light map', () => {
    const paper = lum(new Color(PAPER.light));
    for (const l of ALL_LAYERS) expect((paper + 0.05) / (lum(inkFor(l.style.color, true)) + 0.05), l.id).toBeGreaterThan(4.99);
  });
});

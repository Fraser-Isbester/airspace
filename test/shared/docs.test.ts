import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_LAYERS, GROUPS } from '../../shared/layers';

const DOCS = 'site/src/content/docs';

describe('docs', () => {
  it('the layer reference has every group, in the order and with the titles of the layer panel', () => {
    const page = readFileSync(`${DOCS}/layers.mdx`, 'utf8');
    const headings = [...page.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    const tables = [...page.matchAll(/<Layers group="(.+?)" \/>/g)].map((m) => m[1]);
    expect(headings).toEqual(GROUPS.map((g) => g.title));
    expect(tables).toEqual(GROUPS.map((g) => g.id));
  });
  it('links to the map name layers that exist', () => {
    const known = new Set(ALL_LAYERS.map((l) => l.id));
    for (const file of readdirSync(DOCS)) {
      for (const [, ids] of readFileSync(`${DOCS}/${file}`, 'utf8').matchAll(/\/labs\/airspace\/#[^)\s]*?\bl=([^&)\s]+)/g)) {
        for (const id of ids.split(',')) expect(known, `${file}: ${id}`).toContain(id);
      }
    }
  });
});

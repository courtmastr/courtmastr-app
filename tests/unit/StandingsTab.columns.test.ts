import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  resolve(__dirname, '../../src/features/public/components/snapshot/StandingsTab.vue'),
  'utf8'
);

describe('StandingsTab column CSS cascade', () => {
  it('hides .s-col--desktop once, after the Set W-L display rule and before the 540px media block', () => {
    const hideRule = /\.s-col--desktop\s*\{\s*display:\s*none/g;
    expect(source.match(hideRule)).toHaveLength(1);

    const hideIndex = source.search(hideRule);
    const setWlIndex = source.indexOf('.s-col--wl, .s-col--setwl');
    const mediaMatches = source.match(/@media \(min-width: 540px\)/g);

    expect(setWlIndex).toBeGreaterThan(-1);
    expect(mediaMatches).toHaveLength(1);
    expect(hideIndex).toBeGreaterThan(setWlIndex);
    expect(source.indexOf('@media (min-width: 540px)')).toBeGreaterThan(hideIndex);
  });
});

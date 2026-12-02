import { describe, expect, it } from 'vitest';

import { compare, countKinds, findLiterals, nextBaseline, stripComments } from '../../scripts/testing/token-scan.mjs';

describe('token scan', () => {
  it('finds each kind of literal with its line', () => {
    const source = [
      '<template><v-btn color="#1D4ED8" /></template>',
      '<style scoped>',
      '.a { color: #fff; background: rgba(0, 0, 0, 0.4); }',
      '.b { font-size: 14px; border-radius: 12px; }',
      '.c { box-shadow: 0 2px 4px black; background: linear-gradient(red, blue); }',
      '</style>',
    ].join('\n');
    const found = findLiterals(source);
    expect(countKinds(found)).toEqual({ hex: 2, rgb: 1, fontSize: 1, radius: 1, shadow: 1, gradient: 1 });
    expect(found.find((l) => l.kind === 'fontSize')?.line).toBe(4);
  });

  it('ignores tokens, theme variables, comments and slot names', () => {
    const source = [
      '<template #default><!-- #ff0000 --></template>',
      '/* color: #123456; */',
      '// see #403',
      '.a { color: var(--cm-ink); background: rgba(var(--v-theme-primary), 0.1); }',
      '.b { font-size: var(--cm-text-ui); border-radius: var(--cm-radius-card); box-shadow: none; }',
      '.c { box-shadow: var(--cm-shadow-overlay); }',
      '.d { background: url(https://example.com/a.png); }',
    ].join('\n');
    expect(findLiterals(source)).toEqual([]);
  });

  it('keeps line numbers when stripping comments', () => {
    expect(stripComments('/* a\nb */\n.x{}').split('\n')).toHaveLength(3);
  });

  it('fails a file over its own baseline even when another file went down', () => {
    const baseline = { 'a.vue': { hex: 3 }, 'b.vue': { hex: 3 } };
    const current = { 'a.vue': { hex: 1 }, 'b.vue': { hex: 4 } };
    expect(compare(current, baseline)).toEqual([{ file: 'b.vue', kind: 'hex', count: 4, allowed: 3 }]);
  });

  it('fails a new file with any literal, and a new kind in a known file', () => {
    const baseline = { 'a.vue': { hex: 1 } };
    const current = { 'a.vue': { hex: 1, rgb: 1 }, 'new.vue': { fontSize: 1 } };
    expect(compare(current, baseline).map((v) => `${v.file}:${v.kind}`)).toEqual(['a.vue:rgb', 'new.vue:fontSize']);
  });

  it('--update lowers counts and refuses to raise any', () => {
    expect(nextBaseline({ 'a.vue': { hex: 1 } }, { 'a.vue': { hex: 3 }, 'gone.vue': { rgb: 2 } })).toEqual({ baseline: { 'a.vue': { hex: 1 } } });
    expect(nextBaseline({ 'a.vue': { hex: 4 } }, { 'a.vue': { hex: 3 } }).violations).toHaveLength(1);
  });
});

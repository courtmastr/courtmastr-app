import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { DARK, LIGHT } from '@/styles/tokens.gen';

// The three generated outputs of src/styles/tokens.json carry the same value for every token (redesign PR 1).
const root = process.cwd();
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

interface Tokens {
  color: { light: Record<string, string>; dark: Record<string, string> };
  font: { display: string; body: string };
  radius: Record<string, string>;
  space: string[];
}

const tokens = JSON.parse(read('src/styles/tokens.json')) as Tokens;
const css = read('src/styles/tokens.css');
const mobile = read('apps/mobile/src/theme/tokens.gen.css');

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Custom properties declared inside the first block whose selector starts with `selector`. */
const block = (source: string, selector: string): Record<string, string> => {
  const start = source.indexOf(selector);
  const body = source.slice(source.indexOf('{', start) + 1, source.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/(--cm-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
};

describe('design tokens', () => {
  const lightCss = block(css, ':root');
  const darkCss = block(css, '.v-theme--courtmasterDarkTheme');
  const mobileCss = block(mobile, ':root');

  it('carries every light colour into the CSS and the TypeScript object', () => {
    for (const [key, value] of Object.entries(tokens.color.light)) {
      expect(lightCss[`--cm-${kebab(key)}`]?.toUpperCase(), key).toBe(value.toUpperCase());
      expect((LIGHT as Record<string, string>)[key], key).toBe(value);
    }
  });

  it('carries every dark colour into the dark block and the TypeScript object', () => {
    for (const [key, value] of Object.entries(tokens.color.dark)) {
      expect(darkCss[`--cm-${kebab(key)}`]?.toUpperCase(), key).toBe(value.toUpperCase());
      expect((DARK as Record<string, string>)[key], key).toBe(value);
    }
  });

  it('keeps the fixed --cm-dark-* set and the mobile names on the dark values', () => {
    expect(lightCss['--cm-dark-accent']?.toUpperCase()).toBe(tokens.color.dark.primary.toUpperCase());
    expect(lightCss['--cm-dark-bg']?.toUpperCase()).toBe(tokens.color.dark.bg.toUpperCase());
    expect(mobileCss['--cm-bg']?.toUpperCase()).toBe(tokens.color.dark.bg.toUpperCase());
    expect(mobileCss['--cm-text']?.toUpperCase()).toBe(tokens.color.dark.ink.toUpperCase());
    expect(mobileCss['--cm-display']).toBe(tokens.font.display);
  });

  it('writes type, radius and space', () => {
    expect(lightCss['--cm-font-body']).toBe(tokens.font.body);
    expect(lightCss['--cm-radius-card']).toBe(tokens.radius.card);
    tokens.space.forEach((v, i) => expect(lightCss[`--cm-space-${i + 1}`]).toBe(v));
  });

  it('marks every output as generated', () => {
    for (const source of [css, mobile, read('src/styles/tokens.gen.ts')]) expect(source).toContain('Do not edit');
  });
});

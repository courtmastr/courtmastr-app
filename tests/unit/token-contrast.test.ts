import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every documented colour pair in src/styles/tokens.json meets WCAG AA (redesign PR 2, spec 02 section 3.1), so a bad
// palette edit fails here without a browser. Text 4.5:1. A tint is the background its colour is used on.
interface Palette {
  primary: string; onPrimary: string; primaryTint: string; ink: string; muted: string; line: string; bg: string; surface: string;
  live: string; liveTint: string; ready: string; readyTint: string; problem: string; problemTint: string; neutral: string; neutralTint: string;
}
const tokens = JSON.parse(readFileSync(join(process.cwd(), 'src/styles/tokens.json'), 'utf8')) as { color: { light: Palette; dark: Palette } };

const channel = (hex: string, i: number): number => {
  const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string): number => 0.2126 * channel(hex, 0) + 0.7152 * channel(hex, 1) + 0.0722 * channel(hex, 2);
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const pairs = (p: Palette): Array<[string, string, string]> => [
  ['ink on surface', p.ink, p.surface],
  ['ink on bg', p.ink, p.bg],
  ['muted on surface', p.muted, p.surface],
  ['muted on bg', p.muted, p.bg],
  ['primary on surface', p.primary, p.surface],
  ['on-primary on primary', p.onPrimary, p.primary],
  ['ink on primary-tint', p.ink, p.primaryTint],
  ...(['live', 'ready', 'problem', 'neutral'] as const).flatMap((tone): Array<[string, string, string]> => [
    [`${tone} on its tint`, p[tone], p[`${tone}Tint`]],
    [`${tone} on surface`, p[tone], p.surface],
  ]),
];

describe('token contrast', () => {
  it('measures black on white as 21:1', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
  });

  for (const mode of ['light', 'dark'] as const) {
    for (const [name, fg, bg] of pairs(tokens.color[mode])) {
      it(`${mode}: ${name} is 4.5:1 or better`, () => {
        expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

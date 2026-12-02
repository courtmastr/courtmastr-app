import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The app is light only. A dark-scheme rule inside the logo turned it near white on a white bar
// for anyone whose device is in dark mode (staging walk, 2026-12-02).
describe('brand logo assets', () => {
  it.each(['courtmaster-lockup.svg', 'courtmaster-mark.svg'])('%s does not change colour with the device colour scheme', (file) => {
    const svg = readFileSync(resolve(process.cwd(), 'src/assets/brand', file), 'utf8');
    expect(svg).not.toContain('prefers-color-scheme');
  });
});

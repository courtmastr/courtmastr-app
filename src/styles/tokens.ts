// Design tokens, direction C "Scoreboard" (redesign PR 1). The only place colour hex appears in TypeScript: the
// Vuetify themes read these values, and src/styles/tokens.css repeats them as CSS custom properties (--cm-*) for
// styles. Change a value in both files.
//
// Contrast (WCAG 2, scripts/testing/contrast-scan.mjs): text on its tint is 4.68:1 or better (lowest: live on
// live-tint); muted on bg 6.3:1; on-primary on primary 18.6:1; dark accent text on dark surface 12.5:1.

export const LIGHT = {
  primary: '#111318',
  onPrimary: '#FFFFFF',
  primaryTint: '#FFF2B0',
  ink: '#111318',
  muted: '#555B66',
  line: '#D5D8DE',
  bg: '#F4F5F6',
  surface: '#FFFFFF',
  live: '#0A7A3D',
  liveTint: '#DFF3E6',
  ready: '#8A4B00',
  readyTint: '#FFF2B0',
  problem: '#B42318',
  problemTint: '#FDE8E6',
  neutral: '#4A5160',
  neutralTint: '#ECEEF1',
} as const;

export const DARK = {
  bg: '#0C0D10',
  surface: '#17191E',
  line: '#2B2E36',
  ink: '#F2F3F5',
  muted: '#A0A5B0',
  accent: '#FFD60A',
  onAccent: '#111318',
  live: '#4ADE80',
  problem: '#FF8A80',
} as const;

export const FONT_DISPLAY = "'Big Shoulders Display', 'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
export const FONT_BODY = "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif";

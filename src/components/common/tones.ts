// The four status tones of the Scoreboard palette (redesign PR 3). Every status colour on screen is one of these.
export type Tone = 'live' | 'ready' | 'problem' | 'neutral';

/** Vuetify theme colour key for each tone (the theme maps them to the tone tokens). */
export const TONE_COLOR: Record<Tone, string> = {
  live: 'success',
  ready: 'warning',
  problem: 'error',
  neutral: 'info',
};

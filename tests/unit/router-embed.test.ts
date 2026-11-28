// Embeddable pages (#231): inside a partner's frame the router opens the bracket, schedule and live-score embeds
// only, so a click can never bring the authenticated app into a foreign frame.
import { describe, expect, it } from 'vitest';
import { isEmbedLocation, isFramed, mayOpenLocation } from '@/router/embed';

describe('router embed rules', () => {
  it('treats only embed=true on the bracket, schedule and live-score routes as an embed', () => {
    expect(isEmbedLocation({ name: 'public-bracket', query: { embed: 'true' } })).toBe(true);
    expect(isEmbedLocation({ name: 'public-schedule', query: { embed: 'true', view: 'display' } })).toBe(true);
    expect(isEmbedLocation({ name: 'public-schedule', query: { embed: ['true'] } })).toBe(true);
    expect(isEmbedLocation({ name: 'public-schedule', query: {} })).toBe(false);
    expect(isEmbedLocation({ name: 'public-schedule', query: { embed: '1' } })).toBe(false);
    expect(isEmbedLocation({ name: 'tournament-dashboard', query: { embed: 'true' } })).toBe(false);
    expect(isEmbedLocation({ name: 'login', query: { embed: 'true' } })).toBe(false);
    expect(isEmbedLocation({ name: undefined, query: { embed: 'true' } })).toBe(false);
  });

  it('opens every location at the top level and only embeds inside a frame', () => {
    expect(mayOpenLocation({ name: 'dashboard', query: {} }, false)).toBe(true);
    expect(mayOpenLocation({ name: 'dashboard', query: {} }, true)).toBe(false);
    expect(mayOpenLocation({ name: 'tournament-public-page', query: {} }, true)).toBe(false);
    expect(mayOpenLocation({ name: 'public-schedule', query: { embed: 'true' } }, true)).toBe(true);
  });

  it('detects a frame by comparing the window with the top window', () => {
    const self = {};
    expect(isFramed({ self, top: self })).toBe(false);
    expect(isFramed({ self, top: {} })).toBe(true);
    expect(isFramed()).toBe(false);
  });
});

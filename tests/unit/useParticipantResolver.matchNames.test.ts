import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { useMatchStore } from '@/stores/matches';
import { useRegistrationStore } from '@/stores/registrations';
import type { Match, Player, Registration } from '@/types';

const makeMatch = (overrides: Partial<Match> = {}): Match => ({
  id: 'm1',
  tournamentId: 't1',
  categoryId: 'cat-1',
  round: 1,
  matchNumber: 1,
  bracketPosition: { bracket: 'winners', round: 1, position: 1 },
  participant1Id: 'reg-1',
  participant2Id: 'reg-2',
  participant1Name: 'Asha Rao',
  participant2Name: 'Smash Bros',
  status: 'ready',
  scores: [],
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

// Issue #241: a volunteer PIN session gets no registrations or players (SEC-08); the names come on the matches.
describe('useParticipantResolver: names carried on loaded matches', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('resolves from the match list when the registration store is empty', () => {
    const matchStore = useMatchStore();
    matchStore.matches = [makeMatch()];
    const { getParticipantName, getParticipantDisplay } = useParticipantResolver();

    expect(getParticipantName('reg-1')).toBe('Asha Rao');
    expect(getParticipantName('reg-2')).toBe('Smash Bros');
    expect(getParticipantDisplay('reg-1')).toEqual({ name: 'Asha Rao', isTeam: false, playerId: undefined });
  });

  it('resolves from the current match', () => {
    const matchStore = useMatchStore();
    matchStore.currentMatch = makeMatch({ id: 'm2', participant1Id: 'reg-3', participant1Name: 'Lin Wei' });
    const { getParticipantName } = useParticipantResolver();

    expect(getParticipantName('reg-3')).toBe('Lin Wei');
  });

  it('still answers TBD for an unknown or missing id', () => {
    const matchStore = useMatchStore();
    matchStore.matches = [makeMatch()];
    const { getParticipantName, getParticipantDisplay } = useParticipantResolver();

    expect(getParticipantName(undefined)).toBe('TBD');
    expect(getParticipantName('reg-9')).toBe('TBD');
    expect(getParticipantDisplay('reg-9').name).toBe('TBD');
  });

  it('prefers the registration store when the registration is loaded', () => {
    const registrationStore = useRegistrationStore();
    registrationStore.registrations = [{ id: 'reg-1', playerId: 'p1' } as Registration];
    registrationStore.players = [{ id: 'p1', firstName: 'Asha', lastName: 'Rao-Iyer' } as Player];
    const matchStore = useMatchStore();
    matchStore.matches = [makeMatch()];
    const { getParticipantName } = useParticipantResolver();

    expect(getParticipantName('reg-1')).toBe('Asha Rao-Iyer');
  });

  it('keeps the names when a later server answer for the same match carries none', () => {
    const matchStore = useMatchStore();
    matchStore.currentMatch = matchStore.applyServerMatch(makeMatch({ version: 1 }));
    matchStore.applyServerMatch(makeMatch({ version: 2, status: 'in_progress', participant1Name: undefined, participant2Name: undefined }));
    const { getParticipantName } = useParticipantResolver();

    expect(matchStore.currentMatch?.status).toBe('in_progress');
    expect(getParticipantName('reg-1')).toBe('Asha Rao');
    expect(getParticipantName('reg-2')).toBe('Smash Bros');
  });
});

// Issue 195 (AUD-094): one rule for a registration's display name, shared by useParticipantResolver and the screens.
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { playerFullName, registrationName } from '@/utils/participantNames';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import { useRegistrationStore } from '@/stores/registrations';
import type { Player, Registration } from '@/types';

const names: Record<string, string> = { p1: 'Asha Rao', p2: 'Lin Wei' };
const nameOf = (id: string): string | undefined => names[id];

describe('registrationName', () => {
  it('uses the team name first', () => {
    expect(registrationName({ teamName: 'Smash Bros', playerId: 'p1', partnerPlayerId: 'p2' }, nameOf, { fallback: 'TBD', pair: true })).toBe('Smash Bros');
  });

  it('names both players of a doubles entry without a team name when asked', () => {
    expect(registrationName({ playerId: 'p1', partnerPlayerId: 'p2' }, nameOf, { fallback: 'Unknown', pair: true })).toBe('Asha Rao / Lin Wei');
    expect(registrationName({ playerId: 'p1', partnerPlayerId: 'gone' }, nameOf, { fallback: 'Unknown', pair: true })).toBe('Asha Rao / Unknown');
    expect(registrationName({ playerId: 'p1', partnerPlayerId: 'p2' }, nameOf, { fallback: 'Unknown' })).toBe('Asha Rao');
  });

  it('falls back for a missing registration or player', () => {
    expect(registrationName(undefined, nameOf, { fallback: 'TBD' })).toBe('TBD');
    expect(registrationName({ playerId: 'gone' }, nameOf, { fallback: 'Unknown' })).toBe('Unknown');
    expect(registrationName({}, nameOf, { fallback: 'Unknown' })).toBe('Unknown');
  });

  it('formats a player as first and last name', () => {
    expect(playerFullName({ firstName: 'Asha', lastName: 'Rao' })).toBe('Asha Rao');
  });
});

describe('useParticipantResolver uses the shared rule', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const seed = (registrations: Partial<Registration>[], players: Partial<Player>[]): void => {
    const store = useRegistrationStore();
    store.registrations = registrations as Registration[];
    store.players = players as Player[];
  };

  it('names a doubles team by its team name, and both players when the team has none (QA-07)', () => {
    seed(
      [{ id: 'r1', teamName: 'Smash Bros', playerId: 'p1', partnerPlayerId: 'p2' }, { id: 'r2', playerId: 'p1', partnerPlayerId: 'p2' }],
      [{ id: 'p1', firstName: 'Asha', lastName: 'Rao' }, { id: 'p2', firstName: 'Lin', lastName: 'Wei' }],
    );
    const { getParticipantName, getParticipantDisplay } = useParticipantResolver();
    expect(getParticipantName('r1')).toBe('Smash Bros');
    expect(getParticipantDisplay('r1')).toEqual({ name: 'Smash Bros', isTeam: true, playerId: 'p1' });
    expect(getParticipantName('r2')).toBe('Asha Rao / Lin Wei');
    expect(getParticipantDisplay('r2').name).toBe('Asha Rao / Lin Wei');
  });

  it('answers TBD for a missing registration and Unknown for a missing player', () => {
    seed([{ id: 'r3', playerId: 'gone' }], []);
    const { getParticipantName, getParticipantDisplay } = useParticipantResolver();
    expect(getParticipantName('nope')).toBe('TBD');
    expect(getParticipantName('r3')).toBe('Unknown');
    expect(getParticipantDisplay('r3')).toEqual({ name: 'Unknown', isTeam: false, playerId: 'gone' });
  });
});

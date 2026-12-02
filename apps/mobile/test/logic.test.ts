import { describe, expect, it } from 'vitest';
import { buildPadView, checkTap, courtLabel, partnersOf, reachedDecidingInterval, resultLine, scoreLine, type PadMatch } from '../src/logic/scorePad';
import { syncChip } from '../src/logic/syncState';
import { formatWait, matchWait } from '../src/logic/wait';
import { parseScannedCode } from '../src/logic/appLink';
import { groupByDay, liveTournaments, matchHeadline, nextMatch } from '../src/logic/myMatches';
import { routeForPush } from '../src/logic/alerts';
import { formatPlayerCode, formatTournamentCode, greetingName, isCompletePlayerCode, pinFormProblem } from '../src/logic/codes';

describe('typed codes and greeting', () => {
  it('formats the tournament join code and leaves slugs and IDs alone', () => {
    expect(formatTournamentCode('sgp4k7')).toBe('SGP-4K7');
    expect(formatTournamentCode(' SGP-4K7 ')).toBe('SGP-4K7');
    expect(formatTournamentCode('summit-grand-prix')).toBe('summit-grand-prix');
    expect(formatTournamentCode('01M8H91EN0F2KWY9ZN1B4TQBYQ')).toBe('01M8H91EN0F2KWY9ZN1B4TQBYQ');
  });

  it('formats player codes and says which PIN field is wrong', () => {
    expect(formatPlayerCode('abcd2345')).toBe('ABCD-2345');
    expect(formatPlayerCode('ab0')).toBe('AB');
    expect(isCompletePlayerCode('ABCD-2345')).toBe(true);
    expect(isCompletePlayerCode('ABCD-234')).toBe(false);
    expect(pinFormProblem('', '', true)).toBe('both');
    expect(pinFormProblem('', '123456', true)).toBe('code');
    expect(pinFormProblem('SGP-4K7', '', true)).toBe('pin');
    expect(pinFormProblem('SGP-4K7', '12', true)).toBe('pinFormat');
    expect(pinFormProblem('', '123456', false)).toBeNull();
  });

  it('greets by first name, never by a piece of the email', () => {
    expect(greetingName('Liam Novak', 'liam.novak.su1070@example.com')).toBe('Liam');
    expect(greetingName('liam.novak.su1070', 'liam.novak.su1070@example.com')).toBeNull();
    expect(greetingName('liam.novak.su1070@example.com', 'liam.novak.su1070@example.com')).toBeNull();
    expect(greetingName('', null)).toBeNull();
  });
});
import type { MyMatch } from '../src/services/mobileEndpoints';

const base = (scores: PadMatch['scores'], status = 'in_progress'): PadMatch => ({
  id: 'm1',
  participant1Id: 'r1',
  participant2Id: 'r2',
  participant1Name: 'Novak / Lee',
  participant2Name: 'Chen / Diaz',
  status,
  scores,
  scoringConfig: { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 },
});

describe('score pad view', () => {
  it('shows names, points and games won, and swaps halves after a change of ends', () => {
    const match = base([
      { gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'r1' },
      { gameNumber: 2, score1: 4, score2: 7, isComplete: false },
    ]);
    const view = buildPadView(match);
    expect(view.gameNumber).toBe(2);
    expect(view.left).toMatchObject({ side: 'participant1', name: 'Novak / Lee', points: 4, gamesWon: 1 });
    expect(view.right).toMatchObject({ side: 'participant2', points: 7, gamesWon: 0 });
    expect(view.gameDecided).toBeNull();
    const swapped = buildPadView(match, true);
    expect(swapped.left.side).toBe('participant2');
    expect(swapped.right.side).toBe('participant1');
  });

  it('asks for game point at a valid final score and flags match point', () => {
    const game1 = buildPadView(base([{ gameNumber: 1, score1: 21, score2: 18, isComplete: false }]));
    expect(game1.gameDecided).toEqual({ winner: 'participant1', winnerName: 'Novak / Lee', score: '21-18' });
    expect(game1.matchPoint).toBe(false);
    const decider = buildPadView(
      base([
        { gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'r1' },
        { gameNumber: 2, score1: 19, score2: 21, isComplete: true, winnerId: 'r2' },
        { gameNumber: 3, score1: 20, score2: 22, isComplete: false },
      ]),
    );
    expect(decider.gameDecided?.winner).toBe('participant2');
    expect(decider.matchPoint).toBe(true);
  });

  it('does not treat 20-20 or 21-20 as decided (win by 2)', () => {
    expect(buildPadView(base([{ gameNumber: 1, score1: 21, score2: 20, isComplete: false }])).gameDecided).toBeNull();
  });

  it('falls back to badminton defaults and side labels', () => {
    const view = buildPadView({ id: 'x', status: 'in_progress', scores: [{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }] });
    expect(view.config.pointsToWin).toBe(21);
    expect(view.left.name).toBe('Side A');
  });
});

describe('tap rules (same as the server)', () => {
  it('refuses points before start, after a decided game and undo below zero', () => {
    expect(checkTap(base([{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }], 'ready'), 'participant1', 1).ok).toBe(false);
    expect(checkTap(base([{ gameNumber: 1, score1: 21, score2: 10, isComplete: false }]), 'participant2', 1).ok).toBe(false);
    expect(checkTap(base([{ gameNumber: 1, score1: 0, score2: 3, isComplete: false }]), 'participant1', -1).ok).toBe(false);
    expect(checkTap(base([{ gameNumber: 1, score1: 21, score2: 10, isComplete: false }]), 'participant1', -1).ok).toBe(true);
    expect(checkTap(base([{ gameNumber: 1, score1: 5, score2: 3, isComplete: false }]), 'participant2', 1).ok).toBe(true);
    expect(checkTap(base([], 'completed'), 'participant1', 1).ok).toBe(false);
  });

  it('prompts change of ends once when the leader reaches 11 in the deciding game', () => {
    const done = [
      { gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'r1' },
      { gameNumber: 2, score1: 19, score2: 21, isComplete: true, winnerId: 'r2' },
    ];
    const before = base([...done, { gameNumber: 3, score1: 10, score2: 8, isComplete: false }]);
    const after = base([...done, { gameNumber: 3, score1: 11, score2: 8, isComplete: false }]);
    expect(reachedDecidingInterval(before, after)).toBe(true);
    const later = base([...done, { gameNumber: 3, score1: 11, score2: 9, isComplete: false }]);
    expect(reachedDecidingInterval(after, later)).toBe(false);
    const game1Before = base([{ gameNumber: 1, score1: 10, score2: 0, isComplete: false }]);
    const game1After = base([{ gameNumber: 1, score1: 11, score2: 0, isComplete: false }]);
    expect(reachedDecidingInterval(game1Before, game1After)).toBe(false);
  });

  it('formats the score line', () => {
    expect(scoreLine([
      { gameNumber: 1, score1: 21, score2: 18, isComplete: true },
      { gameNumber: 2, score1: 0, score2: 0, isComplete: false },
    ])).toBe('21-18');
  });

  it('reads the final line from the winner and marks a retirement (R-09, Item 5)', () => {
    const games = [
      { gameNumber: 1, score1: 29, score2: 30, isComplete: true },
      { gameNumber: 2, score1: 21, score2: 0, isComplete: true },
      { gameNumber: 3, score1: 3, score2: 21, isComplete: true },
    ];
    expect(resultLine(games, 'participant2')).toBe('30-29, 0-21, 21-3');
    expect(resultLine(games, 'participant1')).toBe('29-30, 21-0, 3-21');
    expect(resultLine(games.slice(0, 2), 'participant2', 'retired')).toBe('30-29, 0-21 ret.');
  });
});

describe('sync chip', () => {
  it('covers synced, queued, offline and re-auth', () => {
    expect(syncChip({ pending: 0, authPaused: false, online: true })).toEqual({ tone: 'synced', label: 'Synced' });
    expect(syncChip({ pending: 3, authPaused: false, online: true })).toEqual({ tone: 'queued', label: '3 queued' });
    expect(syncChip({ pending: 2, authPaused: false, online: false }).tone).toBe('offline');
    expect(syncChip({ pending: 2, authPaused: true, online: true })).toEqual({ tone: 'auth', label: 'Sign in again · 2 saved' });
  });
});

describe('wait estimate', () => {
  const now = Date.parse('2026-11-27T10:00:00Z');
  it('rounds to 5 minutes and never shows an exact time', () => {
    expect(formatWait('2026-11-27T10:18:00Z', now)).toBe('about 20 min');
    expect(formatWait('2026-11-27T10:01:00Z', now)).toBe('any minute now');
    expect(formatWait('2026-11-27T11:30:00Z', now)).toBe('about 1.5 hours');
    expect(formatWait(null, now, 1)).toBe('next in line');
    expect(formatWait(null, now, 3)).toBe('3 matches ahead');
    expect(formatWait(null, now)).toBeNull();
  });

  it('R-05: no "starts any minute now" for a match with no published time unless it is on a court', () => {
    const queued = { status: 'scheduled', plannedStartAt: null, estimatedStartAt: '2026-11-27T10:00:00Z', queuePosition: 1 };
    expect(matchWait(queued, now)).toBeNull();
    expect(matchWait({ ...queued, plannedStartAt: '2026-11-27T10:30:00Z', estimatedStartAt: '2026-11-27T10:30:00Z' }, now)).toBe('about 30 min');
    expect(matchWait({ ...queued, status: 'ready', courtName: 'Court 2' }, now)).toBe('any minute now');
    expect(matchWait({ ...queued, status: 'completed' }, now)).toBeNull();
  });
});

describe('scanned codes', () => {
  it('reads signed app links, tournament links and bare codes', () => {
    const code = 'cml1.AbCdEfGh1234.sig_-9';
    expect(parseScannedCode(`https://courtmastr.app/l/${code}`)).toEqual({ kind: 'app_link', code });
    expect(parseScannedCode(`courtmastr://l/${code}`)).toEqual({ kind: 'app_link', code });
    expect(parseScannedCode('https://courtmastr.app/t/tnf-2026')).toEqual({ kind: 'tournament', slug: 'tnf-2026' });
    expect(parseScannedCode(code)).toEqual({ kind: 'app_link', code });
    expect(parseScannedCode('https://courtmastr.app/l/not-a-code')).toBeNull();
    expect(parseScannedCode('javascript:alert(1)')).toBeNull();
    expect(parseScannedCode('hello')).toBeNull();
    expect(parseScannedCode('')).toBeNull();
  });
});

const mm = (over: Partial<MyMatch>): MyMatch => ({ matchId: 'x', tournamentId: 't', categoryId: 'c', registrationId: 'r', status: 'scheduled', ...over });

describe('my matches', () => {
  it('picks live first, then court-assigned, then earliest', () => {
    const a = mm({ matchId: 'a', plannedStartAt: '2026-11-27T09:00:00Z' });
    const b = mm({ matchId: 'b', status: 'ready', courtId: 'c1', plannedStartAt: '2026-11-27T11:00:00Z' });
    const c = mm({ matchId: 'c', status: 'in_progress' });
    const done = mm({ matchId: 'd', status: 'completed' });
    expect(nextMatch([a, b, c, done])?.matchId).toBe('c');
    expect(nextMatch([a, b, done])?.matchId).toBe('b');
    expect(nextMatch([a, done])?.matchId).toBe('a');
    expect(nextMatch([done])).toBeNull();
  });

  it('groups by day with unscheduled last', () => {
    const now = new Date('2026-11-27T08:00:00');
    const groups = groupByDay(
      [mm({ matchId: 'u' }), mm({ matchId: 't2', plannedStartAt: new Date('2026-11-28T09:00:00').toISOString() }), mm({ matchId: 't1', plannedStartAt: new Date('2026-11-27T10:00:00').toISOString() })],
      now,
    );
    expect(groups.map((g) => g.label)).toEqual(['Today', 'Tomorrow', 'Time to be set']);
  });

  it('opens the exact match card from a push', () => {
    expect(routeForPush({ tournamentId: 't1', matchId: 'm1' })).toBe('/tabs/matches/t1/m1');
    expect(routeForPush(undefined)).toBe('/tabs/today');
  });
});

describe('serving labels (#280)', () => {
  it('splits a doubles pair and names the service court', () => {
    expect(partnersOf('A. Lee / B. Tan')).toEqual(['A. Lee', 'B. Tan']);
    expect(partnersOf('Rohan Lim')).toBeNull();
    expect(courtLabel('right')).toBe('Right court');
    expect(courtLabel('left')).toBe('Left court');
  });
});

describe('liveTournaments', () => {
  const m = (tournamentId: string, status: string, liveScores = true) =>
    ({ matchId: `m-${tournamentId}-${status}`, tournamentId, tournamentSlug: `s-${tournamentId}`, liveScores, categoryId: 'c', registrationId: 'r', status }) as never;

  it('keeps tournaments with live scores and a match to play, at most three', () => {
    const picked = liveTournaments([m('a', 'ready'), m('b', 'completed'), m('c', 'in_progress', false), m('d', 'scheduled'), m('e', 'ready'), m('f', 'ready'), m('a', 'scheduled')]);
    expect([...picked]).toEqual([['a', 's-a'], ['d', 's-d'], ['e', 's-e']]);
  });
});

describe('on deck (spec 02 section 4.6)', () => {
  it('a called match not yet started reads "On deck, {court}"', () => {
    expect(matchHeadline(mm({ calledCourtId: 'c1', courtName: 'Court 1' }), '10:00')).toBe('On deck, Court 1');
    expect(matchHeadline(mm({ calledCourtId: 'c1' }), '10:00')).toBe('On deck, get ready');
    expect(matchHeadline(mm({ calledCourtId: 'c1', calledCourtName: 'Court 2' }), '10:00')).toBe('On deck, Court 2');
  });

  it('a withdrawn call returns to the waiting text; a started match reads live', () => {
    expect(matchHeadline(mm({ calledCourtId: null }), '10:00')).toBe('Planned 10:00');
    expect(matchHeadline(mm({ calledCourtId: null }), null)).toBe('Time to be set');
    expect(matchHeadline(mm({ status: 'in_progress', courtName: 'Court 1', calledCourtId: null }), null)).toBe('Live on Court 1');
  });

  it('the called match comes before a merely planned one', () => {
    const planned = mm({ matchId: 'p', plannedStartAt: '2026-12-01T09:00:00Z' });
    const called = mm({ matchId: 'd', calledCourtId: 'c1', plannedStartAt: '2026-12-01T11:00:00Z' });
    expect(nextMatch([planned, called])?.matchId).toBe('d');
  });
});

import { leagueSessionCards, leagueStatus } from '../src/logic/league';
import type { MyLeagueSession } from '../src/services/mobileEndpoints';

describe('league session cards (spec 05 5c)', () => {
  const session = (over: Partial<MyLeagueSession> = {}): MyLeagueSession => ({
    tournamentId: 'l1', tournamentName: 'Tuesday League', sessionId: 's1', sessionName: 'Week 3', categoryId: 'c-s1', day: '2026-12-01', state: 'locked', inLineup: false, standby: false, late: false, ...over,
  });
  const fixture = (matchId: string, over: Partial<MyMatch> = {}): MyMatch =>
    ({ matchId, tournamentId: 'l1', categoryId: 'c-s1', categoryName: 'Week 3', registrationId: 'fx', status: 'scheduled', ...over }) as MyMatch;

  it('labels lineup, standby, late and open sessions', () => {
    expect(leagueStatus(session({ inLineup: true }))).toBe('In the lineup');
    expect(leagueStatus(session({ standby: true }))).toBe('Standby, no fixtures');
    expect(leagueStatus(session({ standby: true, late: true }))).toBe('Standby: arrived after the lineup was locked');
    expect(leagueStatus(session({ state: 'open', standby: true }))).toBe('Checked in. The lineup is not locked yet.');
    expect(leagueStatus(session({ state: 'open' }))).toBe('The lineup is not locked yet');
  });

  it("lists a lineup player's fixtures of that session only, in start order", () => {
    const matches = [
      fixture('r2', { round: 2, plannedStartAt: '2026-12-01T19:20:00Z' }),
      fixture('r1', { round: 1, plannedStartAt: '2026-12-01T19:00:00Z' }),
      fixture('other-session', { categoryId: 'c-s4', categoryName: 'Week 4' }),
      // Another session with the same name: only the category id tells them apart.
      fixture('same-name', { categoryId: 'c-s9', categoryName: 'Week 3' }),
      fixture('other-league', { tournamentId: 'l2' }),
    ];
    const [card] = leagueSessionCards([session({ inLineup: true })], matches);
    expect(card.fixtures.map((m) => m.matchId)).toEqual(['r1', 'r2']);
    expect(leagueSessionCards([session({ standby: true })], matches)[0].fixtures).toEqual([]);
  });
});

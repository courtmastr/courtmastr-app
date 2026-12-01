import { describe, expect, it } from 'vitest';
import {
  appendRevision,
  applyLedgerChanges,
  plannerObstacles,
  resetMatch,
  setAttendance,
  validatePlacement,
  assignToCourt,
  attendanceConditionHolds,
  bibConditionHolds,
  bookCourtWindow,
  callToCourt,
  checkFixturesAgainstLineup,
  claimBib,
  closeSession,
  completeMatch,
  correctionDecision,
  createLedger,
  currentOfficial,
  decodeLedgerSlot,
  encodeLedgerSlot,
  entryReadiness,
  estimateLedgerBytes,
  failedConditions,
  floorInvariantViolations,
  leagueStandings,
  lockLineup,
  lockSlots,
  moveSlot,
  noteOfficialResult,
  openSession,
  publishCategory,
  recordAttendance,
  reopenSession,
  replaceCall,
  replanCategories,
  resultsUsedBy,
  rotatingDoublesFixtures,
  seasonStandings,
  startMatch,
  startWithoutCourt,
  undoCall,
  vacateCourt,
  type AttendanceBook,
  type FloorState,
  type LedgerSlot,
  type ResultRevision,
  type VenueDayLedger,
} from '../src';

const present = (...ids: string[]): AttendanceBook => Object.fromEntries(ids.map((id) => [id, { disposition: 'present' as const, version: 1 }]));
const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};

describe('venue-day ledger', () => {
  const ctx = { restMinutes: 15 };
  const slot = (courtId: string, start: number, personIds: string[], categoryId = 'singles', flags = ''): LedgerSlot => ({ courtId, start, end: start + 30, flags, categoryId, personIds });
  const base = (): VenueDayLedger => must(replanCategories(createLedger('v1', '2026-12-05'), ['singles'], { m1: slot('C1', 540, ['a', 'b']), m2: slot('C2', 540, ['c', 'd']) }, ctx)).ledger;

  it('generates at version 1 and bumps the version once per applied change', () => {
    const l = base();
    expect(l.version).toBe(1);
    expect(must(moveSlot(l, 'm2', { courtId: 'C2', start: 600, end: 630 }, ctx)).ledger.version).toBe(2);
  });

  it('refuses a move that collides and returns the version unchanged', () => {
    const r = moveSlot(base(), 'm2', { courtId: 'C1', start: 550, end: 580 }, ctx);
    expect(r).toMatchObject({ ok: false, conflicts: [{ code: 'COURT_OVERLAP', matchId: 'm2', conflictingMatchId: 'm1' }] });
  });

  it('never moves or removes a locked, published or live slot, but regenerating keeps them where they are', () => {
    const locked = must(lockSlots(base(), ['m1'], ctx)).ledger;
    expect(locked.slots.m1.flags).toBe('L');
    expect(moveSlot(locked, 'm1', { courtId: 'C1', start: 600, end: 630 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'SCHEDULE_ASSIGNMENT_LOCKED' }] });
    const published = must(publishCategory(locked, 'singles', ctx)).ledger;
    expect([published.slots.m1.flags, published.slots.m2.flags]).toEqual(['LP', 'P']);
    expect(moveSlot(base(), 'm2', { courtId: 'C2', start: 600, end: 630 }, { ...ctx, liveMatchIds: ['m2'] })).toMatchObject({ ok: false, conflicts: [{ code: 'MATCH_NOT_PLAYABLE' }] });
    // Regenerate: m1 is locked, so only the draft m2 is replaced; m3 is new.
    const regen = must(replanCategories(locked, ['singles'], { m3: slot('C2', 600, ['e', 'f']) }, ctx)).ledger;
    expect(Object.keys(regen.slots).sort()).toEqual(['m1', 'm3']);
    expect(regen.slots.m1).toEqual(locked.slots.m1);
  });

  it('lifts rest with a reason, never an overlap', () => {
    const rest = { courtId: 'C2', start: 580, end: 610 };
    const withD = must(replanCategories(base(), ['doubles'], { d1: slot('C2', 640, ['a', 'x'], 'doubles') }, ctx)).ledger;
    expect(moveSlot(withD, 'd1', rest, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_REST', personId: 'a', nextFreeAt: 585 }] });
    expect(moveSlot(withD, 'd1', rest, ctx, { reason: 'player asked' })).toMatchObject({ ok: true, overridden: [{ code: 'PLAYER_REST' }] });
    expect(moveSlot(withD, 'd1', { courtId: 'C2', start: 550, end: 580 }, ctx, { reason: 'please' }).ok).toBe(false);
  });

  it('books court windows per competition and names who holds a clashing court', () => {
    const day = must(bookCourtWindow(createLedger('v1', '2026-12-05'), { courtId: 'C1', holder: 'tour', start: 540, end: 720 })).ledger;
    expect([day.version, day.windowsVersion, day.windows]).toEqual([1, 1, [{ courtId: 'C1', holder: 'tour', start: 540, end: 720 }]]);
    expect(bookCourtWindow(day, { courtId: 'C1', holder: 'league', start: 700, end: 780 })).toEqual({ ok: false, code: 'COURT_WINDOW_CONFLICT', holder: 'tour', courtId: 'C1', until: 720 });
    const both = must(bookCourtWindow(day, { courtId: 'C1', holder: 'league', start: 720, end: 780 })).ledger;
    expect([both.version, both.windowsVersion, both.windows.length]).toEqual([2, 2, 2]);
    // The ledger's own windows are checked on every slot change: the league cannot use the tournament's time.
    const slot = { courtId: 'C1', start: 700, end: 730, flags: '', categoryId: 'S1', personIds: ['x'] };
    expect(applyLedgerChanges(both, { f1: slot }, { restMinutes: 0, competitionId: 'league' })).toMatchObject({ ok: false, conflicts: [{ code: 'OUTSIDE_WINDOW', holder: 'tour' }] });
    expect(applyLedgerChanges(both, { f1: { ...slot, start: 720, end: 750 } }, { restMinutes: 0, competitionId: 'league' }).ok).toBe(true);
  });

  it('round-trips the stored slot shape and stays far under the item limit at 400 slots', () => {
    const s: LedgerSlot = { courtId: 'C1', start: 540, end: 570, flags: 'LP', categoryId: 'singles', personIds: ['p1', 'p2'] };
    expect(decodeLedgerSlot(encodeLedgerSlot(s))).toEqual(s);
    expect(decodeLedgerSlot('C1|0|30||cat|')).toEqual({ courtId: 'C1', start: 0, end: 30, flags: '', categoryId: 'cat', personIds: [] });
    const owned: LedgerSlot = { ...s, owner: 't:01JDQT' };
    expect(encodeLedgerSlot(owned)).toBe('C1|540|570|LP|singles|p1,p2|t:01JDQT');
    expect(() => encodeLedgerSlot({ ...owned, categoryId: 'a|b' })).toThrow(/separator/);
    expect(() => encodeLedgerSlot({ ...owned, personIds: ['p1,p9'] })).toThrow(/separator/);
    expect(decodeLedgerSlot(encodeLedgerSlot(owned))).toEqual(owned);
    const ulid = (n: number): string => `01JDQ${String(n).padStart(21, '0')}`;
    const slots = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [ulid(i), { courtId: ulid(1000 + (i % 12)), start: 540 + 30 * Math.floor(i / 12), end: 570 + 30 * Math.floor(i / 12), flags: 'P', categoryId: ulid(2000 + (i % 6)), personIds: [ulid(3000 + 4 * i), ulid(3001 + 4 * i), ulid(3002 + 4 * i), ulid(3003 + 4 * i)] }]),
    );
    const bytes = estimateLedgerBytes({ venueId: ulid(9), day: '2026-12-05', version: 40, slots, windows: [], windowsVersion: 0 });
    // The spike measured about 58 KB for 400 slots; the item limit is 400 KB.
    expect(bytes).toBeGreaterThan(50_000);
    expect(bytes).toBeLessThan(80_000);
  });
});

describe('floor rules', () => {
  const rules = { restMinutes: 15 };
  const start = (): FloorState => ({
    courts: { C1: { id: 'C1' }, C2: { id: 'C2' } },
    matches: {
      m1: { id: 'm1', personIds: ['a', 'b'], status: 'ready' },
      m2: { id: 'm2', personIds: ['c', 'd'], status: 'ready' },
      m3: { id: 'm3', personIds: ['a', 'e'], status: 'ready' },
    },
    persons: {},
    attendance: present('a', 'b', 'c', 'd'),
  });

  it('assigns, calls, starts, completes with release and on-deck promotion', () => {
    let s = must(assignToCourt(start(), { matchId: 'm1', courtId: 'C1', now: 600 }, rules)).state;
    s = must(callToCourt(s, { matchId: 'm2', courtId: 'C1', now: 601 }, rules)).state;
    expect(s.courts.C1).toEqual({ id: 'C1', current: 'm1', onDeck: 'm2' });
    expect(startMatch(s, { matchId: 'm1', courtId: 'C2' }).ok).toBe(false); // m1 is on C1, not C2
    s = must(startMatch(s, { matchId: 'm1', courtId: 'C1' })).state;
    const done = must(completeMatch(s, { matchId: 'm1', now: 630 }));
    expect(done.state.courts.C1).toEqual({ id: 'C1', current: 'm2' });
    expect(done.state.matches.m2.status).toBe('on_court');
    expect(done.state.persons.a).toEqual({ lastFinishedAt: 630, lastMatchId: 'm1' });
    expect(done.conditions[0]).toEqual({ item: 'court', courtId: 'C1', current: 'm1', onDeck: 'm2' });
    expect(floorInvariantViolations(done.state)).toEqual([]);
  });

  it('refuses a person in two places and a missing person, and lifts only rest and attendance with a reason', () => {
    const s = must(assignToCourt(start(), { matchId: 'm1', courtId: 'C1', now: 600 }, rules)).state;
    const r = assignToCourt(s, { matchId: 'm3', courtId: 'C2', now: 600 }, rules, { reason: 'go' });
    expect(r.ok ? [] : r.conflicts.map((c) => [c.code, c.personId, c.conflictingMatchId])).toEqual([
      ['PLAYER_OVERLAP', 'a', 'm1'],
      ['NOT_PRESENT', 'e', null],
    ]);
    const after = must(completeMatch(s, { matchId: 'm1', now: 630 })).state;
    const withE = { ...after, attendance: { ...after.attendance, ...present('e') } };
    expect(assignToCourt(withE, { matchId: 'm3', courtId: 'C2', now: 635 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_REST', personId: 'a', conflictingMatchId: 'm1', nextFreeAt: 645 }] });
    const lifted = must(assignToCourt(withE, { matchId: 'm3', courtId: 'C2', now: 635 }, rules, { reason: 'player asked' }));
    expect(lifted.overridden.map((c) => c.code)).toEqual(['PLAYER_REST']);
    expect(lifted.conditions.find((c) => c.item === 'person' && c.personId === 'a')).toEqual({ item: 'person', personId: 'a', matchId: null });
  });

  it('two desks racing for one court: the second write fails its conditions', () => {
    const s = start();
    const first = must(assignToCourt(s, { matchId: 'm1', courtId: 'C1', now: 600 }, rules));
    const second = must(assignToCourt(s, { matchId: 'm2', courtId: 'C1', now: 600 }, rules));
    expect(failedConditions(first.state, second.conditions)).toEqual([{ item: 'court', courtId: 'C1', current: null, onDeck: null }]);
  });

  it('completion fails its condition when a call landed meanwhile, so the promotion is never lost', () => {
    const s = must(assignToCourt(start(), { matchId: 'm1', courtId: 'C1', now: 600 }, rules)).state;
    const complete = must(completeMatch(s, { matchId: 'm1', now: 630 }));
    const called = must(callToCourt(s, { matchId: 'm2', courtId: 'C1', now: 620 }, rules)).state;
    expect(failedConditions(called, complete.conditions)).toEqual([{ item: 'court', courtId: 'C1', current: 'm1', onDeck: null }]);
  });

  it('undo frees the call; replace swaps it in one write with one condition per record', () => {
    const s = must(callToCourt(start(), { matchId: 'm1', courtId: 'C1', now: 600 }, rules)).state;
    const undone = must(undoCall(s, { matchId: 'm1', courtId: 'C1' })).state;
    expect([undone.courts.C1, undone.matches.m1.status, undone.persons.a]).toEqual([{ id: 'C1' }, 'ready', {}]);
    const replaced = must(replaceCall({ ...s, attendance: present('a', 'b', 'e') }, { matchId: 'm3', courtId: 'C1', now: 601 }, rules));
    expect(replaced.state.courts.C1.onDeck).toBe('m3');
    const keys = replaced.conditions.map((c) => (c.item === 'window' ? 'window' : c.item === 'court' ? `court:${c.courtId}` : c.item === 'match' ? c.matchId : `${c.item}:${c.personId}`));
    expect(new Set(keys).size).toBe(keys.length);
    expect(replaced.conditions.find((c) => c.item === 'person' && c.personId === 'a')).toEqual({ item: 'person', personId: 'a', matchId: 'm1' });
    expect(floorInvariantViolations(replaced.state)).toEqual([]);
  });
});

describe('attendance and bibs', () => {
  it('a doubles entry is ready only when both people are present; a late partner stays missing', () => {
    let book: AttendanceBook = {};
    book = recordAttendance(book, 'pat', 'present').book;
    book = recordAttendance(book, 'lee', 'absent').book;
    expect(entryReadiness(['pat', 'lee'], book)).toEqual({ ready: false, missing: ['lee'] });
    const second = recordAttendance(book, 'pat', 'present');
    expect([second.changed, second.condition]).toEqual([false, null]);
    const late = recordAttendance(book, 'lee', 'late');
    expect(late.condition).toEqual({ personId: 'lee', version: 1 });
    expect(attendanceConditionHolds(late.book, late.condition!)).toBe(false);
    expect(attendanceConditionHolds(book, late.condition!)).toBe(true);
    // Late means not here yet: the partner stays missing until marked present.
    expect(entryReadiness(['pat', 'lee'], late.book)).toEqual({ ready: false, missing: ['lee'] });
    expect(entryReadiness(['pat', 'lee'], recordAttendance(late.book, 'lee', 'present').book)).toEqual({ ready: true, missing: [] });
  });

  it('only present counts as present', () => {
    const dispositions = ['present', 'late', 'standby', 'absent', 'withdrawn'] as const;
    expect(dispositions.map((d) => entryReadiness(['x'], { x: { disposition: d, version: 1 } }).ready)).toEqual([true, false, false, false, false]);
    expect(entryReadiness(['x'], {}).ready).toBe(false);
  });

  it('one bib per person per tournament, the same in every division', () => {
    let book = { byNumber: {}, byPerson: {} };
    const pat = must(claimBib(book, 'pat'));
    book = pat.book;
    expect(pat.bib).toBe(1);
    // Pat's second division check-in keeps bib 1 and writes nothing.
    expect(claimBib(book, 'pat')).toMatchObject({ ok: true, bib: 1, created: false, condition: null });
    expect(claimBib(book, 'pat', 7)).toEqual({ ok: false, code: 'PERSON_HAS_BIB', bib: 1 });
    expect(claimBib(book, 'quinn', 1)).toEqual({ ok: false, code: 'BIB_TAKEN', holder: 'pat', nextFree: 2 });
    const quinn = must(claimBib(book, 'quinn'));
    expect(bibConditionHolds(quinn.book, quinn.condition!)).toBe(false);
    // Another desk gave quinn bib 5 meanwhile: bib 2 is still free, but quinn already holds one.
    expect(bibConditionHolds(must(claimBib(book, 'quinn', 5)).book, quinn.condition!)).toBe(false);
    expect(bibConditionHolds(book, quinn.condition!)).toBe(true);
  });

  it('starts the next free bib at a desk range when asked', () => {
    let book = { byNumber: {} as Record<number, string>, byPerson: {} as Record<string, number> };
    book = must(claimBib(book, 'pat', undefined, 100)).book;
    expect(book.byPerson.pat).toBe(100);
    expect(must(claimBib(book, 'quinn', undefined, 100)).bib).toBe(101);
    expect(must(claimBib(book, 'quinn')).bib).toBe(1);
  });
});

describe('result revisions and the results-used rule', () => {
  const games = [{ a: 21, b: 15 }, { a: 21, b: 18 }];
  it('finalises once, corrects with a reason against the current revision, and voids', () => {
    const r1 = must(appendRevision('SF1', [], { kind: 'official', winner: 'A', games, expectedCurrent: null }));
    expect(r1.revision).toMatchObject({ number: 1, replaces: null });
    expect(appendRevision('SF1', r1.revisions, { kind: 'official', winner: 'A', games, expectedCurrent: null })).toEqual({ ok: false, code: 'ALREADY_FINAL', current: 1 });
    expect(appendRevision('SF1', r1.revisions, { kind: 'official', winner: 'B', games, expectedCurrent: 1 })).toEqual({ ok: false, code: 'REASON_REQUIRED' });
    const r2 = must(appendRevision('SF1', r1.revisions, { kind: 'official', winner: 'B', games, expectedCurrent: 1, reason: 'scoresheet' }));
    expect(appendRevision('SF1', r2.revisions, { kind: 'official', winner: 'A', games, expectedCurrent: 1, reason: 'x' })).toEqual({ ok: false, code: 'STALE_REVISION', current: 2 });
    const v = must(appendRevision('SF1', r2.revisions, { kind: 'void', expectedCurrent: 2, reason: 'reset' }));
    expect(currentOfficial(v.revisions)).toBeUndefined();
  });

  it('asks a reason to replace an official result or to void, not to replay after a void (decision 8)', () => {
    const r1 = must(appendRevision('M', [], { kind: 'official', winner: 'A', games, expectedCurrent: null }));
    expect(appendRevision('M', r1.revisions, { kind: 'void', expectedCurrent: 1 })).toEqual({ ok: false, code: 'REASON_REQUIRED' });
    expect(appendRevision('M', r1.revisions, { kind: 'void', expectedCurrent: 1, reason: '  ' })).toEqual({ ok: false, code: 'REASON_REQUIRED' });
    const v = must(appendRevision('M', r1.revisions, { kind: 'void', expectedCurrent: 1, reason: 'reset' }));
    const replay = must(appendRevision('M', v.revisions, { kind: 'official', winner: 'B', games, expectedCurrent: 2 }));
    expect(replay.revision).toMatchObject({ number: 3, replaces: 2, kind: 'official', winner: 'B' });
    expect(replay.revision.reason).toBeUndefined();
  });

  it('refuses an official result without a winner and reports a missing chain as current null', () => {
    expect(appendRevision('X', [], { kind: 'official', games, expectedCurrent: null })).toEqual({ ok: false, code: 'WINNER_REQUIRED' });
    expect(appendRevision('X', [], { kind: 'official', winner: 'A', expectedCurrent: 1, reason: 'x' })).toEqual({ ok: false, code: 'STALE_REVISION', current: null });
    // A walkover is a winner with no games.
    expect(must(appendRevision('X', [], { kind: 'official', winner: 'B', expectedCurrent: null })).revision).toEqual({ contestId: 'X', number: 1, kind: 'official', winner: 'B', replaces: null });
  });

  it('finds downstream contests transitively and draws by source', () => {
    const contests = [
      { id: 'SF1', status: 'completed' as const },
      { id: 'F', status: 'pending' as const, feederIds: ['SF1', 'SF2'] },
      { id: 'P', status: 'pending' as const, feederIds: ['F'] },
    ];
    expect(resultsUsedBy('SF1', contests, [{ id: 'ko', sourceIds: ['SF1'], matchIds: [] }])).toEqual({ contestId: 'SF1', contests: [contests[1], contests[2]], draws: [{ id: 'ko', sourceIds: ['SF1'], matchIds: [] }] });
  });

  const allowed = (extra: Partial<{ resetContestIds: string[]; voidContestIds: string[]; activateContestIds: string[]; redrawIds: string[] }> = {}) => ({
    decision: 'allowed',
    resetContestIds: [],
    voidContestIds: [],
    activateContestIds: [],
    redrawIds: [],
    ...extra,
  });

  it('feeder rule: a winner change resets what holds the old winner; started contests need the exact list confirmed', () => {
    const contests = [
      { id: 'F', status: 'in_progress' as const, feederIds: ['SF1'] },
      { id: 'K1', status: 'ready' as const },
      { id: 'K2', status: 'called' as const },
    ];
    const used = resultsUsedBy('SF1', contests, []);
    expect(correctionDecision({ used, winnerChanges: false, contests })).toEqual({
      ...allowed(),
      conditions: [{ item: 'contest', contestId: 'F', status: 'in_progress' }, { item: 'draws', sourceId: 'SF1', drawIds: [] }],
    });
    expect(correctionDecision({ used, winnerChanges: true, contests })).toEqual({ decision: 'needs_organizer_choice', code: 'DOWNSTREAM_STARTED', choices: ['confirm_reset'], affected: ['F'] });
    expect(correctionDecision({ used, winnerChanges: true, contests, confirmedAffected: [] }).decision).toBe('needs_organizer_choice');
    expect(correctionDecision({ used, winnerChanges: true, contests, confirmedAffected: ['F'] })).toMatchObject(allowed({ resetContestIds: ['F'] }));
  });

  it('a completed or on-court downstream match counts as started, and a ready one that holds the winner is cleared', () => {
    const chain = [
      { id: 'SF', status: 'completed' as const, feederIds: ['QF'] },
      { id: 'F', status: 'ready' as const, feederIds: ['SF', 'SF2'] },
    ];
    const used = resultsUsedBy('QF', chain, []);
    expect(correctionDecision({ used, winnerChanges: true, contests: chain })).toMatchObject({ code: 'DOWNSTREAM_STARTED', affected: ['SF'] });
    expect(correctionDecision({ used, winnerChanges: true, contests: chain, confirmedAffected: ['SF'] })).toMatchObject(allowed({ resetContestIds: ['SF', 'F'] }));
    const onCourt = [{ id: 'SF', status: 'on_court' as const, feederIds: ['QF'] }, { id: 'F', status: 'pending' as const, feederIds: ['SF'] }];
    expect(correctionDecision({ used: resultsUsedBy('QF', onCourt, []), winnerChanges: true, contests: onCourt })).toMatchObject({ code: 'DOWNSTREAM_STARTED', affected: ['SF'] });
    // F holds nothing from QF while SF is unplayed.
    expect(correctionDecision({ used: resultsUsedBy('QF', onCourt, []), winnerChanges: true, contests: onCourt, confirmedAffected: ['SF'] })).toMatchObject(allowed({ resetContestIds: ['SF'] }));
  });

  it('draw rule: refused until the organizer chooses; reopen needs every drawn match unstarted, unknown counting as started', () => {
    const contests = [{ id: 'K1', status: 'ready' as const }, { id: 'K2', status: 'called' as const }];
    const used = resultsUsedBy('P1', contests, [{ id: 'ko', sourceIds: ['P1'], matchIds: ['K1', 'K2'] }]);
    expect(correctionDecision({ used, winnerChanges: false, contests })).toEqual({ decision: 'needs_organizer_choice', code: 'RESULTS_USED', choices: ['reopen_and_redraw', 'record_and_keep_draw'], affected: ['ko'] });
    expect(correctionDecision({ used, winnerChanges: false, contests, choice: 'reopen_and_redraw' })).toEqual({ decision: 'refused', code: 'LATER_STAGE_STARTED', affected: ['K2'] });
    expect(correctionDecision({ used, winnerChanges: false, contests, choice: 'record_and_keep_draw' })).toEqual({
      ...allowed(),
      conditions: [
        { item: 'contest', contestId: 'K1', status: 'ready' },
        { item: 'contest', contestId: 'K2', status: 'called' },
        { item: 'draws', sourceId: 'P1', drawIds: ['ko'] },
      ],
    });
    const notStarted = [{ id: 'K1', status: 'ready' as const }, { id: 'K2', status: 'not_needed' as const }];
    expect(correctionDecision({ used, winnerChanges: false, contests: notStarted, choice: 'reopen_and_redraw' })).toMatchObject(allowed({ redrawIds: ['ko'] }));
    expect(correctionDecision({ used, winnerChanges: false, contests: [contests[0]], choice: 'reopen_and_redraw' })).toEqual({ decision: 'refused', code: 'LATER_STAGE_STARTED', affected: ['K2'] });
  });

  it('record and let the draw stand still applies the feeder rule', () => {
    const contests = [{ id: 'K1', status: 'ready' as const }, { id: 'X', status: 'in_progress' as const, feederIds: ['P1'] }];
    const used = resultsUsedBy('P1', contests, [{ id: 'ko', sourceIds: ['P1'], matchIds: ['K1'] }]);
    expect(correctionDecision({ used, winnerChanges: true, contests, choice: 'record_and_keep_draw' })).toMatchObject({ code: 'DOWNSTREAM_STARTED', affected: ['X'] });
    expect(correctionDecision({ used, winnerChanges: true, contests, choice: 'record_and_keep_draw', confirmedAffected: ['X'] })).toMatchObject(allowed({ resetContestIds: ['X'] }));
  });

  it('grand-final reset: voided when the winners-bracket side now wins GF1, activated when the losers-bracket side now wins', () => {
    const played = [{ id: 'GF2', status: 'completed' as const, feederIds: ['GF1'], neededWhen: 'B' as const }];
    const used = resultsUsedBy('GF1', played, []);
    expect(correctionDecision({ used, winnerChanges: true, newWinner: 'A', contests: played })).toMatchObject({ code: 'DOWNSTREAM_STARTED', affected: ['GF2'] });
    expect(correctionDecision({ used, winnerChanges: true, newWinner: 'A', contests: played, confirmedAffected: ['GF2'] })).toMatchObject(allowed({ voidContestIds: ['GF2'] }));
    const unneeded = [{ id: 'GF2', status: 'not_needed' as const, feederIds: ['GF1'], neededWhen: 'B' as const }];
    expect(correctionDecision({ used: resultsUsedBy('GF1', unneeded, []), winnerChanges: true, newWinner: 'B', contests: unneeded })).toMatchObject(allowed({ activateContestIds: ['GF2'] }));
    expect(correctionDecision({ used: resultsUsedBy('GF1', unneeded, []), winnerChanges: true, newWinner: 'A', contests: unneeded })).toMatchObject(allowed());
    // The decision needs the corrected winner: without it the answer is a typed refusal, not a silent no-op.
    expect(correctionDecision({ used: resultsUsedBy('GF1', unneeded, []), winnerChanges: true, contests: unneeded })).toEqual({ decision: 'refused', code: 'WINNER_REQUIRED', affected: ['GF2'] });
    expect(correctionDecision({ used: resultsUsedBy('GF1', unneeded, []), winnerChanges: false, contests: unneeded })).toMatchObject(allowed());
  });

  it('the grand-final rule applies only to a reset fed directly; deeper, a reset is cleared through a completed feeder like any match', () => {
    const deep = [
      { id: 'GF1', status: 'completed' as const, feederIds: ['LF'] },
      { id: 'GF2', status: 'ready' as const, feederIds: ['GF1'], neededWhen: 'B' as const },
    ];
    expect(correctionDecision({ used: resultsUsedBy('LF', deep, []), winnerChanges: true, newWinner: 'A', contests: deep, confirmedAffected: ['GF1'] })).toMatchObject(
      allowed({ resetContestIds: ['GF1', 'GF2'] }),
    );
  });

  it('an ordinary contest that is not needed is never cleared', () => {
    const contests = [{ id: 'X', status: 'not_needed' as const, feederIds: ['A'] }, { id: 'Y', status: 'ready' as const, feederIds: ['A'] }];
    expect(correctionDecision({ used: resultsUsedBy('A', contests, []), winnerChanges: true, contests })).toMatchObject(allowed({ resetContestIds: ['Y'] }));
  });

  it('the answer does not depend on the order of the contests', () => {
    // X holds a winner through B, which completed downstream of the corrected match A0.
    const contests = [
      { id: 'A', status: 'in_progress' as const, feederIds: ['A0'] },
      { id: 'C', status: 'ready' as const, feederIds: ['A0'] },
      { id: 'B', status: 'completed' as const, feederIds: ['C0', 'A0'] },
      { id: 'X', status: 'pending' as const, feederIds: ['A', 'B'] },
    ];
    const ask = (list: typeof contests) =>
      correctionDecision({ used: resultsUsedBy('A0', list, []), winnerChanges: true, contests: list, confirmedAffected: ['A', 'B'] });
    const forward = ask(contests);
    const reversed = ask([...contests].reverse());
    expect(forward).toMatchObject({ decision: 'allowed' });
    if (forward.decision !== 'allowed' || reversed.decision !== 'allowed') throw new Error('expected allowed');
    expect([...forward.resetContestIds].sort()).toEqual(['A', 'B', 'C', 'X']);
    expect([...reversed.resetContestIds].sort()).toEqual(['A', 'B', 'C', 'X']);
    // used.contests itself listed X before B: the case the single pass missed.
    const used = resultsUsedBy('A0', contests, []);
    const xFirst = { ...used, contests: [used.contests.find((c) => c.id === 'X'), ...used.contests.filter((c) => c.id !== 'X')].filter((c): c is (typeof used.contests)[number] => c !== undefined) };
    const answer = correctionDecision({ used: xFirst, winnerChanges: true, contests, confirmedAffected: ['A', 'B'] });
    expect(answer.decision === 'allowed' ? [...answer.resetContestIds].sort() : answer).toEqual(['A', 'B', 'C', 'X']);
  });
});

describe('league rules', () => {
  it('cuts the lineup into groups of four with three fixtures each and reports the rest', () => {
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);
    const four = rotatingDoublesFixtures('S1', ids(4));
    expect(four.fixtures.map((f) => [f.id, f.sideA.join('+'), f.sideB.join('+')])).toEqual([
      ['S1#G1#R1', 'p1+p2', 'p3+p4'],
      ['S1#G1#R2', 'p1+p3', 'p2+p4'],
      ['S1#G1#R3', 'p1+p4', 'p2+p3'],
    ]);
    expect([5, 8, 13].map((n) => { const r = rotatingDoublesFixtures('S1', ids(n)); return [r.fixtures.length, r.incomplete.length]; })).toEqual([[3, 1], [6, 0], [9, 1]]);
  });

  it('ranks by fixtures won, then points difference, with shared ranks; an unplayed fixture counts for nobody', () => {
    const { fixtures } = rotatingDoublesFixtures('S1', ['ana', 'ben', 'cal', 'dee']);
    const rev = (id: string, winner: 'A' | 'B', a: number, b: number): ResultRevision[] => [{ contestId: id, number: 1, kind: 'official', winner, games: [{ a, b }], replaces: null }];
    const table = leagueStandings(['ana', 'ben', 'cal', 'dee'], fixtures, { 'S1#G1#R1': rev('S1#G1#R1', 'A', 21, 15), 'S1#G1#R2': rev('S1#G1#R2', 'B', 15, 21) });
    expect(table.map((r) => [r.personId, r.played, r.won, r.pointsDifference, r.rank])).toEqual([
      ['ben', 2, 2, 12, 1],
      ['ana', 2, 1, 0, 2],
      ['dee', 2, 1, 0, 2],
      ['cal', 2, 0, -12, 4],
    ]);
  });

  it('locks a lineup from attendance, refuses results after close, and keeps the latest snapshot for the season', () => {
    const session = openSession('S1');
    expect(lockLineup(session, present('ana', 'ben'), ['ana', 'ben', 'eli'])).toEqual({ ok: false, code: 'NOT_PRESENT', personIds: ['eli'] });
    let s = must(lockLineup(session, present('ana', 'ben', 'cal', 'dee'), ['ana', 'ben', 'cal', 'dee'])).session;
    expect(checkFixturesAgainstLineup(session, [])).toEqual({ ok: false, code: 'LINEUP_NOT_LOCKED' });
    expect(checkFixturesAgainstLineup(s, rotatingDoublesFixtures('S1', ['ana', 'ben', 'cal', 'eli']).fixtures)).toEqual({ ok: false, code: 'NOT_IN_LINEUP', personIds: ['eli'] });
    s = must(noteOfficialResult(s)).session;
    expect(closeSession(s, 0, [])).toEqual({ ok: false, code: 'STALE_COUNTER', counter: 1 });
    const row = { personId: 'ana', played: 1, won: 1, pointsFor: 21, pointsAgainst: 15, pointsDifference: 6, rank: 1 };
    s = must(closeSession(s, 1, [row])).session;
    expect(noteOfficialResult(s)).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    expect(reopenSession(s, ' ')).toEqual({ ok: false, code: 'REASON_REQUIRED' });
    s = must(reopenSession(s, 'scoresheet')).session;
    s = must(closeSession(must(noteOfficialResult(s)).session, 2, [{ ...row, won: 0, pointsDifference: -6 }])).session;
    expect(s.snapshots).toHaveLength(2);
    expect(seasonStandings([s]).map((r) => [r.personId, r.won, r.pointsDifference])).toEqual([['ana', 0, -6]]);
  });
});

describe('review fixes: floor', () => {
  const rules = { restMinutes: 15 };
  const att = (d: Record<string, 'present' | 'late' | 'standby' | 'absent'>): AttendanceBook => Object.fromEntries(Object.entries(d).map(([p, disposition]) => [p, { disposition, version: 1 }]));
  const playing = (): FloorState => ({
    courts: { C1: { id: 'C1', current: 'm1' }, C2: { id: 'C2' } },
    matches: {
      m1: { id: 'm1', personIds: ['c', 'd'], status: 'in_progress', courtId: 'C1' },
      m3: { id: 'm3', personIds: ['a', 'e'], status: 'ready' },
    },
    persons: { a: { lastFinishedAt: 629, lastMatchId: 'm0' }, c: { matchId: 'm1' }, d: { matchId: 'm1' } },
    attendance: att({ a: 'present', c: 'present', d: 'present' }),
  });

  it('a call applies the assign blockers; an override needs a reason, is recorded, and the promotion carries it with no new check', () => {
    const s = playing();
    expect(callToCourt(s, { matchId: 'm3', courtId: 'C1', now: 630 }, rules)).toEqual({
      ok: false,
      conflicts: [
        { code: 'PLAYER_REST', conflictingMatchId: 'm0', courtId: null, personId: 'a', nextFreeAt: 644, overridable: true },
        { code: 'NOT_PRESENT', conflictingMatchId: null, courtId: null, personId: 'e', nextFreeAt: null, overridable: true },
      ],
    });
    expect(callToCourt(s, { matchId: 'm3', courtId: 'C1', now: 630 }, rules, { reason: ' ' }).ok).toBe(false);
    const called = must(callToCourt(s, { matchId: 'm3', courtId: 'C1', now: 630 }, rules, { reason: 'e is warming up outside' }));
    expect(called.state.matches.m3.override).toEqual({ reason: 'e is warming up outside', lifted: called.overridden });
    expect(called.conditions).toEqual([
      { item: 'court', courtId: 'C1', onDeck: null },
      { item: 'match', matchId: 'm3', status: 'ready', courtId: null, personIds: ['a', 'e'] },
      { item: 'person', personId: 'a', matchId: null },
      { item: 'person', personId: 'e', matchId: null, finishedBy: 615 },
      { item: 'attendance', personId: 'a', present: true },
      // e's lifted attendance rests on the record read (none), so the recorded override stays true.
      { item: 'attendance', personId: 'e', version: null },
    ]);
    const done = must(completeMatch(called.state, { matchId: 'm1', now: 631 }));
    expect(done.state.matches.m3).toMatchObject({ status: 'on_court', courtId: 'C1', override: { reason: 'e is warming up outside' } });
    expect(done.conditions).toContainEqual({ item: 'match', matchId: 'm3', status: 'called', courtId: 'C1', personIds: ['a', 'e'] });
  });

  it('a person who is called or on court cannot be checked out ("undo the call first"); a free one can, with conditions', () => {
    const s = must(callToCourt({ ...playing(), attendance: att({ a: 'present', e: 'present', c: 'present', d: 'present' }) }, { matchId: 'm3', courtId: 'C1', now: 700 }, rules)).state;
    expect(setAttendance(s, { personId: 'e', disposition: 'late' })).toEqual({ ok: false, conflicts: [{ code: 'PERSON_ON_COURT', conflictingMatchId: 'm3', courtId: null, personId: 'e', nextFreeAt: null, overridable: false }] });
    expect(setAttendance(s, { personId: 'c', disposition: 'absent' }).ok).toBe(false);
    expect(setAttendance(s, { personId: 'e', disposition: 'present' })).toMatchObject({ ok: true, state: s, conditions: [{ item: 'attendance', personId: 'e', version: 1 }] });
    const undone = must(undoCall(s, { matchId: 'm3', courtId: 'C1' })).state;
    const out = must(setAttendance(undone, { personId: 'e', disposition: 'late' }));
    expect(out.conditions).toEqual([{ item: 'attendance', personId: 'e', version: 1 }, { item: 'person', personId: 'e', matchId: null }]);
    // The desk's write fails if the person was called meanwhile, and the call fails if the person was checked out.
    expect(failedConditions(s, out.conditions)).toEqual([{ item: 'person', personId: 'e', matchId: null }]);
    const recall = must(callToCourt(undone, { matchId: 'm3', courtId: 'C1', now: 701 }, rules));
    expect(failedConditions(out.state, recall.conditions)).toEqual([{ item: 'attendance', personId: 'e', present: true }]);
  });

  it('late and standby are not present on the floor', () => {
    const s: FloorState = { courts: { C2: { id: 'C2' } }, matches: { m: { id: 'm', personIds: ['a', 'b'], status: 'ready' } }, persons: {}, attendance: att({ a: 'late', b: 'standby' }) };
    expect(assignToCourt(s, { matchId: 'm', courtId: 'C2', now: 0 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'NOT_PRESENT', personId: 'a' }, { code: 'NOT_PRESENT', personId: 'b' }] });
    expect(must(assignToCourt(s, { matchId: 'm', courtId: 'C2', now: 0 }, rules, { reason: 'organizer' })).overridden).toHaveLength(2);
  });

  it('assign writes the rest and attendance conditions, and they fail when the person finished later or left', () => {
    const s: FloorState = { courts: { C2: { id: 'C2' } }, matches: { m: { id: 'm', personIds: ['a', 'b'], status: 'ready' } }, persons: { a: { lastFinishedAt: 500 } }, attendance: att({ a: 'present', b: 'present' }) };
    const r = must(assignToCourt(s, { matchId: 'm', courtId: 'C2', now: 600 }, rules));
    expect(r.conditions).toEqual([
      { item: 'court', courtId: 'C2', current: null, onDeck: null },
      { item: 'match', matchId: 'm', status: 'ready', courtId: null, personIds: ['a', 'b'] },
      { item: 'person', personId: 'a', matchId: null, finishedBy: 585 },
      { item: 'person', personId: 'b', matchId: null, finishedBy: 585 },
      { item: 'attendance', personId: 'a', present: true },
      { item: 'attendance', personId: 'b', present: true },
    ]);
    const finishedLater = { ...s, persons: { a: { lastFinishedAt: 590 } } };
    expect(failedConditions(finishedLater, r.conditions)).toEqual([{ item: 'person', personId: 'a', matchId: null, finishedBy: 585 }]);
    const left = { ...s, attendance: att({ a: 'present', b: 'late' }) };
    expect(failedConditions(left, r.conditions)).toEqual([{ item: 'attendance', personId: 'b', present: true }]);
    const swapped = { ...s, matches: { m: { ...s.matches.m, personIds: ['a', 'z'] } } };
    expect(failedConditions(swapped, r.conditions)).toEqual([r.conditions[1]]);
  });

  it('checks the court window on the floor and makes it a write condition', () => {
    const s: FloorState = {
      courts: { C1: { id: 'C1' }, C2: { id: 'C2' } },
      matches: { m: { id: 'm', personIds: ['a'], status: 'ready' } },
      persons: {},
      attendance: att({ a: 'present' }),
      windows: [{ courtId: 'C1', holder: 'tour', start: 540, end: 720 }, { courtId: 'C1', holder: 'league', start: 720, end: 780 }],
      windowsVersion: 2,
    };
    const tour = { restMinutes: 0, competitionId: 'tour' };
    const outside = { ok: false, conflicts: [{ code: 'OUTSIDE_WINDOW', holder: 'league', nextFreeAt: 780 }] };
    expect(assignToCourt(s, { matchId: 'm', courtId: 'C1', now: 730 }, tour)).toMatchObject(outside);
    // A call applies the same window blocker, and an override does not lift it.
    expect(callToCourt(s, { matchId: 'm', courtId: 'C1', now: 730 }, tour, { reason: 'please' })).toMatchObject(outside);
    const r = must(assignToCourt(s, { matchId: 'm', courtId: 'C1', now: 600 }, tour));
    expect(r.conditions).toContainEqual({ item: 'window', version: 2 });
    // A window booked or changed after the read fails the write (the ledger's windowsVer).
    expect(failedConditions({ ...s, windows: [], windowsVersion: 3 }, r.conditions)).toEqual([{ item: 'window', version: 2 }]);
    // C2 has no window, so it is not managed: allowed, and the decision's conditions hold on the state it read.
    const free = must(callToCourt(s, { matchId: 'm', courtId: 'C2', now: 730 }, tour));
    expect(failedConditions(s, free.conditions)).toEqual([]);
  });

  it('reset and undo never promote the on-deck match; a match completes once', () => {
    const s: FloorState = {
      courts: { C1: { id: 'C1', current: 'm1', onDeck: 'm2' } },
      matches: { m1: { id: 'm1', personIds: ['a'], status: 'in_progress', courtId: 'C1' }, m2: { id: 'm2', personIds: ['b'], status: 'called', courtId: 'C1' } },
      persons: { a: { matchId: 'm1' }, b: { matchId: 'm2' } },
      attendance: att({ a: 'present', b: 'present' }),
    };
    const reset = must(resetMatch(s, { matchId: 'm1' })).state;
    expect([reset.courts.C1, reset.matches.m2.status]).toEqual([{ id: 'C1', onDeck: 'm2' }, 'called']);
    const done = must(completeMatch(s, { matchId: 'm1', now: 10 })).state;
    expect(completeMatch(done, { matchId: 'm1', now: 11 })).toMatchObject({ ok: false, conflicts: [{ code: 'WRONG_STATE' }] });
    expect(completeMatch(s, { matchId: 'm2', now: 11 })).toMatchObject({ ok: false, conflicts: [{ code: 'WRONG_STATE' }] });
    // Put back to ready after completing: placing it again still owes a its rest after that finish.
    const again = must(resetMatch(done, { matchId: 'm1' })).state;
    expect(assignToCourt({ ...again, courts: { ...again.courts, C2: { id: 'C2' } } }, { matchId: 'm1', courtId: 'C2', now: 12 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_REST', personId: 'a', conflictingMatchId: 'm1', nextFreeAt: 25 }] });
  });

  it('an assign override is recorded on the match; every release condition names the people', () => {
    const assigned = must(assignToCourt(playing(), { matchId: 'm3', courtId: 'C2', now: 630 }, rules, { reason: 'organizer' }));
    expect(assigned.state.matches.m3.override).toEqual({ reason: 'organizer', lifted: assigned.overridden });
    expect(assigned.overridden.map((c) => c.code)).toEqual(['PLAYER_REST', 'NOT_PRESENT']);
    const people = { item: 'match', matchId: 'm3', personIds: ['a', 'e'] };
    expect(must(completeMatch(assigned.state, { matchId: 'm3', now: 660 })).conditions).toContainEqual(expect.objectContaining(people));
    expect(must(resetMatch(assigned.state, { matchId: 'm3' })).conditions).toContainEqual(expect.objectContaining(people));
    const called = must(callToCourt(playing(), { matchId: 'm3', courtId: 'C1', now: 630 }, rules, { reason: 'organizer' })).state;
    expect(must(undoCall(called, { matchId: 'm3', courtId: 'C1' })).conditions).toContainEqual(expect.objectContaining(people));
  });
});

describe('slice 2a review fixes: play without a court, vacating a court, walking on after an override', () => {
  const rules = { restMinutes: 15 };
  const floor = (): FloorState => ({
    courts: { C1: { id: 'C1' } },
    matches: {
      m1: { id: 'm1', personIds: ['a', 'b'], status: 'ready' },
      m2: { id: 'm2', personIds: ['a', 'c'], status: 'ready' },
      m3: { id: 'm3', personIds: ['d', 'e'], status: 'ready' },
    },
    persons: {},
    attendance: present('a', 'b', 'c', 'd'),
  });

  it('starting with no court claims the people and runs the person blockers; the claim has no court', () => {
    const started = must(startWithoutCourt(floor(), { matchId: 'm1', now: 600 }, rules));
    expect(started.state.matches.m1).toEqual({ id: 'm1', personIds: ['a', 'b'], status: 'in_progress' });
    expect([started.state.persons.a, started.state.persons.b]).toEqual([{ matchId: 'm1' }, { matchId: 'm1' }]);
    expect(started.conditions).toContainEqual({ item: 'person', personId: 'a', matchId: null, finishedBy: 600 - 15 });
    expect(started.conditions.some((c) => c.item === 'court')).toBe(false);
    expect(floorInvariantViolations(started.state)).toEqual([]);
    // A person playing without a court is busy for every other placement, and never overridable.
    expect(assignToCourt(started.state, { matchId: 'm2', courtId: 'C1', now: 601 }, rules, { reason: 'go' })).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_OVERLAP', personId: 'a', conflictingMatchId: 'm1', overridable: false }] });
    expect(startWithoutCourt(started.state, { matchId: 'm2', now: 601 }, rules, { reason: 'go' })).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_OVERLAP' }] });
    // Attendance and rest are soft: lifted only with a reason.
    expect(startWithoutCourt(floor(), { matchId: 'm3', now: 600 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'NOT_PRESENT', personId: 'e', overridable: true }] });
    expect(must(startWithoutCourt(floor(), { matchId: 'm3', now: 600 }, rules, { reason: 'on the way' })).overridden.map((c) => c.code)).toEqual(['NOT_PRESENT']);
    // Completion releases the people and starts their rest.
    const done = must(completeMatch(started.state, { matchId: 'm1', now: 640 }));
    expect([done.state.persons.a, done.state.matches.m1.status]).toEqual([{ lastFinishedAt: 640, lastMatchId: 'm1' }, 'done']);
    expect(floorInvariantViolations(done.state)).toEqual([]);
  });

  it('vacating the court of a match in play frees the court and keeps its people claimed until it completes', () => {
    let s = must(assignToCourt(floor(), { matchId: 'm1', courtId: 'C1', now: 600 }, rules)).state;
    s = must(startMatch(s, { matchId: 'm1', courtId: 'C1' })).state;
    const vacated = must(vacateCourt(s, { matchId: 'm1' }));
    expect(vacated.state.courts.C1).toEqual({ id: 'C1' });
    expect(vacated.state.matches.m1).toEqual({ id: 'm1', personIds: ['a', 'b'], status: 'in_progress' });
    expect(vacated.state.persons.a).toEqual({ matchId: 'm1' });
    expect(vacated.conditions).toContainEqual({ item: 'court', courtId: 'C1', current: 'm1' });
    expect(floorInvariantViolations(vacated.state)).toEqual([]);
    expect(vacateCourt(floor(), { matchId: 'm1' }).ok).toBe(false);
    expect(must(assignToCourt(vacated.state, { matchId: 'm3', courtId: 'C1', now: 601 }, rules, { reason: 'e on the way' })).state.courts.C1.current).toBe('m3');
    expect(assignToCourt(vacated.state, { matchId: 'm2', courtId: 'C1', now: 601 }, rules).ok).toBe(false);
  });

  it('a call made with an override walks onto its empty court without the lifted blocker being checked again', () => {
    const called = must(callToCourt(floor(), { matchId: 'm3', courtId: 'C1', now: 600 }, rules, { reason: 'e on the way' })).state;
    const walked = must(assignToCourt(called, { matchId: 'm3', courtId: 'C1', now: 601 }, rules));
    expect(walked.state.courts.C1).toEqual({ id: 'C1', current: 'm3' });
    expect(walked.overridden.map((c) => c.code)).toEqual(['NOT_PRESENT']);
    // Without a recorded override the walk-on checks attendance as usual.
    const plain = { ...called, matches: { ...called.matches, m3: { id: 'm3', personIds: ['d', 'e'], status: 'called' as const, courtId: 'C1' } } };
    expect(assignToCourt(plain, { matchId: 'm3', courtId: 'C1', now: 601 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'NOT_PRESENT' }] });
  });
});

describe('review fixes: ledger and placement', () => {
  const ctx = { restMinutes: 15 };
  const slot = (courtId: string, start: number, personIds: string[], flags = '', categoryId = 'ko'): LedgerSlot => ({ courtId, start, end: start + 30, flags, categoryId, personIds });

  it('validates a slot whose people change at the same place, and a locked slot may still receive its players', () => {
    const l = must(applyLedgerChanges(createLedger('v', 'd'), { SF: slot('C1', 600, ['a', 'b']), F: slot('C2', 600, [], 'L') }, ctx)).ledger;
    expect(applyLedgerChanges(l, { F: slot('C2', 600, ['a', 'z'], 'L') }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_OVERLAP', matchId: 'F', personId: 'a', conflictingMatchId: 'SF' }] });
    expect(must(applyLedgerChanges(l, { F: slot('C2', 600, ['y', 'z'], 'L') }, ctx)).ledger.slots.F.personIds).toEqual(['y', 'z']);
  });

  it('regenerating a category keeps its locked and live slots even when the plan includes them, and re-plans the rest', () => {
    const l = must(applyLedgerChanges(createLedger('v', 'd'), { d1: slot('C1', 540, ['a'], 'L'), d2: slot('C2', 540, ['b']), d3: slot('C2', 600, ['c']) }, ctx)).ledger;
    const r = must(replanCategories(l, ['ko'], { d1: slot('C2', 700, ['a']), d2: slot('C1', 600, ['b']), d3: slot('C1', 700, ['c']) }, { ...ctx, liveMatchIds: ['d3'] }));
    expect(r.ledger.slots).toEqual({ d1: l.slots.d1, d2: slot('C1', 600, ['b']), d3: l.slots.d3 });
    // A live slot the plan leaves out is not removed either.
    expect(must(replanCategories(l, ['ko'], { d2: slot('C1', 600, ['b']) }, { ...ctx, liveMatchIds: ['d3'] })).ledger.slots).toEqual({ d1: l.slots.d1, d2: slot('C1', 600, ['b']), d3: l.slots.d3 });
    expect(plannerObstacles(l, ['ko'], new Date(0), ['d3']).map((o) => o.matchId)).toEqual(['d1', 'd3']);
  });

  it('reports every conflict of a move, one per person', () => {
    const l = must(applyLedgerChanges(createLedger('v', 'd'), { x: slot('C1', 600, ['a', 'b']), y: slot('C2', 700, ['a', 'b']) }, ctx)).ledger;
    expect(moveSlot(l, 'y', { courtId: 'C2', start: 600, end: 630 }, ctx)).toMatchObject({ ok: false, conflicts: [{ personId: 'a' }, { personId: 'b' }] });
  });

  it('keeps the whole slot inside a window, and holds the court buffer', () => {
    const windows = [{ courtId: 'C1', holder: 'tour', start: 540, end: 720 }];
    expect(validatePlacement({ matchId: 'm', courtId: 'C1', personIds: [], start: 700, end: 730 }, [], { restMinutes: 0, windows, competitionId: 'tour' })).toMatchObject({ ok: false, conflicts: [{ code: 'OUTSIDE_WINDOW' }] });
    const other = { matchId: 'o', courtId: 'C1', personIds: [], start: 600, end: 630 };
    expect(validatePlacement({ matchId: 'm', courtId: 'C1', personIds: [], start: 635, end: 665 }, [other], { restMinutes: 0, courtBufferMinutes: 10 })).toMatchObject({ ok: false, conflicts: [{ code: 'COURT_OVERLAP', nextFreeAt: 640 }] });
    expect(validatePlacement({ matchId: 'm', courtId: 'C1', personIds: [], start: 640, end: 670 }, [other], { restMinutes: 0, courtBufferMinutes: 10 }).ok).toBe(true);
    expect(validatePlacement({ matchId: 'm', courtId: 'C1', personIds: [], start: 565, end: 595 }, [other], { restMinutes: 0, courtBufferMinutes: 10 }).ok).toBe(false);
  });
});

describe('review fixes: league', () => {
  const rev = (id: string, winner: 'A' | 'B', a?: number, b?: number): ResultRevision[] => [{ contestId: id, number: 1, kind: 'official', winner, ...(a === undefined ? {} : { games: [{ a, b: b as number }] }), replaces: null }];
  const ids = Array.from({ length: 8 }, (_, i) => `p${i + 1}`);
  const { fixtures } = rotatingDoublesFixtures('S', ids);

  it('cuts eight players into two separate groups', () => {
    expect(fixtures.map((f) => `${f.group} ${f.sideA.join('+')} v ${f.sideB.join('+')}`)).toEqual([
      '1 p1+p2 v p3+p4', '1 p1+p3 v p2+p4', '1 p1+p4 v p2+p3',
      '2 p5+p6 v p7+p8', '2 p5+p7 v p6+p8', '2 p5+p8 v p6+p7',
    ]);
  });

  it('fixtures won come before points difference', () => {
    const table = leagueStandings(['p1', 'p5'], fixtures, { 'S#G1#R1': rev('S#G1#R1', 'A', 21, 20), 'S#G1#R2': rev('S#G1#R2', 'A', 21, 20), 'S#G2#R1': rev('S#G2#R1', 'A', 30, 0) });
    expect(table.map((r) => [r.personId, r.won, r.pointsDifference, r.rank])).toEqual([['p1', 2, 2, 1], ['p5', 1, 30, 2]]);
  });

  it('a walkover counts as played and won for the side that was present, and for nobody on the absent side', () => {
    const table = leagueStandings(['p1', 'p2', 'p3', 'p4'], fixtures, { 'S#G1#R1': rev('S#G1#R1', 'B') });
    expect(table.map((r) => [r.personId, r.played, r.won, r.pointsDifference])).toEqual([['p3', 1, 1, 0], ['p4', 1, 1, 0], ['p1', 0, 0, 0], ['p2', 0, 0, 0]]);
    // An empty games list is a walkover too.
    const empty = [{ ...rev('S#G1#R1', 'B')[0], games: [] }];
    expect(leagueStandings(['p1', 'p2', 'p3', 'p4'], fixtures, { 'S#G1#R1': empty })).toEqual(table);
  });

  it('refuses a lineup with the same person twice', () => {
    const book = { a: { disposition: 'present' as const, version: 1 }, b: { disposition: 'present' as const, version: 1 }, c: { disposition: 'present' as const, version: 1 } };
    expect(lockLineup(openSession('S'), book, ['a', 'a', 'b', 'c'])).toEqual({ ok: false, code: 'DUPLICATE_PERSON', personIds: ['a'] });
  });

  it('a reopened session counts for nothing in the season until it closes again', () => {
    const row = { personId: 'a', played: 1, won: 1, pointsFor: 21, pointsAgainst: 15, pointsDifference: 6, rank: 1 };
    const locked = must(lockLineup(openSession('S'), { a: { disposition: 'present', version: 1 } }, ['a'])).session;
    const closed = must(closeSession(locked, 0, [row])).session;
    expect(seasonStandings([closed])).toHaveLength(1);
    expect(seasonStandings([must(reopenSession(closed, 'correction')).session])).toEqual([]);
  });
});

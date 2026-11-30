// Rehearsal A (tournament day), steps 1 to 5, at the domain level. Each step names what it leaves for a later slice.
import { describe, expect, it } from 'vitest';
import {
  appendRevision,
  entryReadiness,
  applyLedgerChanges,
  assignToCourt,
  bibConditionHolds,
  callToCourt,
  claimBib,
  completeMatch,
  correctionDecision,
  createLedger,
  failedConditions,
  floorInvariantViolations,
  lockSlots,
  moveSlot,
  plannerObstacles,
  planSchedulePreview,
  publishCategory,
  recordAttendance,
  replaceCall,
  replanCategories,
  resetMatch,
  resultsUsedBy,
  slotsFromPlan,
  startMatch,
  undoCall,
  type AttendanceBook,
  type BibBook,
  type FloorState,
  type VenueDayLedger,
} from '../src';

const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};

const people: Record<string, string[]> = {
  SF1: ['pat', 'quinn'],
  SF2: ['rae', 'sam'],
  F: [],
  D1: ['pat', 'lee', 'tao', 'uma'],
  D2: ['pat', 'lee', 'vic', 'wen'],
  D3: ['tao', 'uma', 'vic', 'wen'],
};
const category: Record<string, string> = { SF1: 'singles', SF2: 'singles', F: 'singles', D1: 'doubles', D2: 'doubles', D3: 'doubles' };

describe('Rehearsal A step 1: bibs per person and attendance per person', () => {
  // Leaves for slice 2: the check-in screen, the bib and attendance items, and the person-merge flow.
  it('gives each person one bib in every division, settles a race on one number, and keeps a late partner absent', () => {
    let book: BibBook = { byNumber: {}, byPerson: {} };
    for (const p of ['pat', 'quinn']) book = must(claimBib(book, p)).book;
    // Two desks offer the next free number to rae and sam at once: rae's write lands first, sam's condition fails.
    const rae = must(claimBib(book, 'rae'));
    const sam = must(claimBib(book, 'sam'));
    expect([rae.bib, sam.bib]).toEqual([3, 3]);
    book = rae.book;
    expect(bibConditionHolds(book, sam.condition!)).toBe(false);
    book = must(claimBib(book, 'sam')).book;
    // Sam checks in for a second division: same bib, no write.
    expect(claimBib(book, 'sam')).toMatchObject({ ok: true, bib: 4, created: false });
    for (const p of ['tao', 'uma', 'vic', 'wen', 'lee']) book = must(claimBib(book, p)).book;
    expect(book.byPerson).toEqual({ pat: 1, quinn: 2, rae: 3, sam: 4, tao: 5, uma: 6, vic: 7, wen: 8, lee: 9 });
  });

  it('one attendance record per person covers every division; a late partner keeps both doubles entries unready', () => {
    let att: AttendanceBook = {};
    for (const p of ['pat', 'quinn', 'rae', 'sam', 'tao', 'uma', 'vic', 'wen']) att = recordAttendance(att, p, 'present').book;
    att = recordAttendance(att, 'lee', 'late').book;
    const ready = (id: string): string => { const r = entryReadiness(people[id], att); return r.ready ? 'ready' : `missing ${r.missing.join(',')}`; };
    expect(['SF1', 'SF2', 'D1', 'D2', 'D3'].map((id) => `${id} ${ready(id)}`)).toEqual(['SF1 ready', 'SF2 ready', 'D1 missing lee', 'D2 missing lee', 'D3 ready']);
    att = recordAttendance(att, 'lee', 'present').book;
    expect(['D1', 'D2'].map(ready)).toEqual(['ready', 'ready']);
    // Pat's single record (version 1) serves SF1, D1 and D2.
    expect(att.pat).toEqual({ disposition: 'present', version: 1 });
  });
});

describe('Rehearsal A step 2: schedule on the venue-day ledger', () => {
  // Leaves for slice 3: the ledger item and its conditional write, the schedule screens, the what-if preview screen,
  // and the knockout final's time (the feeder rule still lives in timeScheduler).
  const dayStart = new Date('2026-12-05T00:00:00.000Z');
  const at = (m: number): Date => new Date(dayStart.getTime() + m * 60_000);
  const windows = [
    { courtId: 'C1', holder: 'tour', start: 540, end: 720 },
    { courtId: 'C2', holder: 'tour', start: 540, end: 780 },
    { courtId: 'C1', holder: 'league', start: 720, end: 780 },
  ];
  const ctx = { restMinutes: 15, competitionId: 'tour' };
  const plan = (l: VenueDayLedger, cats: string[], ids: string[], startMin: number): ReturnType<typeof planSchedulePreview> =>
    planSchedulePreview({
      tournamentId: 'tour',
      startAt: at(startMin),
      courtIds: ['C1', 'C2'],
      mode: 'parallel_flexible',
      matchDurationMinutes: 30,
      courtBreakMinutes: 0,
      playerBreakMinutes: 15,
      categories: [
        { categoryId: 'doubles', priority: 1, minCourts: 0, allowBorrowedCourts: true },
        { categoryId: 'singles', priority: 2, minCourts: 0, allowBorrowedCourts: true },
      ].filter((c) => cats.includes(c.categoryId)),
      matches: ids.map((id) => ({ id, categoryId: category[id], participantIds: people[id], roundNumber: id === 'F' ? 2 : 1, status: 'pending', createdAt: new Date('2026-12-01T00:00:00Z') })),
      existingAssignments: plannerObstacles(l, cats, dayStart),
      courtWindows: { C1: [{ start: at(540), end: at(720) }], C2: [{ start: at(540), end: at(780) }] },
    });
  const table = (l: VenueDayLedger): string[] => Object.entries(l.slots).map(([id, s]) => `${id} ${s.courtId} ${s.start}-${s.end} ${s.flags || '-'}`).sort();

  // The day as read with its windows already booked (version 0: the slots below are counted from here).
  let l: VenueDayLedger = { ...createLedger('venue', '2026-12-05'), windows, windowsVersion: 3 };
  l = must(applyLedgerChanges(l, { D1: { courtId: 'C2', start: 600, end: 630, flags: '', categoryId: 'doubles', personIds: people.D1 } }, ctx)).ledger;
  l = must(lockSlots(l, ['D1'], ctx)).ledger;
  const generated = plan(l, ['singles', 'doubles'], ['SF1', 'SF2', 'F', 'D2', 'D3'], 540);
  const v3 = must(replanCategories(l, ['singles', 'doubles'], slotsFromPlan(generated.assignments, people, dayStart), ctx)).ledger;
  const v4 = must(publishCategory(v3, 'doubles', ctx)).ledger;
  const regenDoubles = plan(v4, ['doubles'], [], 540);
  const v5 = must(replanCategories(v4, ['doubles'], slotsFromPlan(regenDoubles.assignments, people, dayStart), ctx)).ledger;
  const regenSingles = plan(v5, ['singles'], ['SF1', 'SF2', 'F'], 545);
  const v6 = must(replanCategories(v5, ['singles'], slotsFromPlan(regenSingles.assignments, people, dayStart), ctx)).ledger;

  const regenWithLocked = plan(v3, ['doubles'], ['D1', 'D2', 'D3'], 540);
  const v3b = replanCategories(v3, ['doubles'], slotsFromPlan(regenWithLocked.assignments, people, dayStart), ctx);

  it('regenerates doubles with its locked match in the list: D1 stays, D2 and D3 are re-planned around it', () => {
    // Hand check: D2 (pat, lee, vic, wen) at 540-570 ends 30 min before D1; D3 (tao, uma, vic, wen) must wait for D1's
    // end plus rest (645), so the next 30-minute slot is 660, on C1 because SF1 holds C2 then.
    expect(v3b).toMatchObject({ ok: true, ledger: { version: 4 } });
    expect(v3b.ok && table(v3b.ledger)).toEqual(['D1 C2 600-630 L', 'D2 C1 540-570 -', 'D3 C1 660-690 -', 'SF1 C2 660-690 -', 'SF2 C1 690-720 -']);
  });

  it('refuses a move that ends less than the rest before a later commitment', () => {
    // D2 at 570-600 on C1 ends exactly when D1 starts; pat and lee need 15 minutes before D1.
    expect(moveSlot(v3, 'D2', { courtId: 'C1', start: 570, end: 600 }, ctx)).toMatchObject({
      ok: false,
      conflicts: [
        { code: 'PLAYER_REST', personId: 'pat', conflictingMatchId: 'D1', nextFreeAt: 645 },
        { code: 'PLAYER_REST', personId: 'lee', conflictingMatchId: 'D1', nextFreeAt: 645 },
      ],
    });
  });

  it('generates around the locked slot and leaves the final unscheduled until its players are known', () => {
    expect(table(v3)).toEqual(['D1 C2 600-630 L', 'D2 C1 540-570 -', 'D3 C1 660-690 -', 'SF1 C2 660-690 -', 'SF2 C1 690-720 -']);
    expect(v3.version).toBe(3);
    expect(generated.unscheduled).toEqual([{ matchId: 'F', categoryId: 'singles', reason: 'PLACEHOLDER_PARTICIPANTS' }]);
  });

  it('publishes doubles, then regenerating doubles or singles never moves a locked or published slot', () => {
    expect(table(v4)).toEqual(['D1 C2 600-630 LP', 'D2 C1 540-570 P', 'D3 C1 660-690 P', 'SF1 C2 660-690 -', 'SF2 C1 690-720 -']);
    expect([v4.version, v5.version, v6.version]).toEqual([4, 5, 6]);
    expect(v5.slots).toEqual(v4.slots);
    expect(table(v6)).toEqual(['D1 C2 600-630 LP', 'D2 C1 540-570 P', 'D3 C1 660-690 P', 'SF1 C2 665-695 -', 'SF2 C1 575-605 -']);
    expect(regenSingles.unscheduled.map((u) => u.matchId)).toEqual(['F']);
  });

  it('refuses invalid moves with the conflicting match, the person and when they are next free', () => {
    expect(moveSlot(v6, 'SF1', { courtId: 'C1', start: 610, end: 640 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_OVERLAP', personId: 'pat', conflictingMatchId: 'D1', nextFreeAt: 645 }] });
    expect(moveSlot(v6, 'SF2', { courtId: 'C2', start: 610, end: 640 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'COURT_OVERLAP', conflictingMatchId: 'D1' }] });
    expect(moveSlot(v6, 'SF2', { courtId: 'C1', start: 720, end: 750 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'OUTSIDE_WINDOW', holder: 'league', nextFreeAt: 780 }] });
    expect(moveSlot(v6, 'D1', { courtId: 'C2', start: 720, end: 750 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'SCHEDULE_ASSIGNMENT_LOCKED' }] });
    expect(moveSlot(v6, 'D2', { courtId: 'C2', start: 540, end: 570 }, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'SCHEDULE_ASSIGNMENT_LOCKED' }] });
    const rest = { courtId: 'C2', start: 640, end: 670 };
    expect(moveSlot(v6, 'SF1', rest, ctx)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_REST', personId: 'pat', conflictingMatchId: 'D1', nextFreeAt: 645 }] });
    const lifted = must(moveSlot(v6, 'SF1', rest, ctx, { reason: 'pat asked to play early' }));
    expect([lifted.ledger.version, lifted.overridden.map((c) => c.code)]).toEqual([7, ['PLAYER_REST']]);
  });
});

describe('Rehearsal A step 3: the floor', () => {
  // Leaves for slice 2: the court, match and claim items with these conditions, Match Control, and the scorer app.
  const rules = { restMinutes: 15 };
  const attendance: AttendanceBook = Object.fromEntries(['pat', 'quinn', 'rae', 'sam', 'tao', 'uma', 'vic', 'wen'].map((p) => [p, { disposition: 'present' as const, version: 1 }]));
  const s0: FloorState = {
    courts: { C1: { id: 'C1' }, C2: { id: 'C2' } },
    matches: Object.fromEntries(['D1', 'D2', 'D3', 'SF1', 'SF2'].map((id) => [id, { id, personIds: people[id], status: 'ready' as const }])),
    persons: {},
    attendance,
  };

  it('walks the day: absent partner, late arrival, call, undo, refused replace, racing desks, release and a rest override', () => {
    expect(assignToCourt(s0, { matchId: 'D2', courtId: 'C1', now: 540 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'NOT_PRESENT', personId: 'lee', overridable: true }] });
    // Lee is marked late (not here yet): still refused. Then present.
    const late = { ...s0, attendance: recordAttendance(s0.attendance, 'lee', 'late').book };
    expect(assignToCourt(late, { matchId: 'D2', courtId: 'C1', now: 540 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'NOT_PRESENT', personId: 'lee' }] });
    const s1 = { ...late, attendance: recordAttendance(late.attendance, 'lee', 'present').book };
    let s = must(assignToCourt(s1, { matchId: 'D2', courtId: 'C1', now: 541 }, rules)).state;
    s = must(startMatch(s, { matchId: 'D2', courtId: 'C1' })).state;

    s = must(callToCourt(s, { matchId: 'SF2', courtId: 'C1', now: 545 }, rules)).state;
    s = must(undoCall(s, { matchId: 'SF2', courtId: 'C1' })).state;
    s = must(callToCourt(s, { matchId: 'SF2', courtId: 'C1', now: 546 }, rules)).state;
    // Pat is playing D2, so SF1 cannot replace the call.
    expect(replaceCall(s, { matchId: 'SF1', courtId: 'C1', now: 547 }, rules)).toMatchObject({ ok: false, conflicts: [{ code: 'PLAYER_OVERLAP', personId: 'pat', conflictingMatchId: 'D2' }] });

    const done = must(completeMatch(s, { matchId: 'D2', now: 570 }));
    s = done.state;
    expect([s.courts.C1.current, s.matches.SF2.status]).toEqual(['SF2', 'on_court']);
    expect(['pat', 'lee', 'vic', 'wen'].map((p) => s.persons[p].lastFinishedAt)).toEqual([570, 570, 570, 570]);

    expect(assignToCourt(s, { matchId: 'D1', courtId: 'C2', now: 580 }, rules)).toMatchObject({
      ok: false,
      conflicts: [
        { code: 'PLAYER_REST', personId: 'pat', conflictingMatchId: 'D2', nextFreeAt: 585 },
        { code: 'PLAYER_REST', personId: 'lee', conflictingMatchId: 'D2', nextFreeAt: 585 },
      ],
    });
    const racing = [
      must(assignToCourt(s, { matchId: 'D1', courtId: 'C2', now: 580 }, rules, { reason: 'organizer: hall closes early' })),
      must(assignToCourt(s, { matchId: 'D3', courtId: 'C2', now: 590 }, rules)),
    ];
    expect(racing[0].overridden.map((c) => c.personId)).toEqual(['pat', 'lee']);
    // Both desks read C2 empty; only the first write lands.
    expect(failedConditions(racing[0].state, racing[1].conditions).map((c) => c.item)).toEqual(['court', 'person', 'person']);
    expect(floorInvariantViolations(racing[0].state)).toEqual([]);
  });
});

describe('Rehearsal A step 4: correcting a result after it was used', () => {
  // Leaves for slice 4: revision items, the correction confirmation screen and pinned scoring.
  const contests = [
    { id: 'SF1', status: 'completed' as const },
    { id: 'SF2', status: 'completed' as const },
    { id: 'F', status: 'in_progress' as const, feederIds: ['SF1', 'SF2'] },
  ];
  const games = [{ a: 21, b: 17 }, { a: 21, b: 19 }];

  it('asks the organizer to confirm the exact reset when the winner changes and the final is being played', () => {
    const r1 = must(appendRevision('SF1', [], { kind: 'official', winner: 'A', games, expectedCurrent: null }));
    const used = resultsUsedBy('SF1', contests, []);
    expect(correctionDecision({ used, winnerChanges: true, contests })).toEqual({ decision: 'needs_organizer_choice', code: 'DOWNSTREAM_STARTED', choices: ['confirm_reset'], affected: ['F'] });
    expect(correctionDecision({ used, winnerChanges: true, contests, confirmedAffected: ['F'] })).toMatchObject({ decision: 'allowed', resetContestIds: ['F'], redrawIds: [] });
    const r2 = must(appendRevision('SF1', r1.revisions, { kind: 'official', winner: 'B', games: [{ a: 17, b: 21 }, { a: 19, b: 21 }], expectedCurrent: 1, reason: 'scoresheet swapped' }));
    expect(r2.revision).toMatchObject({ number: 2, replaces: 1, winner: 'B' });
    // A second desk correcting from revision 1 is stale.
    expect(appendRevision('SF1', r2.revisions, { kind: 'official', winner: 'A', games, expectedCurrent: 1, reason: 'x' })).toEqual({ ok: false, code: 'STALE_REVISION', current: 2 });
    // The final goes back to ready and frees its court and people.
    const floor: FloorState = {
      courts: { C1: { id: 'C1', current: 'F' } },
      matches: { F: { id: 'F', personIds: ['pat', 'rae'], status: 'in_progress', courtId: 'C1' } },
      persons: { pat: { matchId: 'F' }, rae: { matchId: 'F' } },
      attendance: {},
    };
    const reset = must(resetMatch(floor, { matchId: 'F' })).state;
    expect([reset.courts.C1, reset.matches.F.status, reset.persons.pat]).toEqual([{ id: 'C1' }, 'ready', {}]);
  });

  it('allows a correction that keeps the winner without touching the final', () => {
    expect(correctionDecision({ used: resultsUsedBy('SF1', contests, []), winnerChanges: false, contests })).toMatchObject({ decision: 'allowed', resetContestIds: [], voidContestIds: [], redrawIds: [] });
  });
});

describe('Rehearsal A step 5: corrections after results were used', () => {
  // Leaves for slice 4: the redraw itself, bracket progression after a reset, and the draw records; the pool ranking
  // stays the AWS one.
  const yes = (extra: Record<string, string[]>) => ({ decision: 'allowed', resetContestIds: [], voidContestIds: [], activateContestIds: [], redrawIds: [], ...extra });

  it('pool to knockout: refused until the organizer chooses; reopen is refused once a knockout match has been called', () => {
    const draws = [{ id: 'KO', sourceIds: ['P1', 'P2', 'P3'], matchIds: ['K1', 'K2'] }];
    const before = [{ id: 'K1', status: 'ready' as const }, { id: 'K2', status: 'pending' as const }];
    const used = resultsUsedBy('P2', before, draws);
    expect(correctionDecision({ used, winnerChanges: true, contests: before })).toEqual({ decision: 'needs_organizer_choice', code: 'RESULTS_USED', choices: ['reopen_and_redraw', 'record_and_keep_draw'], affected: ['KO'] });
    expect(correctionDecision({ used, winnerChanges: true, contests: before, choice: 'reopen_and_redraw' })).toMatchObject(yes({ redrawIds: ['KO'] }));
    const after = [{ id: 'K1', status: 'called' as const }, { id: 'K2', status: 'pending' as const }];
    expect(correctionDecision({ used, winnerChanges: true, contests: after, choice: 'reopen_and_redraw' })).toEqual({ decision: 'refused', code: 'LATER_STAGE_STARTED', affected: ['K1'] });
    expect(correctionDecision({ used, winnerChanges: true, contests: after, choice: 'record_and_keep_draw' })).toMatchObject(yes({}));
  });

  it('level brackets: one started level match refuses the redraw of every level drawn from that pool', () => {
    const draws = [{ id: 'GOLD', sourceIds: ['P1', 'P2'], matchIds: ['G1', 'G2'] }, { id: 'SILVER', sourceIds: ['P1', 'P2'], matchIds: ['S1'] }];
    const contests = [{ id: 'G1', status: 'ready' as const }, { id: 'G2', status: 'ready' as const }, { id: 'S1', status: 'in_progress' as const }];
    const used = resultsUsedBy('P1', contests, draws);
    expect(correctionDecision({ used, winnerChanges: true, contests })).toMatchObject({ code: 'RESULTS_USED', affected: ['GOLD', 'SILVER'] });
    expect(correctionDecision({ used, winnerChanges: true, contests, choice: 'reopen_and_redraw' })).toEqual({ decision: 'refused', code: 'LATER_STAGE_STARTED', affected: ['S1'] });
  });

  it('bye advancement: correcting the match beside a bye clears the quarter-final that holds its winner, with no confirmation', () => {
    const contests = [{ id: 'BYE1', status: 'completed' as const }, { id: 'QF1', status: 'ready' as const, feederIds: ['BYE1', 'R1'] }];
    expect(correctionDecision({ used: resultsUsedBy('R1', contests, []), winnerChanges: true, contests })).toMatchObject(yes({ resetContestIds: ['QF1'] }));
  });

  it('double elimination: the grand-final reset is voided or activated by the corrected grand final', () => {
    const played = [{ id: 'GF2', status: 'completed' as const, feederIds: ['GF1'], neededWhen: 'B' as const }];
    expect(correctionDecision({ used: resultsUsedBy('GF1', played, []), winnerChanges: true, newWinner: 'A', contests: played })).toMatchObject({ code: 'DOWNSTREAM_STARTED', affected: ['GF2'] });
    expect(correctionDecision({ used: resultsUsedBy('GF1', played, []), winnerChanges: true, newWinner: 'A', contests: played, confirmedAffected: ['GF2'] })).toMatchObject(yes({ voidContestIds: ['GF2'] }));
    const unneeded = [{ id: 'GF2', status: 'not_needed' as const, feederIds: ['GF1'], neededWhen: 'B' as const }];
    expect(correctionDecision({ used: resultsUsedBy('GF1', unneeded, []), winnerChanges: true, newWinner: 'B', contests: unneeded })).toMatchObject(yes({ activateContestIds: ['GF2'] }));
  });
});

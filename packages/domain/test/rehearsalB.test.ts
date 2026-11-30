// Rehearsal B (staffed rotating-doubles league session sharing the venue with a tournament), end to end at the
// domain level. Leaves for slice 3: court window and ledger items; for slice 5: the league items, screens and pilot.
import { describe, expect, it } from 'vitest';
import {
  appendRevision,
  applyLedgerChanges,
  bookCourtWindow,
  checkFixturesAgainstLineup,
  closeSession,
  createLedger,
  leagueStandings,
  lockLineup,
  noteOfficialResult,
  openSession,
  recordAttendance,
  reopenSession,
  rotatingDoublesFixtures,
  seasonStandings,
  type AttendanceBook,
  type LeagueSession,
  type ResultRevision,
  type StandingsRow,
} from '../src';

const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};

const players = ['ana', 'ben', 'cal', 'dee'];
const row = (t: StandingsRow[]): string[] => t.map((r) => `${r.rank} ${r.personId} ${r.won}/${r.pointsDifference >= 0 ? '+' : ''}${r.pointsDifference}`);

describe('Rehearsal B: league session', () => {
  // Court windows: the tournament holds C1 until 12:00; the league asks for 11:40 and is told who holds it and until when.
  // Windows live on the one venue-day ledger.
  let venueDay = must(bookCourtWindow(createLedger('venue', '2026-12-05'), { courtId: 'C1', holder: 'tour', start: 540, end: 720 })).ledger;

  it('books the league window after the tournament one', () => {
    expect(bookCourtWindow(venueDay, { courtId: 'C1', holder: 'league', start: 700, end: 780 })).toEqual({ ok: false, code: 'COURT_WINDOW_CONFLICT', holder: 'tour', courtId: 'C1', until: 720 });
    venueDay = must(bookCourtWindow(venueDay, { courtId: 'C1', holder: 'league', start: 720, end: 780 })).ledger;
    expect([venueDay.windows.length, venueDay.windowsVersion, venueDay.version]).toEqual([2, 2, 2]);
  });

  // Attendance: Eli is enrolled but has no recorded attendance.
  let attendance: AttendanceBook = {};
  for (const p of players) attendance = recordAttendance(attendance, p, 'present').book;

  let session: LeagueSession = openSession('S1');
  const { fixtures, incomplete } = rotatingDoublesFixtures('S1', players);

  it('locks the lineup from attendance, then publishes the three rotations on the league court only', () => {
    expect(lockLineup(session, attendance, [...players, 'eli'])).toEqual({ ok: false, code: 'NOT_PRESENT', personIds: ['eli'] });
    session = must(lockLineup(session, attendance, players)).session;
    expect(incomplete).toEqual([]);
    expect(fixtures.map((f) => `${f.sideA.join('+')} v ${f.sideB.join('+')}`)).toEqual(['ana+ben v cal+dee', 'ana+cal v ben+dee', 'ana+dee v ben+cal']);
    expect(checkFixturesAgainstLineup(session, fixtures)).toEqual({ ok: true });

    const ctx = { restMinutes: 0, competitionId: 'league' };
    const slot = (start: number, i: number) => ({ courtId: 'C1', start, end: start + 20, flags: '', categoryId: 'S1', personIds: [...fixtures[i].sideA, ...fixtures[i].sideB] });
    // One ledger for the venue day: the tournament's semi-final holds C1 from 11:30 to 12:00.
    const day = must(applyLedgerChanges(venueDay, { SF2: { courtId: 'C1', start: 690, end: 720, flags: 'P', categoryId: 'singles', personIds: ['rae', 'sam'] } }, { restMinutes: 15, competitionId: 'tour' })).ledger;
    // 11:40 on C1 collides with the tournament's slot and is still the tournament's window.
    expect(applyLedgerChanges(day, { [fixtures[0].id]: slot(700, 0) }, ctx)).toEqual({
      ok: false,
      conflicts: [
        { code: 'COURT_OVERLAP', matchId: fixtures[0].id, conflictingMatchId: 'SF2', courtId: 'C1', personId: null, nextFreeAt: 720, overridable: false },
        { code: 'OUTSIDE_WINDOW', matchId: fixtures[0].id, conflictingMatchId: null, courtId: 'C1', personId: null, nextFreeAt: 720, holder: 'tour', overridable: false },
      ],
    });
    const ledger = must(applyLedgerChanges(day, { [fixtures[0].id]: slot(720, 0), [fixtures[1].id]: slot(740, 1), [fixtures[2].id]: slot(760, 2) }, ctx)).ledger;
    expect(Object.entries(ledger.slots).map(([id, s]) => `${id} ${s.courtId} ${s.start}-${s.end}`)).toEqual(['SF2 C1 690-720', 'S1#G1#R1 C1 720-740', 'S1#G1#R2 C1 740-760', 'S1#G1#R3 C1 760-780']);
    expect(ledger.version).toBe(4); // two window bookings, the tournament slot, the fixtures
  });

  const revisions: Record<string, ResultRevision[]> = {};
  const finalise = (i: number, winner: 'A' | 'B', a: number, b: number): void => {
    const id = fixtures[i].id;
    revisions[id] = must(appendRevision(id, revisions[id] ?? [], { kind: 'official', winner, games: [{ a, b }], expectedCurrent: null })).revisions;
    session = must(noteOfficialResult(session)).session;
  };

  it('records results once and ranks by fixtures won, then points difference', () => {
    finalise(0, 'A', 21, 15);
    finalise(1, 'A', 21, 18);
    finalise(2, 'B', 19, 21);
    // The scorer's retry of the last finalise is refused, so nothing is credited twice.
    expect(appendRevision(fixtures[2].id, revisions[fixtures[2].id], { kind: 'official', winner: 'B', games: [{ a: 19, b: 21 }], expectedCurrent: null })).toEqual({ ok: false, code: 'ALREADY_FINAL', current: 1 });
    expect(session.counter).toBe(3);
    expect(row(leagueStandings(players, fixtures, revisions))).toEqual(['1 ana 2/+7', '2 ben 2/+5', '3 cal 2/-1', '4 dee 0/-11']);
  });

  const corrected = ['1 ana 3/+11', '2 ben 1/+1', '3 cal 1/-5', '4 dee 1/-7'];
  const correctThird = (s: LeagueSession, revs: Record<string, ResultRevision[]>): { s: LeagueSession; revs: Record<string, ResultRevision[]> } => {
    const id = fixtures[2].id;
    const next = must(appendRevision(id, revs[id], { kind: 'official', winner: 'A', games: [{ a: 21, b: 19 }], expectedCurrent: 1, reason: 'scores were entered for the wrong side' }));
    return { s: must(noteOfficialResult(s)).session, revs: { ...revs, [id]: next.revisions } };
  };

  it('correction lands between reading and closing: the close is refused and re-reads', () => {
    const readCounter = session.counter;
    const stale = leagueStandings(players, fixtures, revisions);
    const { s, revs } = correctThird(session, revisions);
    expect(closeSession(s, readCounter, stale)).toEqual({ ok: false, code: 'STALE_COUNTER', counter: 4 });
    const fresh = leagueStandings(players, fixtures, revs);
    expect(row(fresh)).toEqual(corrected);
    const closed = must(closeSession(s, s.counter, fresh)).session;
    expect([closed.state, closed.snapshots.length]).toEqual(['closed', 1]);
  });

  it('close lands first: the correction is refused until the session is reopened with a reason; the season counts it once', () => {
    let s = must(closeSession(session, session.counter, leagueStandings(players, fixtures, revisions))).session;
    expect(noteOfficialResult(s)).toEqual({ ok: false, code: 'SESSION_CLOSED' });
    s = must(reopenSession(s, 'scores were entered for the wrong side')).session;
    const after = correctThird(s, revisions);
    s = must(closeSession(after.s, after.s.counter, leagueStandings(players, fixtures, after.revs))).session;
    expect([s.snapshots.length, s.reopenReasons]).toEqual([2, ['scores were entered for the wrong side']]);
    expect(row(seasonStandings([s]))).toEqual(corrected);
    expect(seasonStandings([s]).find((r) => r.personId === 'ana')?.played).toBe(3);
  });
});

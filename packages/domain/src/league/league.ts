// Staffed rotating-doubles league rules (competition core, slice 1): lineup lock from individual attendance,
// rotations, individual standings, and session close and reopen as state transitions.
import { isPresent, type AttendanceBook } from '../floor/attendance';
import { currentOfficial, type ResultRevision } from '../results/revisions';

export interface LeagueFixture {
  /** Derived from session, group and round, so a retried publish finds the same fixtures. */
  id: string;
  group: number;
  round: number;
  sideA: [string, string];
  sideB: [string, string];
}

export const fixtureId = (sessionId: string, group: number, round: number): string => `${sessionId}#G${group}#R${round}`;

/**
 * Rotating doubles. The locked lineup is cut, in order, into complete groups of four; each group plays AB-CD, AC-BD
 * and AD-BC, so every player partners each of the other three once. Players left over (fewer than four) get no
 * fixtures and are returned for staff to see.
 */
export function rotatingDoublesFixtures(sessionId: string, lineup: readonly string[]): { fixtures: LeagueFixture[]; incomplete: string[] } {
  const fixtures: LeagueFixture[] = [];
  const groups = Math.floor(lineup.length / 4);
  for (let g = 0; g < groups; g += 1) {
    const [a, b, c, d] = lineup.slice(g * 4, g * 4 + 4);
    const rounds: [[string, string], [string, string]][] = [
      [[a, b], [c, d]],
      [[a, c], [b, d]],
      [[a, d], [b, c]],
    ];
    rounds.forEach(([sideA, sideB], i) => fixtures.push({ id: fixtureId(sessionId, g + 1, i + 1), group: g + 1, round: i + 1, sideA, sideB }));
  }
  return { fixtures, incomplete: lineup.slice(groups * 4) };
}

export interface StandingsRow {
  personId: string;
  played: number;
  won: number;
  pointsFor: number;
  pointsAgainst: number;
  pointsDifference: number;
  rank: number;
}

/**
 * Individual standings from current official revisions: fixtures won, then points difference, then a shared rank.
 * Each fixture credits the people who actually played it. An unplayed, interrupted or void fixture counts for nobody.
 * A walkover (an official winner with no games) counts as played and won for the side that was present, with no
 * points, and for nobody on the absent side.
 */
export function leagueStandings(
  personIds: readonly string[],
  fixtures: readonly LeagueFixture[],
  revisionsByFixture: Readonly<Record<string, readonly ResultRevision[]>>,
): StandingsRow[] {
  const rows = new Map(personIds.map((personId) => [personId, { personId, played: 0, won: 0, pointsFor: 0, pointsAgainst: 0, pointsDifference: 0, rank: 0 }]));
  for (const fixture of fixtures) {
    const result = currentOfficial(revisionsByFixture[fixture.id] ?? []);
    if (!result?.winner) continue;
    const walkover = !result.games || result.games.length === 0;
    const a = (result.games ?? []).reduce((sum, g) => sum + g.a, 0);
    const b = (result.games ?? []).reduce((sum, g) => sum + g.b, 0);
    for (const [side, mine, theirs] of [[fixture.sideA, a, b], [fixture.sideB, b, a]] as const) {
      const won = (side === fixture.sideA) === (result.winner === 'A');
      if (walkover && !won) continue;
      for (const personId of side) {
        const row = rows.get(personId);
        if (!row) continue;
        row.played += 1;
        row.won += won ? 1 : 0;
        row.pointsFor += mine;
        row.pointsAgainst += theirs;
        row.pointsDifference = row.pointsFor - row.pointsAgainst;
      }
    }
  }
  return rankRows([...rows.values()]);
}

/** Fixtures won, then points difference; equal on both share a rank (1, 1, 3). Name order only breaks display ties. */
function rankRows(rows: StandingsRow[]): StandingsRow[] {
  const sorted = rows.sort((x, y) => y.won - x.won || y.pointsDifference - x.pointsDifference || x.personId.localeCompare(y.personId));
  sorted.forEach((row, i) => {
    const prev = sorted[i - 1];
    row.rank = prev && prev.won === row.won && prev.pointsDifference === row.pointsDifference ? prev.rank : i + 1;
  });
  return sorted;
}

export type SessionState = 'open' | 'locked' | 'closed';

export interface LeagueSession {
  id: string;
  state: SessionState;
  /** The locked lineup: the only people fixtures may use. */
  lineup: string[] | null;
  /** Bumped by every official result; close requires the counter it read. */
  counter: number;
  /** Standings snapshot per close, numbered by position. The latest one counts for the season. */
  snapshots: StandingsRow[][];
  reopenReasons: string[];
}

export type SessionResult =
  | { ok: true; session: LeagueSession }
  | { ok: false; code: 'NOT_PRESENT' | 'DUPLICATE_PERSON'; personIds: string[] }
  | { ok: false; code: 'SESSION_CLOSED' | 'ALREADY_CLOSED' | 'NOT_CLOSED' | 'LINEUP_NOT_LOCKED' | 'LINEUP_LOCKED' | 'REASON_REQUIRED' }
  | { ok: false; code: 'STALE_COUNTER'; counter: number };

export const openSession = (id: string): LeagueSession => ({ id, state: 'open', lineup: null, counter: 0, snapshots: [], reopenReasons: [] });

/** Lock the lineup. Everyone in it must have recorded attendance; enrollment alone is not enough. */
export function lockLineup(session: LeagueSession, attendance: AttendanceBook, lineup: readonly string[]): SessionResult {
  if (session.state !== 'open') return { ok: false, code: 'LINEUP_LOCKED' };
  const twice = [...new Set(lineup.filter((p, i) => lineup.indexOf(p) !== i))];
  if (twice.length > 0) return { ok: false, code: 'DUPLICATE_PERSON', personIds: twice };
  const absent = lineup.filter((p) => !isPresent(attendance[p]));
  if (absent.length > 0) return { ok: false, code: 'NOT_PRESENT', personIds: absent };
  return { ok: true, session: { ...session, state: 'locked', lineup: [...lineup] } };
}

/**
 * Re-lock, step one: a locked lineup opens again for changes. The old lineup stays on the session until the next
 * lock, so that lock can check which started fixtures it would change (see checkRelock).
 */
export function unlockLineup(session: LeagueSession): SessionResult {
  if (session.state === 'closed') return { ok: false, code: 'SESSION_CLOSED' };
  if (session.state !== 'locked') return { ok: false, code: 'LINEUP_NOT_LOCKED' };
  return { ok: true, session: { ...session, state: 'open' } };
}

const sideKey = (side: readonly string[]): string => [...side].sort().join('+');
const pairingKey = (f: Pick<LeagueFixture, 'sideA' | 'sideB'>): string => [sideKey(f.sideA), sideKey(f.sideB)].sort().join(' v ');

/**
 * Re-lock, step two: a new lineup may not change the pairs of a fixture that has started or has an official result.
 * Fixtures are compared by group and round, as publishing replaces unstarted ones in place by fixture key.
 */
export function checkRelock(
  sessionId: string,
  previous: readonly string[],
  next: readonly string[],
  started: readonly { group: number; round: number }[],
): { ok: true } | { ok: false; code: 'FIXTURE_STARTED'; fixtureIds: string[] } {
  const before = rotatingDoublesFixtures(sessionId, previous).fixtures;
  const after = rotatingDoublesFixtures(sessionId, next).fixtures;
  const changed = started
    .map((s) => ({ s, was: before.find((f) => f.group === s.group && f.round === s.round), now: after.find((f) => f.group === s.group && f.round === s.round) }))
    .filter(({ was, now }) => !now || !was || pairingKey(was) !== pairingKey(now))
    .map(({ s }) => fixtureId(sessionId, s.group, s.round));
  return changed.length > 0 ? { ok: false, code: 'FIXTURE_STARTED', fixtureIds: changed } : { ok: true };
}

/** Publishing needs a locked lineup; every fixture person must be in it. */
export function checkFixturesAgainstLineup(
  session: LeagueSession,
  fixtures: readonly LeagueFixture[],
): { ok: true } | { ok: false; code: 'LINEUP_NOT_LOCKED' } | { ok: false; code: 'NOT_IN_LINEUP'; personIds: string[] } {
  if (session.state === 'open' || !session.lineup) return { ok: false, code: 'LINEUP_NOT_LOCKED' };
  const lineup = session.lineup;
  const outside = [...new Set(fixtures.flatMap((f) => [...f.sideA, ...f.sideB]).filter((p) => !lineup.includes(p)))];
  return outside.length > 0 ? { ok: false, code: 'NOT_IN_LINEUP', personIds: outside } : { ok: true };
}

/** An official result (finalise or correction) in this session: refused once closed, else bumps the counter. */
export function noteOfficialResult(session: LeagueSession): SessionResult {
  if (session.state === 'closed') return { ok: false, code: 'SESSION_CLOSED' };
  if (session.state !== 'locked') return { ok: false, code: 'LINEUP_NOT_LOCKED' };
  return { ok: true, session: { ...session, counter: session.counter + 1 } };
}

/**
 * Close with the standings computed from the counter the caller read. A result that landed in between moves the
 * counter, so the close is refused and re-reads; it can never store a snapshot that disagrees with the revisions.
 */
export function closeSession(session: LeagueSession, expectedCounter: number, standings: StandingsRow[]): SessionResult {
  if (session.state === 'closed') return { ok: false, code: 'ALREADY_CLOSED' };
  if (session.state !== 'locked') return { ok: false, code: 'LINEUP_NOT_LOCKED' };
  if (session.counter !== expectedCounter) return { ok: false, code: 'STALE_COUNTER', counter: session.counter };
  return { ok: true, session: { ...session, state: 'closed', snapshots: [...session.snapshots, standings] } };
}

/** Reopen a closed session for a correction, with a recorded reason. Earlier snapshots are kept. */
export function reopenSession(session: LeagueSession, reason: string): SessionResult {
  if (session.state !== 'closed') return { ok: false, code: 'NOT_CLOSED' };
  if (!reason.trim()) return { ok: false, code: 'REASON_REQUIRED' };
  return { ok: true, session: { ...session, state: 'locked', reopenReasons: [...session.reopenReasons, reason] } };
}

/**
 * Season table: the latest snapshot of each closed session, summed per person and ranked like a session. A session
 * reopened for a correction counts for nothing until it is closed again.
 */
export function seasonStandings(sessions: readonly LeagueSession[]): StandingsRow[] {
  const totals = new Map<string, StandingsRow>();
  for (const session of sessions.filter((s) => s.state === 'closed')) {
    for (const row of session.snapshots[session.snapshots.length - 1] ?? []) {
      const t = totals.get(row.personId) ?? { personId: row.personId, played: 0, won: 0, pointsFor: 0, pointsAgainst: 0, pointsDifference: 0, rank: 0 };
      totals.set(row.personId, {
        ...t,
        played: t.played + row.played,
        won: t.won + row.won,
        pointsFor: t.pointsFor + row.pointsFor,
        pointsAgainst: t.pointsAgainst + row.pointsAgainst,
        pointsDifference: t.pointsDifference + row.pointsDifference,
      });
    }
  }
  return rankRows([...totals.values()]);
}

// League standings (spec 05 decision 9): computed on read with the domain `leagueStandings`. People come from the
// fixture-side registrations, results from the session's MatchStates (the derived copy of the current official
// revision). A closed session answers from its latest snapshot; the season sums closed sessions.
import { leagueStandings, seasonStandings, type LeagueFixture, type ResultRevision, type StandingsRow } from '@courtmastr/domain';
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { scopeOf } from '../data/bracket/scope';
import { BracketSession } from '../matches/bracket-session';
import type { MatchStateRecord } from '../matches/match-state';
import { personIdOf } from '../workspace/persons';
import type { LeagueSessionRecord } from './session';

export interface SessionFixture extends LeagueFixture {
  readonly match: MatchStateRecord;
}

export interface Roster {
  /** Tournament player id to person id. */
  readonly personOfPlayer: ReadonlyMap<string, string>;
  /** Person id to display name. */
  readonly names: ReadonlyMap<string, string>;
  /** Person id to tournament player id. */
  readonly playerOfPerson: ReadonlyMap<string, string>;
}

export const loadRoster = async (ctx: RequestContext, tournamentId: string): Promise<Roster> => {
  const players = await ctx.deps.repos.players.list(tournamentId);
  const personOfPlayer = new Map(players.map((p) => [p.id, personIdOf(p)]));
  const names = new Map(players.map((p) => [personIdOf(p), `${p.firstName} ${p.lastName}`.trim() || p.id]));
  const playerOfPerson = new Map(players.map((p) => [personIdOf(p), p.id]));
  return { personOfPlayer, names, playerOfPerson };
};

const roundOf = (fixtureKey: string): number => Number(/-R(\d+)$/.exec(fixtureKey)?.[1] ?? 1);

/** The session's fixtures: each match with a fixture key, its two pairs as person ids. */
export const sessionFixtures = async (ctx: RequestContext, session: LeagueSessionRecord, roster: Roster): Promise<SessionFixture[]> => {
  const [bracket, registrations] = await Promise.all([
    BracketSession.load(ctx.deps.table, session.tournamentId, scopeOf(session.categoryId)),
    ctx.deps.repos.registrations.listByCategory(session.tournamentId, session.categoryId),
  ]);
  const pairOf = new Map(
    registrations.map((r) => [r.id, [r.playerId, r.partnerPlayerId ?? ''].map((p) => roster.personOfPlayer.get(p) ?? p) as [string, string]]),
  );
  return bracket
    .matchStates()
    .filter((ms) => ms.fixtureKey && ms.participant1Id && ms.participant2Id)
    .map((ms) => ({
      id: ms.fixtureKey as string,
      group: ms.fixtureGroup ?? 1,
      round: roundOf(ms.fixtureKey as string),
      sideA: pairOf.get(ms.participant1Id as string) ?? ['', ''],
      sideB: pairOf.get(ms.participant2Id as string) ?? ['', ''],
      match: ms,
    }))
    .sort((a, b) => a.group - b.group || a.round - b.round);
};

/** The current official result of a fixture in the domain's revision shape (side A is participant 1). */
export const revisionOf = (ms: MatchStateRecord): ResultRevision[] => {
  if ((ms.status !== 'completed' && ms.status !== 'walkover') || !ms.winnerId) return [];
  return [
    {
      contestId: ms.apiMatchId,
      number: ms.resultRevision ?? 1,
      kind: 'official',
      winner: ms.winnerId === ms.participant1Id ? 'A' : 'B',
      games: ms.status === 'walkover' && ms.earlyEnd !== 'retired' ? [] : ms.scores.map((g) => ({ a: g.score1, b: g.score2 })),
      replaces: null,
    },
  ];
};

/** Live standings of a session from its fixtures (everyone in the lineup gets a row). */
export const liveStandings = (session: LeagueSessionRecord, fixtures: readonly SessionFixture[]): StandingsRow[] =>
  leagueStandings(session.lineup ?? [], fixtures, Object.fromEntries(fixtures.map((f) => [f.id, revisionOf(f.match)])));

export const rowsToApi = (rows: readonly StandingsRow[], roster: Roster): Schema<'LeagueStandingsRow'>[] =>
  rows.map((r) => ({ ...r, name: roster.names.get(r.personId) ?? r.personId }));

/** One session (live while open or locked, the latest snapshot once closed), or the season over closed sessions. */
export const standingsOf = async (ctx: RequestContext, sessions: readonly LeagueSessionRecord[], sessionId: string | undefined, roster: Roster): Promise<Schema<'LeagueStandings'>> => {
  if (!sessionId) return { rows: rowsToApi(seasonStandings(sessions), roster), source: 'snapshot' };
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return { rows: [], source: 'live' };
  if (session.state === 'closed') return { rows: rowsToApi(session.snapshots.at(-1) ?? [], roster), source: 'snapshot' };
  return { rows: rowsToApi(liveStandings(session, await sessionFixtures(ctx, session, roster)), roster), source: 'live' };
};

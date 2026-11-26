// Category standings and the leaderboard (ADR-001 E6), computed on read from the MatchState items of the category's
// bracket scopes (DDB 4.1) with the pool-standings rules of packages/domain. Pools rank inside their group (pool
// label "Pool A", "Pool B", ... by group order); other formats rank the whole scope. The pure part is shared with the
// public projector, which publishes the same rows (without registration PII, SEC-11).
import type { Schema } from '@courtmastr/api-types';
import { buildPoolStandingsEntries, comparePoolStandingsEntries, DEFAULT_RANKING_PRESET, type PoolStandingsEntry } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { CategoryRecord, RegistrationRecord, TournamentPlayerRecord, TournamentRecord } from '../data/repositories';
import { registrationName } from '../workspace/stats';
import { listMatchStates } from './match-list';
import type { MatchStateRecord } from './match-state';

type Phase = 'pool' | 'elimination';
type RankingPreset = Schema<'RankingPresetId'>;

const RANKING_PRESETS: readonly RankingPreset[] = ['courtmaster_default', 'bwf_strict', 'simple_ladder'];
/** Registrations that take part in a category's standings even before they played. */
const ACTIVE_REGISTRATION = new Set<RegistrationRecord['status']>(['approved', 'checked_in']);

export interface StandingsInput {
  readonly category: CategoryRecord;
  readonly levelId: string | null;
  readonly phase: Phase | null;
  readonly matches: readonly MatchStateRecord[];
  readonly registrations: readonly RegistrationRecord[];
  readonly players: ReadonlyMap<string, TournamentPlayerRecord>;
}

export interface StandingsRows {
  readonly rows: Schema<'CategoryStanding'>[];
  /** Sum of the MatchState versions read: changes whenever any counted match changes (the ETag). */
  readonly version: number;
}

const poolLabel = (index: number): string => {
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Pool ${label}`;
};

/** The matches of one phase: the category's pool or elimination stage (all stages without a phase). */
export const phaseMatches = (category: CategoryRecord, matches: readonly MatchStateRecord[], phase: Phase | null): MatchStateRecord[] => {
  if (!phase) return [...matches];
  const stageId = phase === 'pool' ? category.poolStageId : category.eliminationStageId;
  if (!stageId) return phase === 'pool' && category.format === 'round_robin' ? [...matches] : [];
  return matches.filter((ms) => ms.stageId === stageId);
};

const toRow = (entry: PoolStandingsEntry, rank: number, label: string | undefined): Schema<'CategoryStanding'> => ({
  rank,
  name: entry.participantName,
  mp: entry.matchPoints,
  wins: entry.matchesWon,
  losses: entry.matchesLost,
  setWins: entry.gamesWon,
  setLosses: entry.gamesLost,
  ptsFor: entry.pointsFor,
  ptsAgainst: entry.pointsAgainst,
  pointsDiff: entry.pointDifference,
  registrationId: entry.registrationId,
  ...(label ? { poolLabel: label } : {}),
});

/** Standings rows of one category scope. Pure: no I/O (the projector calls it with the same inputs). */
export const computeStandings = (input: StandingsInput): StandingsRows => {
  const inScope = input.matches.filter((ms) => (ms.levelId ?? null) === input.levelId && !ms.bye);
  const matches = phaseMatches(input.category, inScope, input.phase);
  const registrationsById = new Map(input.registrations.map((r) => [r.id, r]));
  const playing = new Set(matches.flatMap((ms) => [ms.participant1Id, ms.participant2Id]).filter((p): p is string => Boolean(p)));
  // Level scopes and phases only rank who plays in them; the category scope also lists active registrations.
  const ids = new Set(playing);
  if (input.levelId === null && input.phase !== 'elimination') {
    for (const r of input.registrations) if (r.categoryId === input.category.id && ACTIVE_REGISTRATION.has(r.status)) ids.add(r.id);
  }
  const ordered = [...ids].sort((a, b) => (registrationsById.get(a)?.registeredAt ?? '').localeCompare(registrationsById.get(b)?.registeredAt ?? '') || a.localeCompare(b));
  const participants = ordered.map((registrationId, index) => ({ registrationId, participantName: registrationName(registrationsById.get(registrationId), input.players), fallbackOrder: index }));
  const finished = matches.filter((ms) => ms.status === 'completed' || ms.status === 'walkover');
  const asDomain = (ms: MatchStateRecord) => ({
    ...(ms.participant1Id ? { participant1Id: ms.participant1Id } : {}),
    ...(ms.participant2Id ? { participant2Id: ms.participant2Id } : {}),
    ...(ms.winnerId ? { winnerId: ms.winnerId } : {}),
    status: ms.status,
    scores: ms.scores.filter((g) => g.isComplete).map((g) => ({ score1: g.score1, score2: g.score2 })),
  });

  // Pools: one table per group, in group order. A participant belongs to the group of the matches it plays.
  const pooled = input.phase !== 'elimination' && (input.category.format === 'round_robin' || input.category.format === 'pool_to_elimination');
  const groups = [...new Set(matches.map((ms) => ms.groupId).filter((g): g is string => g !== null && g !== undefined))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  const rows: Schema<'CategoryStanding'>[] = [];
  if (pooled && groups.length > 1) {
    const groupOf = new Map<string, string>();
    for (const ms of matches) for (const p of [ms.participant1Id, ms.participant2Id]) if (p && ms.groupId) groupOf.set(p, ms.groupId);
    for (const [index, group] of groups.entries()) {
      const members = participants.filter((p) => groupOf.get(p.registrationId) === group);
      const entries = buildPoolStandingsEntries(members, finished.filter((ms) => ms.groupId === group).map(asDomain)).sort(comparePoolStandingsEntries);
      entries.forEach((entry, i) => rows.push(toRow(entry, i + 1, poolLabel(index))));
    }
  } else {
    const entries = buildPoolStandingsEntries(participants, finished.map(asDomain)).sort(comparePoolStandingsEntries);
    entries.forEach((entry, i) => rows.push(toRow(entry, i + 1, pooled && groups.length === 1 ? poolLabel(0) : undefined)));
  }
  return { rows, version: matches.reduce((sum, ms) => sum + ms.ver, 0) };
};

/** Query override, then the category's override, then the tournament default (O-ranking presets). */
export const rankingPresetFor = (tournament: TournamentRecord, category: CategoryRecord, requested?: string): RankingPreset => {
  const candidates = [requested, (category as { rankingPresetOverride?: string | null }).rankingPresetOverride, (tournament.settings as Record<string, unknown> | undefined)?.rankingPresetDefault];
  for (const c of candidates) if (typeof c === 'string' && (RANKING_PRESETS as readonly string[]).includes(c)) return c as RankingPreset;
  return DEFAULT_RANKING_PRESET;
};

export interface CategoryStandingsQuery {
  readonly levelId?: string;
  readonly phase?: Phase;
  readonly rankingPreset?: string;
}

/** Reads what computeStandings needs for every category of the tournament in one pass (one Query per source). */
export const loadStandingsSources = async (
  ctx: RequestContext,
  tournamentId: string,
): Promise<{ matches: MatchStateRecord[]; registrations: RegistrationRecord[]; players: Map<string, TournamentPlayerRecord> }> => {
  const [matches, registrations, players] = await Promise.all([
    listMatchStates(ctx, tournamentId, {}),
    ctx.deps.repos.registrations.list(tournamentId),
    ctx.deps.repos.players.list(tournamentId),
  ]);
  return { matches, registrations, players: new Map(players.map((p) => [p.id, p])) };
};

export const standingsDocument = (
  tournament: TournamentRecord,
  category: CategoryRecord,
  sources: { matches: readonly MatchStateRecord[]; registrations: readonly RegistrationRecord[]; players: ReadonlyMap<string, TournamentPlayerRecord> },
  query: CategoryStandingsQuery,
  computedAt: string,
): { body: Schema<'Standings'>; version: number } => {
  const levelId = query.levelId ?? null;
  const phase = query.phase ?? null;
  const { rows, version } = computeStandings({
    category,
    levelId,
    phase,
    matches: sources.matches.filter((ms) => ms.categoryId === category.id),
    registrations: sources.registrations,
    players: sources.players,
  });
  return {
    body: {
      tournamentId: tournament.id,
      categoryId: category.id,
      levelId,
      phase,
      rankingPreset: rankingPresetFor(tournament, category, query.rankingPreset),
      standings: rows,
      computedAt,
    },
    version,
  };
};

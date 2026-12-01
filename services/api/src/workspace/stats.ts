// Player stats aggregation when a tournament completes (COR-12): a claim on META (statsState none -> processing ->
// done) so only one run proceeds, one GPLAYER#p/TSTAT#t contribution per player (overwritten, so a re-run never double
// counts and a completion after a reopen recalculates), and STATS recomputed from the TSTAT items (idempotent).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { RegistrationRecord, TournamentPlayerRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import type { Item } from '../data/table';
import { transaction } from '../data/transaction';
import { listMatchStates } from '../matches/match-list';
import { emptyTotals, type PlayerStatsTotals } from './global-players';

/** A claim older than this is considered abandoned (a crashed run) and may be taken over. */
const STALE_CLAIM_MS = 5 * 60 * 1000;

interface Contribution {
  tournamentId: string;
  tournamentName: string;
  startDate: string;
  sport: string | null;
  totals: Record<string, PlayerStatsTotals>;
  entries: Schema<'TournamentHistoryEntry'>[];
}

class ClaimHeld extends Error {}

export const registrationName = (reg: RegistrationRecord | undefined, players: ReadonlyMap<string, TournamentPlayerRecord>): string => {
  if (!reg) return 'TBD';
  if (reg.teamName) return reg.teamName;
  const names = [reg.playerId, reg.partnerPlayerId]
    .filter((p): p is string => Boolean(p))
    .map((p) => {
      const player = players.get(p);
      return player ? `${player.firstName} ${player.lastName}` : 'Unknown';
    });
  return names.join(' / ') || 'Unknown';
};

/**
 * Display names (registrationId -> team name, else the players' names) for the participants of `matches`, for the
 * match read endpoints a PIN scorer uses: names only, never contact fields. One or two registrations are read by
 * key; more than that costs one registrations and one players query for the whole request.
 */
export const matchParticipantNames = async (
  ctx: RequestContext,
  tournamentId: string,
  matches: readonly { readonly participant1Id: string | null; readonly participant2Id: string | null }[],
): Promise<Map<string, string>> => {
  const ids = [...new Set(matches.flatMap((m) => [m.participant1Id, m.participant2Id]).filter((r): r is string => Boolean(r)))];
  if (ids.length === 0) return new Map();
  const { registrations, players } = ctx.deps.repos;
  let regs: RegistrationRecord[];
  let roster: TournamentPlayerRecord[];
  if (ids.length <= 2) {
    regs = (await Promise.all(ids.map((r) => registrations.get(tournamentId, r)))).filter((r): r is RegistrationRecord => r !== null);
    const playerIds = [...new Set(regs.filter((r) => !r.teamName).flatMap((r) => [r.playerId, r.partnerPlayerId]).filter((p): p is string => Boolean(p)))];
    roster = (await Promise.all(playerIds.map((p) => players.get(tournamentId, p)))).filter((p): p is TournamentPlayerRecord => p !== null);
  } else {
    [regs, roster] = await Promise.all([registrations.list(tournamentId), players.list(tournamentId)]);
  }
  const playerMap = new Map(roster.map((p) => [p.id, p]));
  const wanted = new Set(ids);
  return new Map(regs.filter((r) => wanted.has(r.id)).map((r) => [r.id, registrationName(r, playerMap)]));
};

const claim = async (ctx: RequestContext, tournamentId: string): Promise<boolean> => {
  const now = ctx.now.toISOString();
  try {
    await transaction(ctx.deps.table)
      .update(
        keys.tournament(tournamentId),
        'SET statsState = :processing, statsClaimedAt = :now',
        {
          condition: 'attribute_not_exists(statsState) OR statsState = :none OR (statsState = :processing AND statsClaimedAt < :stale)',
          values: {
            ':processing': 'processing',
            ':none': 'none',
            ':now': now,
            ':stale': new Date(ctx.now.getTime() - STALE_CLAIM_MS).toISOString(),
          },
        },
        () => new ClaimHeld('stats already aggregated or in progress'),
      )
      .commit();
    return true;
  } catch (err) {
    if (err instanceof ClaimHeld) return false;
    throw err;
  }
};

/** Recomputes GPLAYER#p STATS from every TSTAT item of the player. */
export const recomputePlayerStats = async (ctx: RequestContext, playerId: string): Promise<void> => {
  const contributions = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: {
      ':pk': keys.globalPlayerPartition(playerId),
      ':prefix': keys.playerTournamentStatsPrefix,
    },
    ConsistentRead: true,
  });
  const overall = emptyTotals();
  const bySport: Record<string, Record<string, PlayerStatsTotals>> = {};
  for (const item of contributions) {
    const totals = (item.totals ?? {}) as Record<string, PlayerStatsTotals>;
    const sport = typeof item.sport === 'string' && item.sport ? item.sport : 'badminton';
    overall.tournamentsPlayed += 1;
    for (const [categoryType, t] of Object.entries(totals)) {
      overall.wins += t.wins;
      overall.losses += t.losses;
      overall.gamesPlayed += t.gamesPlayed;
      const slot = ((bySport[sport] ??= {})[categoryType] ??= emptyTotals());
      slot.wins += t.wins;
      slot.losses += t.losses;
      slot.gamesPlayed += t.gamesPlayed;
      slot.tournamentsPlayed += 1;
    }
  }
  await ctx.deps.table.put({
    Item: {
      ...keys.globalPlayerStats(playerId),
      type: 'GlobalPlayerStats',
      playerId,
      stats: { overall, ...bySport },
      updatedAt: ctx.now.toISOString(),
    },
  });
};

/** Builds each linked global player's contribution from the tournament's final matches. */
const contributions = async (ctx: RequestContext, tournament: TournamentRecord): Promise<Map<string, Contribution>> => {
  const [matches, registrations, players, categories] = await Promise.all([
    listMatchStates(ctx, tournament.id, {}),
    ctx.deps.repos.registrations.list(tournament.id),
    ctx.deps.repos.players.list(tournament.id),
    ctx.deps.repos.categories.list(tournament.id),
  ]);
  // League session fixture sides stay off player history and stats (spec 05: league data is staff-only for now).
  const regs = new Map(registrations.filter((r) => r.source !== 'league_fixture').map((r) => [r.id, r]));
  const roster = new Map(players.map((p) => [p.id, p]));
  const cats = new Map(categories.map((c) => [c.id, c]));
  const out = new Map<string, Contribution>();
  const entryFor = (globalId: string, reg: RegistrationRecord): Schema<'TournamentHistoryEntry'> => {
    const contribution =
      out.get(globalId) ??
      out
        .set(globalId, {
          tournamentId: tournament.id,
          tournamentName: tournament.name,
          startDate: tournament.startDate,
          sport: tournament.sport ?? null,
          totals: {},
          entries: [],
        })
        .get(globalId)!;
    let entry = contribution.entries.find((e) => e.registrationId === reg.id);
    if (!entry) {
      const category = cats.get(reg.categoryId);
      entry = {
        tournamentId: tournament.id,
        tournamentName: tournament.name,
        startDate: tournament.startDate,
        sport: tournament.sport ?? null,
        categoryId: reg.categoryId,
        categoryName: category?.name ?? 'Category',
        categoryType: (category?.type ?? 'singles') as Schema<'CategoryType'>,
        registrationId: reg.id,
        matches: [],
      };
      contribution.entries.push(entry);
    }
    return entry;
  };
  for (const ms of matches) {
    if ((ms.status !== 'completed' && ms.status !== 'walkover') || !ms.winnerId || ms.bye) continue;
    for (const [mine, other] of [
      [ms.participant1Id, ms.participant2Id],
      [ms.participant2Id, ms.participant1Id],
    ] as const) {
      const reg = mine ? regs.get(mine) : undefined;
      if (!reg) continue;
      const opponent = other ? regs.get(other) : undefined;
      for (const playerId of [reg.playerId, reg.partnerPlayerId]) {
        const globalId = playerId ? roster.get(playerId)?.globalPlayerId : null;
        if (!playerId || !globalId) continue;
        const entry = entryFor(globalId, reg);
        const won = ms.winnerId === reg.id;
        const partnerId = playerId === reg.playerId ? reg.partnerPlayerId : reg.playerId;
        const partner = partnerId ? roster.get(partnerId) : undefined;
        entry.matches.push({
          matchId: ms.apiMatchId,
          opponentName: registrationName(opponent, roster),
          ...(partner ? { partnerName: `${partner.firstName} ${partner.lastName}` } : {}),
          scores: ms.scores,
          result: ms.status === 'walkover' ? 'walkover' : won ? 'win' : 'loss',
          ...(ms.completedAt ? { completedAt: ms.completedAt } : {}),
          categoryType: entry.categoryType,
        });
        const totals = (out.get(globalId)!.totals[entry.categoryType] ??= emptyTotals());
        if (won) totals.wins += 1;
        else totals.losses += 1;
        totals.gamesPlayed += ms.scores.filter((g) => g.isComplete).length;
      }
    }
  }
  return out;
};

/**
 * Runs the aggregation once per tournament. Returns false when another run holds or finished the claim. Safe to
 * call again after a crash: TSTAT writes overwrite the same item and STATS is recomputed from them. A reopen (PD-1) resets
 * the claim to none so the next completion runs again.
 */
export const aggregateTournamentStats = async (ctx: RequestContext, tournament: TournamentRecord): Promise<boolean> => {
  if (!(await claim(ctx, tournament.id))) return false;
  const byPlayer = await contributions(ctx, tournament);
  for (const [playerId, c] of byPlayer) {
    const item: Item = {
      ...keys.playerTournamentStats(playerId, tournament.id),
      type: 'PlayerTournamentStats',
      playerId,
      ...c,
      createdAt: ctx.now.toISOString(),
    };
    // One TSTAT item per player and tournament, overwritten on each completion: a re-run never double counts, and a
    // completion after a reopen (PD-1) replaces the earlier contribution with the recalculated one.
    await ctx.deps.table.put({ Item: item });
    await recomputePlayerStats(ctx, playerId);
  }
  await ctx.deps.table.update({
    Key: keys.tournament(tournament.id),
    UpdateExpression: 'SET statsState = :done, statsProcessedAt = :now',
    ExpressionAttributeValues: {
      ':done': 'done',
      ':now': ctx.now.toISOString(),
    },
  });
  return true;
};

/** A player's tournament history, newest first (from the TSTAT contributions). */
export const playerHistory = async (ctx: RequestContext, playerId: string): Promise<Schema<'TournamentHistoryEntry'>[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: {
      ':pk': keys.globalPlayerPartition(playerId),
      ':prefix': keys.playerTournamentStatsPrefix,
    },
    ConsistentRead: true,
  });
  return items
    .flatMap((item) => (item.entries ?? []) as Schema<'TournamentHistoryEntry'>[])
    .sort((a, b) => b.startDate.localeCompare(a.startDate) || a.categoryName.localeCompare(b.categoryName));
};

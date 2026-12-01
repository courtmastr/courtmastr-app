// The caller's own registrations and matches (mobile Today and My matches). The links are server-owned: USER#u /
// TPLAYER#t#p roster links, then each roster entry's registrations (AP7), then the tournament's MatchStates. The
// queue rank and the start estimate are computed at read time (packages/domain startEstimate).
import type { Schema } from '@courtmastr/api-types';
import { averageMatchMinutes, estimateMatchStart } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { gsiKeys, keys } from '../data/keys';
import type { RegistrationRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { listMatchStates } from '../matches/match-list';
import { isQueued, matchToApi, type MatchStateRecord } from '../matches/match-state';
import { liveScoresEnabled, loadOrgEntitled, type Entitled } from '../realtime/entitlements';
import { matchParticipantNames } from './stats';
import { venueOf } from './venues';

/** Tournaments read per My matches call (most recent start first): bounds the work for long-time players. */
export const MY_MATCHES_TOURNAMENT_LIMIT = 20;
const DEFAULT_DURATION_MINUTES = 30;

/** Every registration of a roster entry linked to the user, keyed `<tournamentId>/<registrationId>`. */
export const linkedRegistrations = async (ctx: RequestContext, userId: string): Promise<RegistrationRecord[]> => {
  const links = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': gsiKeys.userPartition(userId), ':prefix': keys.userTournamentPlayerPrefix },
    ConsistentRead: true,
  });
  const found = new Map<string, RegistrationRecord>();
  for (const link of links) {
    const refs = await ctx.deps.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `PLAYER#${String(link.playerId)}`, ':prefix': 'REG#' },
    });
    for (const ref of refs) {
      if (ref.tournamentId !== link.tournamentId) continue;
      const reg = await ctx.deps.repos.registrations.get(String(ref.tournamentId), String(ref.registrationId));
      if (reg) found.set(`${reg.tournamentId}/${reg.id}`, reg);
    }
  }
  return [...found.values()];
};

export type MyMatchStatus = 'upcoming' | 'live' | 'completed' | 'all';

const STATUSES: Record<Exclude<MyMatchStatus, 'all'>, readonly MatchStateRecord['status'][]> = {
  upcoming: ['scheduled', 'ready'],
  live: ['in_progress'],
  completed: ['completed', 'walkover'],
};

const ACTIVE_TOURNAMENT = (t: TournamentRecord): boolean => !t.archived && (t.status === 'registration' || t.status === 'active');

const wanted = (ms: MatchStateRecord, status: MyMatchStatus): boolean => {
  if (ms.bye === true) return false;
  if (status === 'all') return true;
  if (!STATUSES[status].includes(ms.status)) return false;
  // An upcoming match needs both sides known; a TBD slot is not the player's match yet.
  return status !== 'upcoming' || (Boolean(ms.participant1Id) && Boolean(ms.participant2Id));
};

const durationSetting = (t: TournamentRecord): number => {
  const value = t.settings?.matchDurationMinutes;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_DURATION_MINUTES;
};

/** Whether the player view may subscribe to this tournament's live events (spec 01 entitlement). */
export const liveScoresOf = async (ctx: RequestContext, t: TournamentRecord): Promise<boolean> => liveScoresEnabled(t as Entitled, await loadOrgEntitled(ctx.deps, t.orgId));

export const tournamentView = (t: TournamentRecord, liveScores: boolean): Schema<'MyMatchTournament'> => ({
  id: t.id,
  name: t.name,
  slug: t.slug,
  status: t.status as Schema<'TournamentStatus'>,
  timezone: t.timezone ?? null,
  location: t.location ?? null,
  liveScores,
});

/** One tournament's MyMatch rows for the given registrations. */
const tournamentMatches = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  registrationIds: ReadonlySet<string>,
  status: MyMatchStatus,
): Promise<Schema<'MyMatch'>[]> => {
  const all = await listMatchStates(ctx, tournament.id, {});
  const mine = all.filter((ms) => (registrationIds.has(ms.participant1Id ?? '') || registrationIds.has(ms.participant2Id ?? '')) && wanted(ms, status));
  if (mine.length === 0) return [];
  const needsEstimate = mine.some((ms) => ms.status === 'scheduled' || ms.status === 'ready');
  const [names, courts, categories, queue] = await Promise.all([
    matchParticipantNames(ctx, tournament.id, mine),
    venueOf(ctx, tournament).then((v) => ctx.deps.repos.courts.list(v)),
    ctx.deps.repos.categories.list(tournament.id),
    needsEstimate ? listMatchStates(ctx, tournament.id, { queued: true }) : Promise.resolve([] as MatchStateRecord[]),
  ]);
  const view = tournamentView(tournament, await liveScoresOf(ctx, tournament));
  const courtNames = new Map(courts.map((c) => [c.id, c.name]));
  const categoryNames = new Map(categories.map((c) => [c.id, c.name]));
  const rank = new Map(queue.map((ms, index) => [ms.apiMatchId, index + 1]));
  const usable = courts.filter((c) => c.status !== 'maintenance');
  const free = usable.filter((c) => c.status === 'available' && !c.currentMatch).length;
  const average = averageMatchMinutes(
    all.filter((ms) => ms.status === 'completed'),
    durationSetting(tournament),
  );
  const nowMs = ctx.now.getTime();
  return mine.map((ms) => {
    const side = registrationIds.has(ms.participant1Id ?? '') ? 1 : 2;
    const registrationId = (side === 1 ? ms.participant1Id : ms.participant2Id) as string;
    const opponentId = side === 1 ? ms.participant2Id : ms.participant1Id;
    const queuePosition = isQueued(ms) ? (rank.get(ms.apiMatchId) ?? null) : null;
    const match = { ...matchToApi(ms, { names, courtNames }), categoryName: categoryNames.get(ms.categoryId) ?? null } as Schema<'Match'>;
    return {
      match,
      tournament: view,
      registrationId,
      side,
      opponentName: opponentId ? (names.get(opponentId) ?? null) : null,
      queuePosition,
      estimatedStartAt: estimateMatchStart({
        status: ms.status,
        queueRank: queuePosition,
        usableCourts: usable.length,
        freeCourts: free,
        averageMatchMinutes: average,
        plannedStartAt: ms.scheduleStatus === 'published' ? (ms.plannedStartAt ?? null) : null,
        nowMs,
      }),
    };
  });
};

const LIVE_FIRST: Record<string, number> = { in_progress: 0, ready: 1, scheduled: 2 };

const startKey = (m: Schema<'MyMatch'>): string => m.estimatedStartAt ?? m.match.plannedStartAt ?? '9999';
const endKey = (m: Schema<'MyMatch'>): string => m.match.completedAt ?? m.match.updatedAt;

/** Sorts per the spec: upcoming soonest first, completed newest first, all = open (live first) then the rest newest first. */
export const sortMyMatches = (items: Schema<'MyMatch'>[], status: MyMatchStatus): Schema<'MyMatch'>[] => {
  const open = (m: Schema<'MyMatch'>): boolean => m.match.status in LIVE_FIRST;
  return [...items].sort((a, b) => {
    if (status === 'completed') return endKey(b).localeCompare(endKey(a)) || a.match.id.localeCompare(b.match.id);
    if (open(a) !== open(b)) return open(a) ? -1 : 1;
    if (open(a)) return (LIVE_FIRST[a.match.status] ?? 9) - (LIVE_FIRST[b.match.status] ?? 9) || startKey(a).localeCompare(startKey(b)) || a.match.id.localeCompare(b.match.id);
    return endKey(b).localeCompare(endKey(a)) || a.match.id.localeCompare(b.match.id);
  });
};

export const listMyMatches = async (ctx: RequestContext, userId: string, status: MyMatchStatus, tournamentId?: string): Promise<Schema<'MyMatch'>[]> => {
  const registrations = (await linkedRegistrations(ctx, userId)).filter((r) => !tournamentId || r.tournamentId === tournamentId);
  const byTournament = new Map<string, Set<string>>();
  for (const r of registrations) {
    if (r.status === 'rejected' || r.status === 'withdrawn') continue;
    const set = byTournament.get(r.tournamentId) ?? new Set<string>();
    set.add(r.id);
    byTournament.set(r.tournamentId, set);
  }
  const tournaments = (await Promise.all([...byTournament.keys()].map((t) => ctx.deps.repos.tournaments.get(t))))
    .filter((t): t is TournamentRecord => t !== null)
    .filter((t) => status === 'completed' || status === 'all' || ACTIVE_TOURNAMENT(t))
    .sort((a, b) => b.startDate.localeCompare(a.startDate))
    .slice(0, MY_MATCHES_TOURNAMENT_LIMIT);
  const rows = (await Promise.all(tournaments.map((t) => tournamentMatches(ctx, t, byTournament.get(t.id) as Set<string>, status)))).flat();
  return sortMyMatches(rows, status);
};

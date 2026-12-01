// Schedule reads (ADR-001 E6): the planned matches and the court blocks, from the plan copies the venue-day ledger
// writes on each MatchState (spec 03). The writes live in schedule/commands.ts and, for the deprecated routes,
// schedule/legacy.ts.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { json } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { listMatchStates } from './match-list';
import { matchToApi, type MatchStateRecord } from './match-state';
import { loadCategory, loadTournament } from './support';
import { offsetPage } from '../views/workspace';
import { venueOf } from '../workspace/venues';

const byPlannedStart = (a: MatchStateRecord, b: MatchStateRecord): number =>
  (a.plannedStartAt ?? '').localeCompare(b.plannedStartAt ?? '') || (a.plannedCourtId ?? '').localeCompare(b.plannedCourtId ?? '') || a.apiMatchId.localeCompare(b.apiMatchId);

/** The ledger version that last wrote the match's plan copy (spec 03); scheduleVersion on matches planned before it. */
const scheduleVersionOf = (ms: MatchStateRecord): number => ms.planVer ?? ms.scheduleVersion ?? 0;

const isPlanned = (ms: MatchStateRecord): boolean => typeof ms.plannedStartAt === 'string' && ms.plannedStartAt.length > 0;

// ------------------------------------------------------------------ GET /schedule

export const getSchedule = async (
  ctx: RequestContext,
  tournamentId: string,
  query: { categoryId?: string; scheduleStatus?: 'draft' | 'published'; cursor?: string; limit: number },
): Promise<ApiResponse> => {
  await loadTournament(ctx, tournamentId);
  if (query.categoryId) await loadCategory(ctx, tournamentId, query.categoryId);
  const planned = (await listMatchStates(ctx, tournamentId, query.categoryId ? { categoryId: query.categoryId } : {}))
    .filter(isPlanned)
    .filter((ms) => !query.scheduleStatus || ms.scheduleStatus === query.scheduleStatus)
    .sort(byPlannedStart);
  const page = offsetPage(planned, query.cursor, query.limit);
  const versions = planned.map(scheduleVersionOf).filter((v) => v > 0);
  const body: Schema<'SchedulePage'> = {
    items: page.items.map((ms) => matchToApi(ms)),
    nextCursor: page.nextCursor,
    scheduleVersion: versions.length > 0 ? Math.max(...versions) : null,
  };
  return json(200, body);
};

// ------------------------------------------------------------------ GET /court-blocks (ARCH-10)

/** Planned matches without an end are held for this long. */
const DEFAULT_MATCH_MINUTES = 30;

/**
 * Coarse court blocks from the published schedule: per court, matches less than `mergeGapMinutes` apart form one
 * block, padded on both ends. A match without a planned court (the generator plans times; courts are assigned on the
 * day) holds every court of the tournament. What a facility calendar holds, not per-match reservations.
 */
export const listCourtBlocks = async (ctx: RequestContext, tournamentId: string, options: { padMinutes: number; mergeGapMinutes: number }): Promise<ApiResponse> => {
  await loadTournament(ctx, tournamentId);
  const planned = (await listMatchStates(ctx, tournamentId, {}))
    .filter((ms) => isPlanned(ms) && ms.scheduleStatus === 'published')
    .sort(byPlannedStart);
  const courts = new Map((await ctx.deps.repos.courts.list(await venueOf(ctx, tournamentId))).map((c) => [c.id, c]));
  const minute = 60_000;
  const blocks: Schema<'CourtBlock'>[] = [];
  const open = new Map<string, { courtId: string; first: string; start: number; end: number; count: number }>();
  const close = (b: { courtId: string; first: string; start: number; end: number; count: number }): void => {
    const refs = courts.get(b.courtId)?.externalRefs;
    blocks.push({
      blockKey: `${b.courtId}@${b.first}`,
      courtId: b.courtId,
      ...(refs && refs.length > 0 ? { courtExternalRefs: refs.map((r) => ({ system: r.system, externalId: r.externalId })) } : {}),
      startAt: new Date(b.start - options.padMinutes * minute).toISOString(),
      endAt: new Date(b.end + options.padMinutes * minute).toISOString(),
      matchCount: b.count,
    });
  };
  for (const ms of planned) {
    const start = Date.parse(ms.plannedStartAt as string);
    const end = typeof ms.plannedEndAt === 'string' ? Date.parse(ms.plannedEndAt) : start + DEFAULT_MATCH_MINUTES * minute;
    const courtIds = ms.plannedCourtId ? [ms.plannedCourtId] : [...courts.keys()];
    for (const courtId of courtIds) {
      const current = open.get(courtId);
      if (current && start - current.end <= options.mergeGapMinutes * minute) {
        current.end = Math.max(current.end, end);
        current.count += 1;
        continue;
      }
      if (current) close(current);
      open.set(courtId, { courtId, first: ms.plannedStartAt as string, start, end, count: 1 });
    }
  }
  for (const b of open.values()) close(b);
  blocks.sort((a, b) => a.startAt.localeCompare(b.startAt) || a.courtId.localeCompare(b.courtId));
  const versions = planned.map(scheduleVersionOf).filter((v) => v > 0);
  const body: Schema<'CourtBlockList'> = { items: blocks, scheduleVersion: versions.length > 0 ? Math.max(...versions) : null };
  return json(200, body);
};

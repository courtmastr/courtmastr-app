// Org venue-day routes (spec 03 section 5): the org's view of one venue day, and court windows for leagues and
// external groups. Tournaments book their own windows through their venue-day routes; here the org sees every holder's
// windows and every planned slot as busy time, never people or match ids. Same ledger, If-Match and save as the
// tournament commands, without plan copies (a window changes no match).
import type { Schema } from '@courtmastr/api-types';
import { bookCourtWindow, releaseCourtWindow, type VenueDayLedger } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { VenueRecord } from '../data/repositories';
import { transaction } from '../data/transaction';
import { body, json, withIdempotency } from '../handler-support';
import { ApiError, errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { assertVersion, etag } from '../middleware/conditional';
import { orgAudit } from '../workspace/common';
import { loadOrgVenue } from '../workspace/venues';
import { commitLedger, holderToken, loadLedger, minutesToIso, saveLedger, type StoredLedger, type WindowHolder } from './ledger-store';
import { dayClock, timeRange, venueTimeZone, type DayClock } from './venue-day';

interface OrgDay extends DayClock {
  readonly orgId: string;
  readonly venue: VenueRecord;
}

const orgDay = async (ctx: RequestContext): Promise<OrgDay> => {
  const { orgId, venueId, day } = ctx.request.pathParams;
  const venue = await loadOrgVenue(ctx, orgId, venueId);
  // A transition venue (id = its tournament's id) is that tournament's own; the org does not book windows there.
  if (await ctx.deps.repos.tournaments.get(venueId)) throw errors.notFound('VENUE_NOT_FOUND', 'Venue not found.');
  return { orgId, venue, ...dayClock(day, await venueTimeZone(ctx, venue)) };
};

const OTHER = 'In use';
const competitionId = (token: string | undefined): string | null => (token && /^[tl]:/.test(token) ? token.slice(2) : null);

/**
 * Names holders by their token: a stored window holder first, then a tournament or league of this org; anything else is
 * "In use" (a tournament of another org that somehow plans here is not the org's to name).
 */
const holderNames = async (ctx: RequestContext, orgId: string, stored: StoredLedger, tokens: readonly (string | undefined)[]): Promise<(token: string | undefined) => string> => {
  const known = new Map(Object.values(stored.holders).map((h) => [holderToken(h), h.name]));
  const ids = [...new Set(tokens.filter((t) => t !== undefined && !known.has(t)).map(competitionId).filter((id): id is string => id !== null))];
  const records = ids.length > 0 ? await ctx.deps.repos.tournaments.getMany(ids) : [];
  const ofOrg = new Map(records.filter((t) => t.orgId === orgId).map((t) => [t.id, t.name]));
  return (token) => (token === undefined ? OTHER : (known.get(token) ?? ofOrg.get(competitionId(token) ?? '') ?? OTHER));
};

const overview = async (ctx: RequestContext, day: OrgDay, stored: StoredLedger, ledger: VenueDayLedger = stored.ledger): Promise<Schema<'VenueDayOverview'>> => {
  const at = (minutes: number): string => minutesToIso(day.dayStart, minutes);
  const nameOf = await holderNames(ctx, day.orgId, stored, Object.values(ledger.slots).map((s) => s.owner));
  return {
    venueId: day.venue.id,
    day: day.day,
    version: ledger.version,
    // saveLedger refuses a window without a stored holder, so every window has one.
    windows: ledger.windows.map((w) => {
      const holder = stored.holders[w.id ?? ''];
      return { id: w.id ?? '', courtId: w.courtId, holder: { kind: holder.kind, id: holder.id, name: holder.name }, startAt: at(w.start), endAt: at(w.end) };
    }),
    busy: Object.values(ledger.slots).map((s) => ({ courtId: s.courtId, startAt: at(s.start), endAt: at(s.end), holderName: nameOf(s.owner) })),
  };
};

export const getVenueDay = async (ctx: RequestContext): Promise<ApiResponse> => {
  const day = await orgDay(ctx);
  const stored = await loadLedger(ctx.deps.table, day.venue.id, day.day);
  return json(200, await overview(ctx, day, stored), { etag: etag(stored.ledger.version) });
};

interface WindowChange {
  readonly next: VenueDayLedger;
  readonly holders: Readonly<Record<string, WindowHolder>>;
  readonly action: 'schedule.window_booked' | 'schedule.window_released';
  readonly windowId: string;
  readonly courtId: string;
  readonly description: string;
}

const runWindowCommand = async (ctx: RequestContext, decide: (day: OrgDay, read: StoredLedger) => Promise<WindowChange>): Promise<ApiResponse> => {
  const day = await orgDay(ctx);
  const read = await loadLedger(ctx.deps.table, day.venue.id, day.day);
  assertVersion(ctx.ifMatch, read.ledger.version);
  const change = await decide(day, read);
  const response = json(200, await overview(ctx, day, { ...read, holders: change.holders }, change.next), { etag: etag(change.next.version) });
  const tx = transaction(ctx.deps.table);
  saveLedger(tx, read, change.next, change.holders, ctx.now.toISOString());
  tx.put(
    orgAudit(ctx, day.orgId, {
      action: change.action,
      entityType: 'schedule',
      entityId: change.windowId,
      description: change.description,
      metadata: { venueId: day.venue.id, day: day.day, windowId: change.windowId, courtId: change.courtId, versionBefore: read.ledger.version, versionAfter: change.next.version },
    }),
  );
  withIdempotency(ctx, response)(tx);
  await commitLedger(tx);
  return response;
};

const holderOf = async (ctx: RequestContext, orgId: string, stored: StoredLedger, input: Schema<'VenueWindowRequest'>['holder']): Promise<WindowHolder> => {
  if (input.kind === 'league') {
    const league = input.id ? await ctx.deps.repos.tournaments.get(input.id) : null;
    if (!league || league.kind !== 'league' || league.orgId !== orgId) throw errors.unprocessable('INVALID_HOLDER', 'holder.id must name a league of this org.');
    return { kind: 'league', id: league.id, name: league.name };
  }
  // A new external holder gets its own id, so two groups with similar names never share a token (and so never pass as
  // one holder that may overlap itself). Rebooking the same group that day sends back the id it was given.
  if (input.id) {
    const known = Object.values(stored.holders).find((h) => h.kind === 'external' && h.id === input.id);
    if (!known) throw errors.unprocessable('INVALID_HOLDER', 'holder.id must name an external holder already booked on this venue day.');
    return known;
  }
  const name = input.name?.trim();
  if (!name) throw errors.unprocessable('INVALID_HOLDER', 'An external holder needs a name.');
  return { kind: 'external', id: ctx.deps.ids.next(), name };
};

export const bookVenueWindow = (ctx: RequestContext): Promise<ApiResponse> =>
  runWindowCommand(ctx, async (day, read) => {
    const request = body<Schema<'VenueWindowRequest'>>(ctx);
    if (!(await ctx.deps.repos.courts.get(day.venue.id, request.courtId))) throw errors.notFound('COURT_NOT_FOUND', 'Court not found.');
    const { start, end } = timeRange(day, request.startAt, request.endAt);
    const holder = await holderOf(ctx, day.orgId, read, request.holder);
    const id = ctx.deps.ids.next();
    const result = bookCourtWindow(read.ledger, { id, courtId: request.courtId, holder: holderToken(holder), start, end });
    if (!result.ok) {
      const nameOf = await holderNames(ctx, day.orgId, read, [result.holder]);
      throw new ApiError(409, result.code, {
        detail: 'Another holder has this court at that time.',
        extensions: { holderName: nameOf(result.holder), courtId: result.courtId, until: minutesToIso(day.dayStart, result.until) },
      });
    }
    return {
      next: result.ledger,
      holders: { ...read.holders, [id]: holder },
      action: 'schedule.window_booked',
      windowId: id,
      courtId: request.courtId,
      description: `Court ${request.courtId} booked for ${holder.name} ${request.startAt} to ${request.endAt}.`,
    };
  });

export const releaseVenueWindow = (ctx: RequestContext): Promise<ApiResponse> =>
  runWindowCommand(ctx, async (_day, read) => {
    const { windowId } = ctx.request.pathParams;
    const window = read.ledger.windows.find((w) => w.id === windowId);
    const holder = read.holders[windowId];
    if (!window || !holder) throw errors.notFound('WINDOW_NOT_FOUND', 'Court window not found.');
    if (holder.kind === 'tournament') throw errors.conflict('WINDOW_HELD_BY_TOURNAMENT', 'A tournament releases its own windows from its schedule.');
    const ownIds = Object.keys(read.ledger.slots).filter((id) => read.ledger.slots[id].owner === window.holder);
    const result = releaseCourtWindow(read.ledger, windowId, ownIds);
    if (!result.ok) {
      if (result.code === 'WINDOW_NOT_FOUND') throw errors.notFound('WINDOW_NOT_FOUND', 'Court window not found.');
      throw new ApiError(409, 'OUTSIDE_WINDOW', { detail: 'Matches are planned inside this window; move them first.', extensions: { matchIds: result.matchIds } });
    }
    const { [windowId]: _released, ...holders } = read.holders;
    return { next: result.ledger, holders, action: 'schedule.window_released', windowId, courtId: window.courtId, description: `Court ${window.courtId} window of ${holder.name} released.` };
  });

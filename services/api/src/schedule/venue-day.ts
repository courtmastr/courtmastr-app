// The venue day as one tournament sees it (spec 03 section 4.1), shared by the venue-day read and every ledger command
// response. Its own slots carry people; every other owner's slot is a busy block with a holder name only, never people
// or a match id.
import type { Schema } from '@courtmastr/api-types';
import { DEFAULT_CHECKIN_TIMEZONE, planConflictsOf, type VenueDayLedger } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { TournamentRecord, VenueRecord } from '../data/repositories';
import { errors } from '../http/problem';
import { listMatchStates } from '../matches/match-list';
import { isFinal, type MatchStateRecord } from '../matches/match-state';
import { loadTournament } from '../matches/support';
import { isPubliclyVisible } from '../realtime/visibility';
import { isValidTimeZone } from '../workspace/common';
import { getOrgProfile } from '../workspace/orgs';
import { personsOfRegistrations } from '../workspace/persons';
import { venueOf } from '../workspace/venues';
import { holderToken, minutesToIso, tournamentOfToken, tournamentToken, venueDayStart, type WindowHolder } from './ledger-store';

/** The competition id of a tournament (`t:`) or league (`l:`) token; null for an external holder or no owner. */
const competitionOfToken = (token: string | undefined): string | null => (token && /^[tl]:/.test(token) ? token.slice(2) : null);

/** One venue-local day on the clock: ledger minutes count from its midnight. */
export interface DayClock {
  readonly day: string;
  /** Venue-local midnight: the origin of ledger minutes. */
  readonly dayStart: Date;
  /** Minutes in the day (1380 to 1500 on a DST change). */
  readonly dayMinutes: number;
}

export interface VenueDayContext extends DayClock {
  readonly tournament: TournamentRecord;
  readonly venueId: string;
}

const nextDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * The venue's timezone, else its org's, else the default. Every view of one ledger (each tournament's, the org's) must
 * turn minutes into the same instants, so it depends on the venue only, never on who reads it.
 */
export const venueTimeZone = async (ctx: RequestContext, venue: VenueRecord | null | undefined): Promise<string> => {
  if (venue?.timezone && isValidTimeZone(venue.timezone)) return venue.timezone;
  const orgZone = venue?.orgId ? (await getOrgProfile(ctx, venue.orgId))?.timezone : undefined;
  return orgZone && isValidTimeZone(orgZone) ? orgZone : DEFAULT_CHECKIN_TIMEZONE;
};

export const dayClock = (day: string, timeZone: string): DayClock => {
  // A day that is not on the calendar (2026-02-31) would roll over onto a real one and its ledger overlap that day's.
  const [y, m, d] = day.split('-').map(Number);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10) !== day) {
    throw errors.badRequest('INVALID_VENUE_DAY', `${day} is not a calendar date (YYYY-MM-DD).`);
  }
  const dayStart = venueDayStart(day, timeZone);
  return { day, dayStart, dayMinutes: Math.round((venueDayStart(nextDay(day), timeZone).getTime() - dayStart.getTime()) / 60_000) };
};

export interface TournamentVenue {
  readonly tournament: TournamentRecord;
  readonly venueId: string;
  readonly timeZone: string;
}

export const tournamentVenue = async (ctx: RequestContext, tournamentId: string): Promise<TournamentVenue> => {
  const tournament = await loadTournament(ctx, tournamentId);
  const venueId = await venueOf(ctx, tournament);
  return { tournament, venueId, timeZone: await venueTimeZone(ctx, await ctx.deps.repos.venues.get(venueId)) };
};

export const venueDayContext = async (ctx: RequestContext, tournamentId: string, day: string): Promise<VenueDayContext> => {
  const { tournament, venueId, timeZone } = await tournamentVenue(ctx, tournamentId);
  return { tournament, venueId, ...dayClock(day, timeZone) };
};

/** The venue-local date (YYYY-MM-DD) of an instant. */
export const dayOfInstant = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

const numberSetting = (settings: Record<string, unknown> | undefined, name: string, fallback: number, min: number): number => {
  const value = settings?.[name];
  return typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback;
};

export const durationMinutes = (settings: Record<string, unknown> | undefined): number => numberSetting(settings, 'matchDurationMinutes', 30, 1);
export const restMinutes = (settings: Record<string, unknown> | undefined): number => numberSetting(settings, 'minRestTimeMinutes', 15, 0);
export const bufferMinutes = (settings: Record<string, unknown> | undefined): number => numberSetting(settings, 'bufferMinutes', 5, 0);

/** Ledger minutes of an instant on the venue day; whole minutes inside the day only. */
const minutesOf = (day: DayClock, iso: string, pointer: string): number => {
  const minutes = (Date.parse(iso) - day.dayStart.getTime()) / 60_000;
  if (!Number.isInteger(minutes)) throw errors.unprocessable('INVALID_TIME', `${pointer} must be a whole minute.`);
  if (minutes < 0 || minutes > day.dayMinutes) throw errors.unprocessable('OUTSIDE_VENUE_DAY', `${pointer} is not on venue day ${day.day}.`);
  return minutes;
};

export const timeRange = (day: DayClock, startAt: string, endAt: string): { start: number; end: number } => {
  const start = minutesOf(day, startAt, 'startAt');
  const end = minutesOf(day, endAt, 'endAt');
  if (end <= start) throw errors.unprocessable('INVALID_TIME_RANGE', 'endAt must be after startAt.');
  return { start, end };
};

/** What holderNamer shows for a holder it may not name. */
export const UNNAMED_HOLDER = 'In use';
const OTHER = UNNAMED_HOLDER;

/**
 * Names holders by their token (spec 03, spec 07 7b): a league window of this tournament's org by its stored holder name,
 * published or not (the org booked and named it); then a publicly visible tournament or league of the same org; else
 * "In use". A slot or window of an unpublished tournament, an outside group, or anything of another org never shows a name.
 */
export const holderNamer = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  tokens: readonly (string | undefined)[],
  holders: Readonly<Record<string, WindowHolder>> = {},
): Promise<(token: string | undefined) => string> => {
  const leagues = Object.values(holders).filter((h) => h.kind === 'league');
  const otherIds = [...new Set([...tokens.map((t) => (t === undefined ? null : competitionOfToken(t))), ...leagues.map((h) => h.id)].filter((t): t is string => t !== null && t !== tournament.id))];
  const others = otherIds.length > 0 ? await ctx.deps.repos.tournaments.getMany(otherIds) : [];
  const sameOrg = new Map(others.filter((t) => t.orgId !== undefined && t.orgId === tournament.orgId).map((t) => [t.id, t]));
  const stored = new Map(leagues.filter((h) => sameOrg.has(h.id)).map((h) => [holderToken(h), h.name]));
  const names = new Map([...sameOrg.values()].filter((t) => isPubliclyVisible(t)).map((t) => [t.id, t.name]));
  return (token) => {
    if (token === undefined) return OTHER;
    if (tournamentOfToken(token) === tournament.id) return tournament.name;
    return stored.get(token) ?? names.get(competitionOfToken(token) ?? '') ?? OTHER;
  };
};

export const venueDayView = async (
  ctx: RequestContext,
  day: VenueDayContext,
  ledger: VenueDayLedger,
  loaded?: readonly MatchStateRecord[],
  holders: Readonly<Record<string, WindowHolder>> = {},
): Promise<Schema<'VenueDay'>> => {
  const { tournament, venueId, dayStart } = day;
  const tournamentId = tournament.id;
  const own = tournamentToken(tournamentId);
  const at = (minutes: number): string => minutesToIso(dayStart, minutes);
  const states = loaded ?? (await listMatchStates(ctx, tournamentId, {}));
  const byId = new Map(states.map((ms) => [ms.apiMatchId, ms]));
  const ownSlots = Object.entries(ledger.slots).filter(([, s]) => s.owner === own);
  const byReg = await personsOfRegistrations(
    ctx,
    tournamentId,
    ownSlots.flatMap(([id]) => [byId.get(id)?.participant1Id, byId.get(id)?.participant2Id]).filter((r): r is string => Boolean(r)),
  );
  const peopleOf = (matchId: string): { personId: string; name: string }[] => {
    const ms = byId.get(matchId);
    const people = [...(byReg.get(ms?.participant1Id ?? '') ?? []), ...(byReg.get(ms?.participant2Id ?? '') ?? [])];
    return [...new Map(people.map((p) => [p.personId, { personId: p.personId, name: p.name }])).values()];
  };

  const nameOfOwner = await holderNamer(ctx, tournament, [...Object.values(ledger.slots).map((s) => s.owner), ...ledger.windows.map((w) => w.holder)], holders);

  const currentPeople = Object.fromEntries(ownSlots.map(([id]) => [id, peopleOf(id).map((p) => p.personId)]));
  const personNames = new Map(ownSlots.flatMap(([id]) => peopleOf(id).map((p) => [p.personId, p.name] as const)));
  const seesOtherEvents = (await ctx.authz.isOrgAdminOrPlatformAdmin()) || (await ctx.authz.satisfies('tournament:organizer'));
  return {
    venueId,
    day: day.day,
    version: ledger.version,
    windows: ledger.windows.map((w) => ({
      id: w.id ?? '',
      courtId: w.courtId,
      holderName: w.holder === own ? tournament.name : nameOfOwner(w.holder),
      own: w.holder === own,
      startAt: at(w.start),
      endAt: at(w.end),
    })),
    slots: ownSlots.map(([matchId, s]) => ({
      matchId,
      categoryId: s.categoryId,
      courtId: s.courtId,
      startAt: at(s.start),
      endAt: at(s.end),
      locked: s.flags.includes('L'),
      published: s.flags.includes('P'),
      people: peopleOf(matchId),
    })),
    busy: Object.values(ledger.slots)
      .filter((s) => s.owner !== own)
      .map((s) => ({ courtId: s.courtId, startAt: at(s.start), endAt: at(s.end), holderName: nameOfOwner(s.owner) })),
    // A copy of this day may lag the ledger by one commit; for this day the ledger alone decides.
    unscheduled: states
      .filter((ms) => !isFinal(ms.status) && !ledger.slots[ms.apiMatchId] && !(ms.plannedStartAt && ms.planDay !== day.day))
      .map((ms) => ms.apiMatchId),
    // Only this tournament's matches report conflicts, at our own slot's court. A clash with another event's slot says a
    // person plays there, so only organizers and admins see it, and never with the other side's match id.
    planConflicts: planConflictsOf(ledger, currentPeople)
      .filter((c) => ledger.slots[c.matchId]?.owner === own && (ledger.slots[c.conflictingMatchId]?.owner === own || seesOtherEvents))
      .map((c) => ({
        matchId: c.matchId,
        personId: c.personId,
        personName: personNames.get(c.personId) ?? '',
        conflictingMatchId: ledger.slots[c.conflictingMatchId]?.owner === own ? c.conflictingMatchId : null,
        courtId: ledger.slots[c.matchId]?.courtId ?? c.courtId,
      })),
  };
};

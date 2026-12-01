// The venue day as one tournament sees it (spec 03 section 4.1), shared by the venue-day read and every ledger command
// response. Its own slots carry people; every other owner's slot is a busy block with a holder name only, never people
// or a match id.
import type { Schema } from '@courtmastr/api-types';
import { planConflictsOf, type VenueDayLedger } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import type { TournamentRecord } from '../data/repositories';
import { listMatchStates } from '../matches/match-list';
import { isFinal, type MatchStateRecord } from '../matches/match-state';
import { loadTournament } from '../matches/support';
import { isPubliclyVisible } from '../realtime/visibility';
import { isValidTimeZone, tournamentTimeZone } from '../workspace/common';
import { personsOfRegistrations } from '../workspace/persons';
import { venueOf } from '../workspace/venues';
import { minutesToIso, tournamentOfToken, tournamentToken, venueDayStart } from './ledger-store';

export interface VenueDayContext {
  readonly tournament: TournamentRecord;
  readonly venueId: string;
  readonly day: string;
  /** Venue-local midnight: the origin of ledger minutes. */
  readonly dayStart: Date;
  /** Minutes in the day (1380 to 1500 on a DST change). */
  readonly dayMinutes: number;
}

const nextDay = (day: string): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);

export const venueDayContext = async (ctx: RequestContext, tournamentId: string, day: string): Promise<VenueDayContext> => {
  const tournament = await loadTournament(ctx, tournamentId);
  const venueId = await venueOf(ctx, tournament);
  const venue = await ctx.deps.repos.venues.get(venueId);
  const timeZone = venue?.timezone && isValidTimeZone(venue.timezone) ? venue.timezone : await tournamentTimeZone(ctx, tournament);
  const dayStart = venueDayStart(day, timeZone);
  const dayMinutes = Math.round((venueDayStart(nextDay(day), timeZone).getTime() - dayStart.getTime()) / 60_000);
  return { tournament, venueId, day, dayStart, dayMinutes };
};

const OTHER = 'In use';

/** Names other holders by their token: only a publicly visible tournament of the same org, resolved now; else "In use". */
export const holderNamer = async (ctx: RequestContext, tournament: TournamentRecord, tokens: readonly (string | undefined)[]): Promise<(token: string | undefined) => string> => {
  const otherIds = [...new Set(tokens.map((token) => tournamentOfToken(token)).filter((t): t is string => t !== null && t !== tournament.id))];
  const others = otherIds.length > 0 ? await ctx.deps.repos.tournaments.getMany(otherIds) : [];
  const names = new Map(others.filter((t) => t.orgId !== undefined && t.orgId === tournament.orgId && isPubliclyVisible(t)).map((t) => [t.id, t.name]));
  return (token) => (tournamentOfToken(token) === tournament.id ? tournament.name : (names.get(tournamentOfToken(token) ?? '') ?? OTHER));
};

export const venueDayView = async (ctx: RequestContext, day: VenueDayContext, ledger: VenueDayLedger, loaded?: readonly MatchStateRecord[]): Promise<Schema<'VenueDay'>> => {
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

  const nameOfOwner = await holderNamer(ctx, tournament, [...Object.values(ledger.slots).map((s) => s.owner), ...ledger.windows.map((w) => w.holder)]);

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

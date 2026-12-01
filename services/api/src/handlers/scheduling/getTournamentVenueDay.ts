// GET /tournaments/{t}/venue-days/{day}: the venue-day ledger as one tournament sees it (spec 03 section 4.1). Its own
// slots carry people; every other owner's slot is a busy block with a holder name only, never people or a match id.
import type { Schema } from '@courtmastr/api-types';
import { planConflictsOf } from '@courtmastr/domain';
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { listMatchStates } from '../../matches/match-list';
import { isFinal } from '../../matches/match-state';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { loadLedger, minutesToIso, tournamentOfToken, tournamentToken, venueDayStart } from '../../schedule/ledger-store';
import { isValidTimeZone, tournamentTimeZone } from '../../workspace/common';
import { isPubliclyVisible } from '../../realtime/visibility';
import { personsOfRegistrations } from '../../workspace/persons';
import { venueOf } from '../../workspace/venues';

const OTHER = 'In use';

export default defineHandler('getTournamentVenueDay', async (ctx) => {
  const { tournamentId, day } = ctx.request.pathParams;
  const tournament = await loadTournament(ctx, tournamentId);
  const venueId = await venueOf(ctx, tournament);
  const venue = await ctx.deps.repos.venues.get(venueId);
  const timeZone = venue?.timezone && isValidTimeZone(venue.timezone) ? venue.timezone : await tournamentTimeZone(ctx, tournament);
  const dayStart = venueDayStart(day, timeZone);
  const { ledger } = await loadLedger(ctx.deps.table, venueId, day);
  const own = tournamentToken(tournamentId);
  const at = (minutes: number): string => minutesToIso(dayStart, minutes);

  const states = await listMatchStates(ctx, tournamentId, {});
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

  // Another holder is named only when it is a published tournament of the same org, resolved now (not stored) so a
  // rename shows at once; anyone else is just "In use".
  const otherIds = [
    ...new Set(
      [...Object.values(ledger.slots).map((s) => s.owner), ...ledger.windows.map((w) => w.holder)]
        .map((token) => tournamentOfToken(token))
        .filter((t): t is string => t !== null && t !== tournamentId),
    ),
  ];
  const others = otherIds.length > 0 ? await ctx.deps.repos.tournaments.getMany(otherIds) : [];
  const names = new Map(others.filter((t) => t.orgId !== undefined && t.orgId === tournament.orgId && isPubliclyVisible(t)).map((t) => [t.id, t.name]));
  const nameOfOwner = (token: string | undefined): string => names.get(tournamentOfToken(token) ?? '') ?? OTHER;

  const currentPeople = Object.fromEntries(ownSlots.map(([id]) => [id, peopleOf(id).map((p) => p.personId)]));
  const personNames = new Map(ownSlots.flatMap(([id]) => peopleOf(id).map((p) => [p.personId, p.name] as const)));
  const seesOtherEvents = (await ctx.authz.isOrgAdminOrPlatformAdmin()) || (await ctx.authz.satisfies('tournament:organizer'));
  const body: Schema<'VenueDay'> = {
    venueId,
    day,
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
    unscheduled: states.filter((ms) => !isFinal(ms.status) && !ms.plannedStartAt && !ledger.slots[ms.apiMatchId]).map((ms) => ms.apiMatchId),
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
  return json(200, body, { etag: etag(ledger.version) });
});

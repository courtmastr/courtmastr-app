// PUT /tournaments/{tournamentId}/venue (spec 03): move the tournament to another venue of its org. Org staff only
// (platform admin, org admin, org organizer): a tournament organizer outside the org must not reach shared courts. Refused with
// VENUE_IN_USE while any court of the current venue holds or has called one of its matches. The switch is one
// transaction, conditioned on the current venue and on every court of it being unchanged, so a match placed on a
// court while switching makes the switch fail instead of stranding the match at the old venue.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { listMatchStates } from '../../matches/match-list';
import { loadTournament } from '../../matches/support';
import { etag } from '../../middleware/conditional';
import { ownedSlotIds, tournamentToken } from '../../schedule/ledger-store';
import { holderOf, loadOrgVenue, venueOf, venueToApi } from '../../workspace/venues';

/** Courts the switch can condition on: 100 transaction items less tournament, use delete, use put, venue check, idempotency. */
const MAX_GUARDED_COURTS = 95;
/** Finished matches keep their planned court as history; only open plans would dangle. */
const DONE = new Set(['completed', 'walkover', 'cancelled']);

export default defineHandler('setTournamentVenue', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const { venueId } = body<Schema<'TournamentVenueSet'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  if (!tournament.orgId) throw errors.unprocessable('ORG_REQUIRED', 'Only a tournament that belongs to an organization can choose a venue.');
  const venue = await loadOrgVenue(ctx, tournament.orgId, venueId);
  const response = json(200, venueToApi(venue), { etag: etag(venue.ver) });
  const current = await venueOf(ctx, tournament);
  if (current === venueId) return response;
  const courts = await ctx.deps.repos.courts.list(current);
  const busy = courts.find((court) => [court.currentMatch, court.onDeck].some((ref) => ref !== undefined && holderOf(ref, court) === tournamentId));
  if (busy) throw errors.conflict('VENUE_IN_USE', `${busy.name} still has a match of this tournament. Finish or release it before changing venue.`);
  // Read before the plans: the switch deletes the use item only if no plan was counted on it since (updateMatchSchedule).
  const use = await ctx.deps.table.get(keys.venueUse(current, tournamentId), { consistent: true });
  const plansRead = typeof use?.plans === 'number' ? use.plans : null;
  const courtIds = new Set(courts.map((c) => c.id));
  const states = await listMatchStates(ctx, tournamentId, {});
  const open = new Set(states.filter((ms) => !DONE.has(ms.status)).map((ms) => ms.apiMatchId));
  const planned =
    states.some((ms) => open.has(ms.apiMatchId) && ms.plannedCourtId !== undefined && courtIds.has(ms.plannedCourtId)) ||
    (await ownedSlotIds(ctx.deps.table, current, tournamentToken(tournamentId))).some((id) => open.has(id));
  if (planned) throw errors.conflict('VENUE_HAS_PLAN', 'Matches are still planned on courts of the current venue. Unschedule them before changing venue.');
  // shortcut: a venue with more courts than one transaction can guard cannot be left; split the switch if that ever happens.
  if (courts.length > MAX_GUARDED_COURTS) throw errors.conflict('VENUE_TOO_LARGE', 'This venue has too many courts to switch away from safely.');
  const changed = (): Error => errors.conflict('STALE_WRITE', 'The courts changed while switching venue. Try again.');
  const tx = transaction(ctx.deps.table)
    .update(keys.tournament(tournamentId), 'SET venueId = :venue, updatedAt = :now, ver = ver + :one', {
      condition: 'venueId = :current',
      values: { ':venue': venueId, ':current': current, ':now': ctx.now.toISOString(), ':one': 1 },
    }, changed)
    .delete(
      keys.venueUse(current, tournamentId),
      plansRead === null ? { condition: 'attribute_not_exists(plans)' } : { condition: 'plans = :plans', values: { ':plans': plansRead } },
      () => errors.conflict('VENUE_HAS_PLAN', 'A match was planned on this venue while switching. Unschedule it before changing venue.'),
    )
    .put({ ...keys.venueUse(venueId, tournamentId), type: 'VenueUse', venueId, tournamentId, holderName: tournament.name, status: 'active' })
    .conditionCheck(keys.venue(venueId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('VENUE_NOT_FOUND', 'Venue not found.'));
  for (const court of courts) tx.conditionCheck(keys.court(current, court.id), { condition: 'ver = :ver', values: { ':ver': court.ver } }, changed);
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});

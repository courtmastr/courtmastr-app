// Venues (slice 3): a venue belongs to an org and owns courts; a tournament names one venue. Transition 3a gives each
// existing tournament its own venue (id = the tournament id, so racing transitions converge) and moves its courts there
// in one transaction, the first time anything reads the tournament's courts.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { CourtCurrentMatch, CourtRecord, TournamentRecord, VenueRecord } from '../data/repositories';
import type { Item } from '../data/table';
import { transaction, TransactionConflictError } from '../data/transaction';
import { errors } from '../http/problem';
import { loadTournament } from '../matches/support';


/** Courts moved per transaction: two items each, plus venue, listing, use, marker and the tournament update (limit 100). */
export const MOVE_BATCH = 45;
const ATTEMPTS = 3;

/** The venue item, the org (or legacy tournament) listing and the use item of a tournament at a venue. */
export const venueItems = (venue: VenueRecord, tournament: Pick<TournamentRecord, 'id' | 'name'>): Item[] => [
  { ...keys.venue(venue.id), type: 'Venue', ...venue },
  {
    ...(venue.orgId ? keys.orgVenue(venue.orgId, venue.id) : keys.tournamentVenue(tournament.id, venue.id)),
    type: 'VenueListing',
    venueId: venue.id,
    name: venue.name,
  },
  { ...keys.venueUse(venue.id, tournament.id), type: 'VenueUse', venueId: venue.id, tournamentId: tournament.id, holderName: tournament.name, status: 'active' },
];

const moveCourts = async (ctx: RequestContext, tournament: TournamentRecord): Promise<void> => {
  const table = ctx.deps.table;
  const legacy = (
    await table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournament.id), ':prefix': keys.courtPrefix },
      ConsistentRead: true,
    })
  ).filter((item) => item.type === 'Court');
  const now = ctx.now.toISOString();
  const venueId = tournament.id;
  const venue: VenueRecord = {
    id: venueId,
    ...(tournament.orgId ? { orgId: tournament.orgId } : {}),
    name: tournament.location?.trim() || `${tournament.name} venue`,
    ...(tournament.timezone ? { timezone: tournament.timezone } : {}),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
  // A venue already there means an earlier batch (or a racing transition) wrote it; the courts left are moved now.
  const venueExists = (await table.get(keys.venue(venueId), { consistent: true })) !== undefined;
  const batches: Item[][] = [];
  for (let i = 0; i < legacy.length; i += MOVE_BATCH) batches.push(legacy.slice(i, i + MOVE_BATCH));
  if (batches.length === 0) batches.push([]);
  for (const [index, batch] of batches.entries()) {
    const tx = transaction(table);
    if (index === 0 && !venueExists) {
      const [venueItem, ...rest] = venueItems(venue, tournament);
      tx.put(venueItem, { condition: 'attribute_not_exists(PK)' });
      for (const item of rest) tx.put(item);
    }
    for (const item of batch) {
      const { PK: _pk, SK: _sk, tournamentId: _t, ...court } = item;
      const courtId = String(court.id);
      tx.put({ ...court, ...keys.court(venueId, courtId), venueId }, { condition: 'attribute_not_exists(PK)' });
      // Conditional on the version read: a floor write racing the move makes the whole move retry.
      tx.delete(keys.legacyCourt(tournament.id, courtId), { condition: 'ver = :ver', values: { ':ver': court.ver } });
    }
    if (index === batches.length - 1) {
      tx.update(keys.tournament(tournament.id), 'SET venueId = :venue', { condition: 'attribute_exists(PK) AND attribute_not_exists(venueId)', values: { ':venue': venueId } });
      tx.put({ ...keys.transition(tournament.id, '3a'), type: 'Transition', name: '3a', doneAt: now, movedCourts: legacy.length });
    }
    await tx.commit();
  }
};

/**
 * The venue of a tournament, running transition 3a first when it has none yet. Every court reader and writer of the
 * API goes through this, so no code path reads courts from the tournament partition after the transition.
 */
export const venueOf = async (ctx: RequestContext, tournamentOrId: TournamentRecord | string): Promise<string> => {
  let tournament = typeof tournamentOrId === 'string' ? await loadTournament(ctx, tournamentOrId) : tournamentOrId;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (tournament.venueId) return tournament.venueId;
    try {
      await moveCourts(ctx, tournament);
    } catch (err) {
      if (!(err instanceof TransactionConflictError)) throw err;
      ctx.logger.info('venue transition retried', { tournamentId: tournament.id, attempt, reasons: err.reasons.join(',') });
    }
    tournament = await loadTournament(ctx, tournament.id);
  }
  if (tournament.venueId) return tournament.venueId;
  throw errors.conflict('STALE_WRITE', 'The courts changed while moving to their venue. Try again.');
};

/** The tournament holding a court ref. Refs written before slice 3 name none; their court is the venue of that tournament (venue id = tournament id). */
export const holderOf = (ref: CourtCurrentMatch, court: CourtRecord): string | null => ref.tournamentId ?? (court.venueId as string | undefined) ?? null;

/** The ref of another tournament on this court (current match first), or null when the court is free or ours. */
export const heldElsewhere = (court: CourtRecord, tournamentId: string): CourtCurrentMatch | null =>
  [court.currentMatch, court.onDeck].find((r): r is CourtCurrentMatch => r !== undefined && (holderOf(r, court) ?? tournamentId) !== tournamentId) ?? null;

export const venueToApi = (venue: VenueRecord): Schema<'Venue'> => ({
  id: venue.id,
  ...(venue.orgId ? { orgId: venue.orgId } : {}),
  name: venue.name,
  timezone: venue.timezone ?? null,
  address: venue.address ?? null,
  version: venue.ver,
  createdAt: venue.createdAt,
  updatedAt: venue.updatedAt,
});

/** A venue of the org in the path; another org's venue is reported as missing so ids do not leak across orgs. */
export const loadOrgVenue = async (ctx: RequestContext, orgId: string, venueId: string): Promise<VenueRecord> => {
  const venue = await ctx.deps.repos.venues.get(venueId);
  if (!venue || venue.orgId !== orgId) throw errors.notFound('VENUE_NOT_FOUND', 'Venue not found.');
  return venue;
};

/**
 * The venue of a tournament for the tournament court routes, which may only change courts the tournament has to
 * itself: its transition venue (id = tournament id) with no other tournament using it. Courts of an org venue, or of
 * a venue shared with another event, are managed through /orgs/{orgId}/venues.
 */
export const soleVenueOf = async (ctx: RequestContext, tournamentOrId: TournamentRecord | string): Promise<string> => {
  const tournament = typeof tournamentOrId === 'string' ? await loadTournament(ctx, tournamentOrId) : tournamentOrId;
  const venueId = await venueOf(ctx, tournament);
  const users = venueId === tournament.id ? await ctx.deps.repos.venues.tournamentIds(venueId) : [];
  if (venueId !== tournament.id || users.some((t) => t !== tournament.id)) {
    throw errors.conflict('VENUE_SHARED', `This tournament plays at an org venue; change its courts with /orgs/{orgId}/venues/${venueId}/courts.`);
  }
  return venueId;
};

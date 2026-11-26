// GET /tournaments: tournaments the caller can manage (AP3 memberships + AP2 per org membership); platform admins
// see all (AP4 per status). Bounded per caller, so it is merged and paginated in memory with an offset cursor.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import type { TournamentRecord, TournamentStatus } from '../../data/repositories';
import { json, pageLimit, queryString, userPrincipal } from '../../handler-support';
import { errors } from '../../http/problem';
import { tournamentToApi } from '../../serializers';

const STATUSES: TournamentStatus[] = ['draft', 'registration', 'active', 'completed', 'cancelled'];

const decodeOffset = (cursor: string | undefined): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0) return parsed.o;
  } catch {
    // fall through
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

export default defineHandler('listTournaments', async (ctx) => {
  const principal = userPrincipal(ctx);
  const { tournaments, memberships } = ctx.deps.repos;
  const offset = decodeOffset(queryString(ctx, 'cursor'));
  const limit = pageLimit(ctx);

  let records: TournamentRecord[] = [];
  if (principal.isPlatformAdmin) {
    records = (await Promise.all(STATUSES.map((s) => tournaments.listByStatus(s)))).flat();
  } else if (principal.userId) {
    const [tournamentMemberships, orgMemberships] = await Promise.all([
      memberships.tournamentsOfUser(principal.userId),
      memberships.orgsOfUser(principal.userId),
    ]);
    const [direct, viaOrgs] = await Promise.all([
      tournaments.getMany(tournamentMemberships.map((m) => m.tournamentId)),
      Promise.all(orgMemberships.map((m) => tournaments.listByOrg(m.orgId))),
    ]);
    records = [...direct, ...viaOrgs.flat()];
  }

  const orgId = queryString(ctx, 'orgId');
  const status = queryString(ctx, 'status');
  const archived = ctx.request.query.archived === true;
  const unique = [...new Map(records.map((t) => [t.id, t])).values()]
    .filter((t) => (orgId ? t.orgId === orgId : true) && (status ? t.status === status : true) && t.archived === archived)
    .sort((a, b) => (a.startDate === b.startDate ? (a.id < b.id ? -1 : 1) : a.startDate < b.startDate ? 1 : -1));

  const page = unique.slice(offset, offset + limit);
  const next = offset + limit < unique.length ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null;
  const result: Schema<'TournamentPage'> = { items: page.map(tournamentToApi), nextCursor: next };
  return json(200, result);
});

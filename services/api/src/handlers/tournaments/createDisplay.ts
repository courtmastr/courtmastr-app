// POST /tournaments/{tournamentId}/displays (organizers): a venue display and its key. The key is in this response and
// nowhere else (the item keeps SHA-256 of its secret; no Idempotency-Key, so no idempotency record stores it).
// Without live scores the active count is conditioned on the free limit in the same transaction (409 DISPLAY_LIMIT).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, callerUserId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { displayLimit, loadOrgEntitled, type Entitled } from '../../realtime/entitlements';
import { cleanText } from '../../workspace/common';
import { displayToApi, newDisplayKey, type DisplayRecord } from '../../workspace/displays';
import { tournamentAudit } from '../../workspace/tournaments';

export default defineHandler('createDisplay', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const label = cleanText(body<Schema<'DisplayCreate'>>(ctx).label, 80);
  if (!label) throw errors.unprocessable('EMPTY_LABEL', 'The display label is empty.');
  const tournament = await ctx.deps.repos.tournaments.get(tournamentId, { consistent: true });
  if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
  const limit = displayLimit(tournament as Entitled, await loadOrgEntitled(ctx.deps, tournament.orgId));
  const id = ctx.deps.ids.next();
  const { key, keyHash } = newDisplayKey(id);
  const display: DisplayRecord = { id, tournamentId, label, keyHash, createdBy: callerUserId(ctx), createdAt: ctx.now.toISOString() };
  const limitReached = (): Error => errors.conflict('DISPLAY_LIMIT', `This tournament already has ${limit} active displays; revoke one or turn on live scores.`);
  await transaction(ctx.deps.table)
    .put({ ...keys.display(tournamentId, id), type: 'Display', ...display }, { condition: 'attribute_not_exists(PK)' })
    .update(
      keys.displayCounter(tournamentId),
      'SET #type = :type ADD active :one',
      limit === null
        ? { names: { '#type': 'type' }, values: { ':type': 'DisplayCounter', ':one': 1 } }
        : { condition: 'attribute_not_exists(active) OR active < :max', names: { '#type': 'type' }, values: { ':type': 'DisplayCounter', ':one': 1, ':max': limit } },
      limitReached,
    )
    .put(tournamentAudit(ctx, tournamentId, { action: 'display_create', entityType: 'display', entityId: id, description: `Created display ${label}` }))
    .commit();
  const result: Schema<'DisplayIssued'> = { display: displayToApi(display), key };
  return json(201, result, { 'cache-control': 'no-store' });
});

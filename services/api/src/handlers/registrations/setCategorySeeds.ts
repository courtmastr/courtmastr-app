// PUT /tournaments/{tournamentId}/categories/{categoryId}/seeds: bulk seed changes before the bracket exists.
// Seeds stay unique within the category; each registration write is conditioned on the version that was read.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { RegistrationRecord } from '../../data/repositories';
import { transaction } from '../../data/transaction';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadCategory } from '../../matches/support';
import { registrationToApi } from '../../views/workspace';
import { hasBracket } from '../../workspace/categories';
import { applyChanges, versionedUpdate } from '../../workspace/common';
import { assertNotLeagueCategory } from '../../workspace/registrations';

const CHUNK = 90;

export default defineHandler('setCategorySeeds', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const { seeds } = body<Schema<'SeedAssignments'>>(ctx);
  const category = await loadCategory(ctx, tournamentId, categoryId);
  assertNotLeagueCategory(category);
  if (hasBracket(category)) throw errors.conflict('BRACKET_EXISTS', 'Seeds cannot change once the bracket exists.');
  const registrations = await ctx.deps.repos.registrations.listByCategory(tournamentId, categoryId);
  const byId = new Map(registrations.map((r) => [r.id, r]));
  const requested = new Map(seeds.map((s) => [s.registrationId, s.seed]));
  if (requested.size !== seeds.length) throw errors.unprocessable('DUPLICATE_REGISTRATION', 'A registration appears more than once.');
  for (const id of requested.keys()) if (!byId.has(id)) throw errors.unprocessable('REGISTRATION_NOT_IN_CATEGORY', `Registration ${id} is not in this category.`);
  const finalSeeds = registrations.map((r) => (requested.has(r.id) ? requested.get(r.id) : r.seed)).filter((s): s is number => typeof s === 'number');
  if (new Set(finalSeeds).size !== finalSeeds.length) throw errors.unprocessable('DUPLICATE_SEED', 'Seeds must be unique within the category.');
  const now = ctx.now.toISOString();
  const updated: RegistrationRecord[] = [];
  const changedRegs = [...requested].filter(([id, seed]) => (byId.get(id)!.seed ?? null) !== seed);
  for (let i = 0; i < changedRegs.length; i += CHUNK) {
    const tx = transaction(ctx.deps.table);
    for (const [id, seed] of changedRegs.slice(i, i + CHUNK)) {
      const current = byId.get(id)!;
      versionedUpdate(tx, keys.registration(tournamentId, id), current.ver, { seed }, now, {
        onConflict: () => errors.conflict('REGISTRATION_CHANGED', 'A registration changed while seeds were saved; reload and retry.'),
      });
      updated.push(applyChanges(current, { seed }, now, current.ver + 1) as unknown as RegistrationRecord);
    }
    await tx.commit();
  }
  const result = [...requested.keys()].map((id) => updated.find((r) => r.id === id) ?? byId.get(id)!);
  return json(200, result.map(registrationToApi));
});

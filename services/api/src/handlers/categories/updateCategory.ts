// PATCH /tournaments/{tournamentId}/categories/{categoryId}: allow-listed fields (CategoryUpdate is closed).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CategoryRecord } from '../../data/repositories';
import { CATEGORY_TYPE_ATTRIBUTE } from '../../data/repositories/workspace';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { etag } from '../../middleware/conditional';
import { categoryToApi } from '../../views/workspace';
import { BRACKET_SHAPE_FIELDS, CATEGORY_UPDATE_FIELDS, categoryNotFound, hasBracket } from '../../workspace/categories';
import { allowListed, mutateItem } from '../../workspace/common';
import { assertNotLeagueCategory } from '../../workspace/registrations';

export default defineHandler('updateCategory', async (ctx) => {
  const { tournamentId, categoryId } = ctx.request.pathParams;
  const changes = allowListed(body<Schema<'CategoryUpdate'>>(ctx), CATEGORY_UPDATE_FIELDS);
  const { response } = await mutateItem<CategoryRecord>(ctx, {
    key: keys.category(tournamentId, categoryId),
    load: () => ctx.deps.repos.categories.get(tournamentId, categoryId),
    notFound: categoryNotFound,
    build: (current) => {
      assertNotLeagueCategory(current);
      if (hasBracket(current)) {
        const frozen = Object.keys(changes).filter((f) => BRACKET_SHAPE_FIELDS.has(f) && (changes as Record<string, unknown>)[f] !== current[f]);
        if (frozen.length > 0) throw errors.conflict('BRACKET_EXISTS', `Delete the bracket before changing ${frozen.join(', ')}.`);
      }
      const min = (changes.minParticipants ?? current.minParticipants) as number | undefined;
      const max = (changes.maxParticipants ?? current.maxParticipants) as number | undefined;
      if (min !== undefined && max !== undefined && min > max) throw errors.unprocessable('INVALID_PARTICIPANT_RANGE', 'minParticipants must not exceed maxParticipants.');
      // `type` is stored as categoryType (the item attribute `type` is the entity type).
      const { type, ...rest } = changes as Record<string, unknown>;
      const stored = type === undefined ? rest : { ...rest, [CATEGORY_TYPE_ATTRIBUTE]: type };
      return { changes: stored, respond: (next) => json(200, categoryToApi({ ...next, type: (type as string | undefined) ?? current.type }), { etag: etag(next.ver) }) };
    },
  });
  return response;
});

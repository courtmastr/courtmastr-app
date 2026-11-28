// POST /tournaments/{t}/tbd-schedule: a placeholder row for a round whose matches do not exist yet.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { body, json, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { actorOf, loadCategory, loadTournament } from '../../matches/support';
import { cleanText } from '../../workspace/common';
import { listTbdEntries, MAX_TBD_ENTRIES, tbdToApi, type TbdEntryRecord } from '../../workspace/tbd-schedule';

export default defineHandler('createTbdScheduleEntry', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'TbdScheduleEntryInput'>>(ctx);
  await loadTournament(ctx, tournamentId);
  await loadCategory(ctx, tournamentId, input.categoryId);
  if ((await listTbdEntries(ctx, tournamentId)).length >= MAX_TBD_ENTRIES) throw errors.conflict('TOO_MANY_TBD_ENTRIES', `A tournament has at most ${MAX_TBD_ENTRIES} TBD rows.`);
  const roundLabel = cleanText(input.roundLabel, 60);
  if (!roundLabel) throw errors.unprocessable('EMPTY_ROUND_LABEL', 'The round label is empty.');
  const court = input.court ? cleanText(input.court, 60) : '';
  const now = ctx.now.toISOString();
  const record: TbdEntryRecord = {
    id: ctx.deps.ids.next(),
    tournamentId,
    categoryId: input.categoryId,
    roundLabel,
    startTime: cleanText(input.startTime, 20),
    endTime: cleanText(input.endTime, 20),
    ...(court ? { court } : {}),
    createdAt: now,
    createdBy: actorOf(ctx).actorId,
    updatedAt: now,
    ver: 1,
  };
  const response = json(201, tbdToApi(record));
  const tx = transaction(ctx.deps.table).put({ ...keys.tbdEntry(tournamentId, record.id), type: 'TbdEntry', ...record }, { condition: 'attribute_not_exists(PK)' });
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});

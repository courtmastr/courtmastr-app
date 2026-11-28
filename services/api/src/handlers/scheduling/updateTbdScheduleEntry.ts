// PATCH /tournaments/{t}/tbd-schedule/{entryId}: label, times and court (null clears the court).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { body, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { allowListed, cleanText, mutateItem } from '../../workspace/common';
import { getTbdEntry, tbdNotFound, tbdToApi, type TbdEntryRecord } from '../../workspace/tbd-schedule';

export default defineHandler('updateTbdScheduleEntry', async (ctx) => {
  const { tournamentId, entryId } = ctx.request.pathParams;
  const changes: Record<string, unknown> = allowListed(body<Schema<'TbdScheduleEntryUpdate'>>(ctx), ['roundLabel', 'startTime', 'endTime', 'court'] as const);
  if (typeof changes.roundLabel === 'string') {
    changes.roundLabel = cleanText(changes.roundLabel, 60);
    if (!changes.roundLabel) throw errors.unprocessable('EMPTY_ROUND_LABEL', 'The round label is empty.');
  }
  for (const field of ['startTime', 'endTime'] as const) if (typeof changes[field] === 'string') changes[field] = cleanText(changes[field] as string, 20);
  if (typeof changes.court === 'string') changes.court = cleanText(changes.court, 60) || null;
  const { response } = await mutateItem<TbdEntryRecord>(ctx, {
    key: keys.tbdEntry(tournamentId, entryId),
    load: () => getTbdEntry(ctx, tournamentId, entryId),
    notFound: tbdNotFound,
    build: () => ({ changes, respond: (next) => json(200, tbdToApi(next)) }),
  });
  return response;
});

// DELETE /tournaments/{t}/tbd-schedule/{entryId}.
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import { transaction } from '../../data/transaction';
import { json } from '../../handler-support';
import { tbdNotFound } from '../../workspace/tbd-schedule';

export default defineHandler('deleteTbdScheduleEntry', async (ctx) => {
  const { tournamentId, entryId } = ctx.request.pathParams;
  await transaction(ctx.deps.table).delete(keys.tbdEntry(tournamentId, entryId), { condition: 'attribute_exists(PK)' }, tbdNotFound).commit();
  return json(204, undefined);
});

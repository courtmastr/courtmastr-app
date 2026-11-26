// GET /tournaments/{tournamentId}/operations/{operationId}: an operation of this tournament (404 for others).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { getOperation, operationToApi } from '../../workspace/operations';

export default defineHandler('getOperation', async (ctx) => {
  const { tournamentId, operationId } = ctx.request.pathParams;
  const op = await getOperation(ctx, operationId);
  if (!op || op.tournamentId !== tournamentId) throw errors.notFound('OPERATION_NOT_FOUND', 'Operation not found.');
  return json(200, operationToApi(op));
});

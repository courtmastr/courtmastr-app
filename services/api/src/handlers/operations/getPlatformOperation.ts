// GET /operations/{operationId}: platform admins, or the operation's creator (self-scoped route: anyone else 404).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { isPlatformAdmin } from '../../workspace/access';
import { getOperation, operationToApi } from '../../workspace/operations';

export default defineHandler('getPlatformOperation', async (ctx) => {
  const op = await getOperation(ctx, ctx.request.pathParams.operationId);
  const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
  if (!op || (!isPlatformAdmin(ctx) && op.createdBy !== userId)) throw errors.notFound('OPERATION_NOT_FOUND', 'Operation not found.');
  return json(200, operationToApi(op));
});

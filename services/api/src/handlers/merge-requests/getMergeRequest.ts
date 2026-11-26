// GET /merge-requests/{mergeRequestId}: platform admins, or the requester (authz resource mergeRequest).
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { mergeRequestToApi, requireMergeRequest } from '../../workspace/merge-requests';

export default defineHandler('getMergeRequest', async (ctx) => json(200, mergeRequestToApi(await requireMergeRequest(ctx, ctx.request.pathParams.mergeRequestId))));

// GET /uploads/{uploadId}: the owner's (or a platform admin's) view of an upload.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { getUploadRecord, uploadToApi } from '../../workspace/uploads';

export default defineHandler('getUpload', async (ctx) => {
  const upload = await getUploadRecord(ctx, ctx.request.pathParams.uploadId);
  if (!upload) throw errors.notFound('UPLOAD_NOT_FOUND', 'Upload not found.');
  return json(200, uploadToApi(ctx, upload));
});

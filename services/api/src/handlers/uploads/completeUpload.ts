// POST /uploads/{uploadId}/complete: re-checks the stored size and magic bytes; a mismatch deletes the object.
import { defineHandler } from '../../context';
import { json } from '../../handler-support';
import { errors } from '../../http/problem';
import { completeUploadRecord, getUploadRecord, uploadToApi } from '../../workspace/uploads';

export default defineHandler('completeUpload', async (ctx) => {
  const upload = await getUploadRecord(ctx, ctx.request.pathParams.uploadId);
  if (!upload) throw errors.notFound('UPLOAD_NOT_FOUND', 'Upload not found.');
  return json(200, uploadToApi(ctx, await completeUploadRecord(ctx, upload)));
});

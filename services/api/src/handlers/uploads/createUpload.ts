// POST /uploads: a presigned S3 PUT (Content-Type and Content-Length signed) scoped by purpose (ADR 4.2).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { body, callerUserId, json } from '../../handler-support';
import { createUploadTicket } from '../../workspace/uploads';

export default defineHandler('createUpload', async (ctx) => {
  const { ticket } = await createUploadTicket(ctx, body<Schema<'UploadRequest'>>(ctx), callerUserId(ctx));
  return json(201, ticket);
});

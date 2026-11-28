// Uploads (ADR 4.2): a presigned S3 PUT whose Content-Type and Content-Length are signed, an UPLOAD#id record owned
// by the caller, and completeUpload, which re-checks the stored size and magic bytes and deletes mismatching objects.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { Item } from '../data/table';
import { transaction } from '../data/transaction';
import { errors } from '../http/problem';
import { canManageTournament, isOrgAdmin } from './access';
import { withoutKeys } from './common';

export type UploadPurpose = Schema<'UploadPurpose'>;

export interface UploadRecord {
  readonly id: string;
  readonly purpose: UploadPurpose;
  readonly ownerId: string;
  readonly orgId?: string;
  readonly tournamentId?: string;
  readonly contentType: string;
  readonly contentLength: number;
  readonly fileName?: string;
  readonly objectKey: string;
  readonly status: 'pending' | 'completed' | 'rejected';
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly completedAt?: string;
}

export const UPLOAD_TTL_SECONDS = 300;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const IMPORT_TYPES = new Set(['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']);
/** Branding images are served through CloudFront; screenshots and imports stay private. */
const PUBLIC_PURPOSES = new Set<UploadPurpose>(['org_logo', 'org_banner', 'org_sponsor_logo', 'tournament_logo', 'tournament_sponsor_logo']);

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

export const publicUrlOf = (ctx: RequestContext, upload: UploadRecord): string | null =>
  PUBLIC_PURPOSES.has(upload.purpose) && upload.status === 'completed' ? `${ctx.deps.config.assetBaseUrl}/${upload.objectKey}` : null;

export const uploadToApi = (ctx: RequestContext, u: UploadRecord): Schema<'Upload'> => ({
  uploadId: u.id,
  purpose: u.purpose,
  status: u.status,
  contentType: u.contentType,
  contentLength: u.contentLength,
  publicUrl: publicUrlOf(ctx, u),
  createdAt: u.createdAt,
});

export const getUploadRecord = async (ctx: RequestContext, uploadId: string): Promise<UploadRecord | null> => {
  const item = await ctx.deps.table.get(keys.upload(uploadId), {
    consistent: true,
  });
  return item ? (withoutKeys(item) as unknown as UploadRecord) : null;
};

/** Checks the purpose's scope and content type rules; returns the object key prefix. */
const scopeOf = async (ctx: RequestContext, input: Schema<'UploadRequest'>, userId: string): Promise<string> => {
  const purpose = input.purpose;
  if (purpose === 'registration_import' ? !IMPORT_TYPES.has(input.contentType) : !IMAGE_TYPES.has(input.contentType)) {
    throw errors.unprocessable('UNSUPPORTED_CONTENT_TYPE', `${input.contentType} is not allowed for ${purpose}.`);
  }
  if (purpose.startsWith('org_')) {
    if (!input.orgId) throw errors.unprocessable('ORG_REQUIRED', 'orgId is required for org uploads.');
    if (!(await ctx.deps.repos.orgs.get(input.orgId))) throw errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
    if (!(await isOrgAdmin(ctx, input.orgId))) throw errors.forbidden('FORBIDDEN', 'Only an admin of the organization may upload its branding.');
    return `branding/orgs/${input.orgId}`;
  }
  if (purpose.startsWith('tournament_') || purpose === 'registration_import') {
    if (!input.tournamentId) throw errors.unprocessable('TOURNAMENT_REQUIRED', 'tournamentId is required for tournament uploads.');
    const tournament = await ctx.deps.repos.tournaments.get(input.tournamentId);
    if (!tournament) throw errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
    if (!(await canManageTournament(ctx, tournament))) throw errors.forbidden('FORBIDDEN', 'Only an organizer of the tournament may upload for it.');
    return purpose === 'registration_import' ? `imports/${input.tournamentId}` : `branding/tournaments/${input.tournamentId}`;
  }
  return `bug-screenshots/${userId}`;
};

export const createUploadTicket = async (
  ctx: RequestContext,
  input: Schema<'UploadRequest'>,
  userId: string,
): Promise<{ record: UploadRecord; ticket: Schema<'UploadTicket'> }> => {
  const prefix = await scopeOf(ctx, input, userId);
  const id = ctx.deps.ids.next();
  const objectKey = `${prefix}/${id}.${EXTENSIONS[input.contentType]}`;
  const presigned = await ctx.deps.objects.presignPut({
    key: objectKey,
    contentType: input.contentType,
    contentLength: input.contentLength,
    expiresInSeconds: UPLOAD_TTL_SECONDS,
  });
  const now = ctx.now.toISOString();
  const expiresAt = new Date(ctx.now.getTime() + UPLOAD_TTL_SECONDS * 1000).toISOString();
  const record: UploadRecord = {
    id,
    purpose: input.purpose,
    ownerId: userId,
    ...(input.orgId && input.purpose.startsWith('org_') ? { orgId: input.orgId } : {}),
    ...(input.tournamentId && !input.purpose.startsWith('org_') && input.purpose !== 'bug_screenshot' ? { tournamentId: input.tournamentId } : {}),
    contentType: input.contentType,
    contentLength: input.contentLength,
    ...(input.fileName ? { fileName: input.fileName } : {}),
    objectKey,
    status: 'pending',
    createdAt: now,
    expiresAt,
  };
  const item: Item = { ...keys.upload(id), type: 'Upload', ...record };
  await transaction(ctx.deps.table).put(item, { condition: 'attribute_not_exists(PK)' }).commit();
  return {
    record,
    ticket: {
      uploadId: id,
      method: 'PUT',
      url: presigned.url,
      headers: presigned.headers,
      expiresAt,
      objectKey,
    },
  };
};

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean => signature.every((b, i) => bytes[offset + i] === b);

/** Magic-byte check of the stored object against the declared content type. */
export const contentMatches = (contentType: string, bytes: Uint8Array): boolean => {
  switch (contentType) {
    case 'image/png':
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case 'image/webp':
      return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8);
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);
    case 'text/csv': {
      if (bytes.includes(0)) return false;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(0, Math.max(0, bytes.length - 3)));
        return true;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
};

const setStatus = async (ctx: RequestContext, upload: UploadRecord, status: 'completed' | 'rejected'): Promise<UploadRecord> => {
  const now = ctx.now.toISOString();
  await transaction(ctx.deps.table)
    .update(
      keys.upload(upload.id),
      'SET #status = :status, completedAt = :now',
      {
        condition: '#status = :pending',
        names: { '#status': 'status' },
        values: { ':status': status, ':now': now, ':pending': 'pending' },
      },
      () => errors.conflict('UPLOAD_CHANGED', 'The upload was completed concurrently.'),
    )
    .commit();
  return { ...upload, status, completedAt: now };
};

export const completeUploadRecord = async (ctx: RequestContext, upload: UploadRecord): Promise<UploadRecord> => {
  if (upload.status === 'completed') return upload;
  if (upload.status === 'rejected') throw errors.conflict('UPLOAD_REJECTED', 'The upload was rejected; request a new one.');
  const stored = await ctx.deps.objects.head(upload.objectKey);
  if (!stored) {
    if (ctx.now.toISOString() > upload.expiresAt) {
      await setStatus(ctx, upload, 'rejected');
      throw errors.conflict('UPLOAD_EXPIRED', 'The upload URL expired before the object was stored.');
    }
    throw errors.conflict('UPLOAD_NOT_RECEIVED', 'The object has not been uploaded yet.');
  }
  const head = await ctx.deps.objects.read(upload.objectKey, 4096);
  const valid = stored.contentLength === upload.contentLength && head !== null && contentMatches(upload.contentType, head);
  if (!valid) {
    await ctx.deps.objects.delete(upload.objectKey);
    await setStatus(ctx, upload, 'rejected');
    throw errors.unprocessable('UPLOAD_REJECTED', 'The stored object does not match the declared type or size, so it was deleted.');
  }
  return setStatus(ctx, upload, 'completed');
};

/**
 * A completed upload usable as an image of `purposes`, scoped to the org or tournament it was requested for.
 * Returns the public URL and the object key.
 */
export const requireImage = async (
  ctx: RequestContext,
  uploadId: string,
  purposes: readonly UploadPurpose[],
  scope: { orgId?: string; tournamentId?: string },
): Promise<{ url: string; key: string }> => {
  const upload = await getUploadRecord(ctx, uploadId);
  if (!upload || upload.status !== 'completed' || !purposes.includes(upload.purpose)) {
    throw errors.unprocessable('UPLOAD_NOT_USABLE', 'The upload is not a completed image upload for this purpose.');
  }
  if ((scope.orgId && upload.orgId !== scope.orgId) || (scope.tournamentId && upload.tournamentId !== scope.tournamentId)) {
    throw errors.unprocessable('UPLOAD_NOT_USABLE', 'The upload belongs to another organization or tournament.');
  }
  const url = publicUrlOf(ctx, upload);
  if (!url) throw errors.unprocessable('UPLOAD_NOT_USABLE', 'The upload is not a public branding image.');
  return { url, key: upload.objectKey };
};

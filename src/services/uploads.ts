// Uploads through the API (ADR-001 E5): POST /uploads returns a presigned PUT, the browser sends the bytes
// straight to storage, and POST /uploads/{id}/complete has the server verify them. Branding images then attach
// to an org or tournament by uploadId, so the client never chooses a storage path or a public URL.
import { api, call, type Schema } from '@/services/api';

export type UploadPurpose = Schema<'UploadPurpose'>;
type UploadContentType = Schema<'UploadRequest'>['contentType'];

export const BRANDING_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;

const IMAGE_TYPES: readonly UploadContentType[] = ['image/png', 'image/jpeg', 'image/webp'];

export const validateBrandingFile = (file: File): string | null => {
  if (!file.type.startsWith('image/')) {
    return 'Branding assets must be image files.';
  }
  if (!IMAGE_TYPES.includes(file.type as UploadContentType)) {
    return 'Branding assets must be PNG, JPEG or WebP images.';
  }
  if (file.size > BRANDING_MAX_FILE_SIZE_BYTES) {
    return 'Branding assets must be 2 MB or smaller.';
  }
  return null;
};

export interface UploadTarget {
  readonly purpose: UploadPurpose;
  readonly orgId?: string;
  readonly tournamentId?: string;
}

export interface CompletedUpload {
  readonly uploadId: string;
  readonly publicUrl: string | null;
}

/** Uploads one file and returns its id (and public URL for branding purposes) once the server accepted it. */
export const uploadFile = async (file: File, target: UploadTarget): Promise<CompletedUpload> => {
  if (target.purpose !== 'registration_import') {
    const validationError = validateBrandingFile(file);
    if (validationError) throw new Error(validationError);
  }
  const ticket = await call(
    api.POST('/uploads', {
      body: {
        purpose: target.purpose,
        orgId: target.orgId,
        tournamentId: target.tournamentId,
        contentType: file.type as UploadContentType,
        contentLength: file.size,
        fileName: file.name.slice(0, 200),
      },
    }),
    { toast: 'Upload failed' },
  );
  const put = await fetch(ticket.url, { method: ticket.method || 'PUT', headers: ticket.headers as Record<string, string>, body: file });
  if (!put.ok) throw new Error(`Upload was rejected by storage (${put.status})`);
  const upload = await call(api.POST('/uploads/{uploadId}/complete', { params: { path: { uploadId: ticket.uploadId } } }), {
    toast: 'Upload verification failed',
  });
  return { uploadId: upload.uploadId, publicUrl: upload.publicUrl ?? null };
};

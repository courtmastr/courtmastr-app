// POST /tournaments/{tournamentId}/registrations/imports: `rows` run synchronously (200 RegistrationImportResult);
// `uploadId` (a completed registration_import CSV of this tournament) runs as an Operation (202 + Location).
// XLSX is refused until a spreadsheet parser is approved as a dependency. A partner key (INT-05) sends rows only;
// mode `upsert` updates registrations already claimed by a row's externalRef.
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { transaction } from '../../data/transaction';
import { body, callerActorId, json } from '../../handler-support';
import { errors } from '../../http/problem';
import { loadTournament } from '../../matches/support';
import { tournamentAudit } from '../../workspace/common';
import { csvRows, importRows, type Row } from '../../workspace/imports';
import { newOperation, operationToApi, saveOperation } from '../../workspace/operations';
import { getUploadRecord } from '../../workspace/uploads';

const MAX_BYTES = 5 * 1024 * 1024;
/** Rows per call for a partner key (ARCH-03): a synchronous call stays well inside the Lambda timeout. */
export const PARTNER_MAX_ROWS = 100;

export default defineHandler('importRegistrations', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'RegistrationImportRequest'>>(ctx);
  const actorId = callerActorId(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  const options = { defaultStatus: input.defaultStatus ?? 'approved', dryRun: input.dryRun === true, actorId, mode: input.mode ?? 'create' } as const;
  const audit = (detail: string, metadata: Record<string, unknown>) =>
    transaction(ctx.deps.table)
      .put(tournamentAudit(ctx, tournamentId, { action: 'registration_import', entityType: 'registration', entityId: tournamentId, description: detail, metadata }))
      .commit();

  if (input.rows) {
    if (ctx.principal.kind === 'partner' && input.rows.length > PARTNER_MAX_ROWS) {
      throw errors.unprocessable('TOO_MANY_ROWS', `A partner key imports at most ${PARTNER_MAX_ROWS} rows per call; split the roster.`);
    }
    const result = await importRows(ctx, tournament, input.rows as unknown as Row[], options);
    if (!options.dryRun) {
      await audit(`Imported ${result.created} registrations, updated ${result.updated ?? 0}`, { created: result.created, updated: result.updated ?? 0, skipped: result.skipped, errors: result.errors.length });
    }
    return json(200, result);
  }

  // Uploads belong to a signed-in user (createUpload is not a partner route), so a partner key sends rows only.
  if (ctx.principal.kind === 'partner') throw errors.unprocessable('ROWS_REQUIRED', 'A partner key imports with rows; uploadId is for signed-in users.');
  const upload = input.uploadId ? await getUploadRecord(ctx, input.uploadId) : null;
  if (!upload || upload.status !== 'completed' || upload.purpose !== 'registration_import' || upload.tournamentId !== tournamentId) {
    throw errors.unprocessable('UPLOAD_NOT_USABLE', 'uploadId must be a completed registration_import upload of this tournament.');
  }
  if (upload.contentType !== 'text/csv') throw errors.unprocessable('XLSX_UNSUPPORTED', 'Spreadsheet imports are not supported yet; upload a CSV.');
  let op = newOperation(ctx, { type: 'registration_import', tournamentId, resourceUrl: `/v1/tournaments/${tournamentId}/registrations`, createdBy: actorId });
  op = await saveOperation(ctx, { ...op, status: 'running' });
  try {
    const bytes = await ctx.deps.objects.read(upload.objectKey, MAX_BYTES);
    if (!bytes) throw errors.unprocessable('UPLOAD_MISSING', 'The uploaded file is gone.');
    const parsed = csvRows(new TextDecoder('utf-8').decode(bytes));
    const result = await importRows(ctx, tournament, parsed.rows, { ...options, rowNumbers: parsed.rowNumbers });
    result.errors.push(...parsed.errors);
    result.errors.sort((a, b) => a.row - b.row);
    if (!options.dryRun) await audit(`Imported ${result.created} registrations from upload ${upload.id}`, { uploadId: upload.id, created: result.created, errors: result.errors.length });
    op = await saveOperation(ctx, { ...op, status: 'succeeded', progress: { done: parsed.rows.length, total: parsed.rows.length + parsed.errors.length }, result: result as unknown as Record<string, unknown> });
  } catch (err) {
    const problem = err instanceof Error && 'status' in err ? { type: 'about:blank', title: 'Import failed', status: Number((err as { status: number }).status), detail: err.message } : { type: 'about:blank', title: 'Import failed', status: 500 };
    op = await saveOperation(ctx, { ...op, status: 'failed', error: problem as Schema<'Problem'> });
  }
  return json(202, operationToApi(op), { location: `/v1/tournaments/${tournamentId}/operations/${op.id}` });
});

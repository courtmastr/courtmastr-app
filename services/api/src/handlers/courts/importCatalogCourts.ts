// POST /tournaments/{tournamentId}/courts/from-catalog (#230): one tournament court per active catalogue court of the
// tournament's org (all, or the listed ones), named like the catalogue court, numbered with its number when free (the
// next free number otherwise) and linked by `catalogCourtId`. Already linked catalogue courts are skipped, so a second
// run adds nothing. All courts are created in one transaction (at most 40, conditioned on the tournament existing).
import type { Schema } from '@courtmastr/api-types';
import { defineHandler } from '../../context';
import { keys } from '../../data/keys';
import type { CourtRecord } from '../../data/repositories';
import { transaction } from '../../data/transaction';
import { body, json, nowIso, withIdempotency } from '../../handler-support';
import { errors } from '../../http/problem';
import { courtToApi } from '../../matches/courts';
import { loadTournament } from '../../matches/support';
import { listCatalogCourts } from '../../workspace/catalog-courts';

type Skipped = Schema<'CatalogCourtImportResult'>['skipped'][number];

export default defineHandler('importCatalogCourts', async (ctx) => {
  const { tournamentId } = ctx.request.pathParams;
  const input = body<Schema<'CatalogCourtImportRequest'>>(ctx);
  const tournament = await loadTournament(ctx, tournamentId);
  if (!tournament.orgId) throw errors.unprocessable('ORG_REQUIRED', 'Catalogue courts need a tournament that belongs to an organization.');
  const catalogue = await listCatalogCourts(ctx, tournament.orgId);
  const byId = new Map(catalogue.map((c) => [c.id, c]));
  const courts = await ctx.deps.repos.courts.list(tournamentId);
  const linked = new Set(courts.map((c) => c.catalogCourtId).filter((id): id is string => typeof id === 'string'));
  const usedNumbers = new Set(courts.map((c) => c.number));
  const skipped: Skipped[] = [];
  const wanted = input.catalogCourtIds ?? catalogue.filter((c) => c.active).map((c) => c.id);
  const now = nowIso(ctx);
  const created: CourtRecord[] = [];
  let next = 1;
  for (const catalogCourtId of wanted) {
    const source = byId.get(catalogCourtId);
    if (!source) {
      skipped.push({ catalogCourtId, reason: 'not_found' });
      continue;
    }
    if (!source.active) {
      skipped.push({ catalogCourtId, reason: 'inactive' });
      continue;
    }
    if (linked.has(catalogCourtId)) {
      skipped.push({ catalogCourtId, reason: 'already_linked' });
      continue;
    }
    let number = typeof source.number === 'number' && !usedNumbers.has(source.number) ? source.number : undefined;
    if (number === undefined) {
      while (usedNumbers.has(next)) next += 1;
      number = next;
    }
    usedNumbers.add(number);
    linked.add(catalogCourtId);
    created.push({ id: ctx.deps.ids.next(), tournamentId, name: source.name, number, status: 'available', catalogCourtId, ver: 1, createdAt: now, updatedAt: now });
  }
  if (created.length > 40) throw errors.unprocessable('TOO_MANY_COURTS', 'At most 40 catalogue courts can be added at once; list the ones to add.');
  const result: Schema<'CatalogCourtImportResult'> = { items: created.map(courtToApi), skipped };
  const response = json(200, result);
  if (created.length === 0) return response;
  const tx = transaction(ctx.deps.table).conditionCheck(keys.tournament(tournamentId), { condition: 'attribute_exists(PK)' });
  for (const court of created) tx.put({ ...keys.court(tournamentId, court.id), type: 'Court', ...court }, { condition: 'attribute_not_exists(PK)' });
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
});

// Org court catalogue (#230): the facility's own courts, which exist before any tournament. A tournament court keeps
// its own name, number and state (court IDs stay per tournament, ARCH-06) and may reference one catalogue court by
// `catalogCourtId`. Catalogue courts live in the org partition (`ORG#o / CCOURT#c`), so the catalogue is one Query.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { CourtRecord, ExternalRefRecord } from '../data/repositories/workspace';
import { errors } from '../http/problem';
import { defined, withoutKeys } from './common';

export interface CatalogCourtRecord {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly number?: number | null;
  readonly active: boolean;
  /** Partner IDs (INT-03), set at create; unique per org and system (`catalog_court` claims). */
  readonly externalRefs?: readonly ExternalRefRecord[];
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const catalogCourtToApi = (court: CatalogCourtRecord): Schema<'CatalogCourt'> =>
  defined({
    id: court.id,
    orgId: court.orgId,
    name: court.name,
    number: court.number ?? null,
    active: court.active,
    externalRefs: court.externalRefs?.length ? [...court.externalRefs] : undefined,
    version: court.ver,
    createdAt: court.createdAt,
    updatedAt: court.updatedAt,
  });

export const getCatalogCourt = async (ctx: RequestContext, orgId: string, catalogCourtId: string): Promise<CatalogCourtRecord | null> => {
  const item = await ctx.deps.table.get(keys.catalogCourt(orgId, catalogCourtId), { consistent: true });
  return item ? (withoutKeys(item) as unknown as CatalogCourtRecord) : null;
};

/** The whole catalogue of an org, by number (unnumbered last), then name and id (CP-152). */
export const listCatalogCourts = async (ctx: RequestContext, orgId: string): Promise<CatalogCourtRecord[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.orgPartition(orgId), ':prefix': keys.catalogCourtPrefix },
    ConsistentRead: true,
  });
  return items
    .map((item) => withoutKeys(item) as unknown as CatalogCourtRecord)
    .sort((a, b) => (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
};

/**
 * The catalogue court a tournament court of `courts` may link to: it must be an active court of the tournament's org
 * (another org's id is simply not found) that no other court of the tournament references.
 */
export const assertLinkableCatalogCourt = async (
  ctx: RequestContext,
  orgId: string | undefined | null,
  catalogCourtId: string,
  courts: readonly CourtRecord[],
  courtId?: string,
): Promise<CatalogCourtRecord> => {
  if (!orgId) throw errors.unprocessable('ORG_REQUIRED', 'Catalogue courts need a tournament that belongs to an organization.');
  const court = await getCatalogCourt(ctx, orgId, catalogCourtId);
  if (!court) throw errors.unprocessable('CATALOG_COURT_NOT_FOUND', 'No court of this organization catalogue has this id.');
  if (!court.active) throw errors.unprocessable('CATALOG_COURT_INACTIVE', 'The catalogue court is deactivated.');
  const linked = courts.find((c) => c.id !== courtId && c.catalogCourtId === catalogCourtId);
  if (linked) throw errors.conflict('CATALOG_COURT_LINKED', `Court ${linked.name} of this tournament already references this catalogue court.`);
  return court;
};

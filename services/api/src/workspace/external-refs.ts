// External IDs (INT-03): a partner system's own ID for a CourtMastr record, unique per (org, entity type, system,
// external id); a court's is unique per tournament instead, since a club's events reuse the same physical courts. Each ref is an ExternalRefClaim item `ORG#o#XREF / <type>#<system>#<externalId>` naming the record.
// A facility maps its resource IDs once on the org court catalogue (`catalog_court`, unique per org, #230).
// Claims are written in the record's own create transaction. A claim whose record was deleted is stale: lookups
// answer 404 for it and a new record may take it over (the overwrite is conditioned on the stale target).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys, type ExternalEntityKey } from '../data/keys';
import type { Item } from '../data/table';
import type { Transaction } from '../data/transaction';
import { errors } from '../http/problem';

export type ExternalRef = Schema<'ExternalRef'>;
export type ExternalEntityType = ExternalEntityKey;

export interface ExternalRefTargetRecord {
  readonly entityType: ExternalEntityType;
  readonly entityId: string;
  readonly tournamentId?: string;
}

interface ClaimItem extends ExternalRefTargetRecord {
  readonly system: string;
  readonly externalId: string;
}

const refTaken = (ref: ExternalRef): Error =>
  errors.conflict('EXTERNAL_REF_TAKEN', `External ID ${ref.system}:${ref.externalId} already names another record in this organization.`);

/** The record already has another ID in this system (a record has at most one ID per system in an org). */
export class RecordRefTaken extends Error {
  constructor(readonly ref: ExternalRef) {
    super(`The record already has another ${ref.system} external ID in this organization.`);
  }
}

const recordRefTaken = (ref: ExternalRef): Error =>
  errors.conflict('RECORD_HAS_EXTERNAL_ID', `The record already has another ${ref.system} external ID in this organization.`);

/** Rejects two refs of one record that share a system (a record has at most one ID per partner system). */
export const assertDistinctSystems = (refs: readonly ExternalRef[] | undefined): void => {
  if (!refs) return;
  const systems = new Set(refs.map((r) => r.system));
  if (systems.size !== refs.length) throw errors.unprocessable('DUPLICATE_EXTERNAL_SYSTEM', 'A record has at most one external ID per system.');
};

/** The claim key: a court claim is scoped by its tournament (ARCH-06); other types are unique per org. */
const claimKey = (orgId: string, entityType: ExternalEntityType, ref: ExternalRef, tournamentId: string | undefined) =>
  keys.externalRef(orgId, entityType, ref.system, ref.externalId, entityType === 'court' ? tournamentId : undefined);

const readClaim = async (ctx: RequestContext, orgId: string, entityType: ExternalEntityType, ref: ExternalRef, tournamentId?: string): Promise<ClaimItem | null> => {
  const item = await ctx.deps.table.get(claimKey(orgId, entityType, ref, tournamentId), { consistent: true });
  return item ? (item as unknown as ClaimItem) : null;
};

/** True while the record a claim of `orgId` names still exists. */
const targetExists = async (ctx: RequestContext, orgId: string, claim: ExternalRefTargetRecord): Promise<boolean> => {
  switch (claim.entityType) {
    case 'catalog_court':
      return (await ctx.deps.table.get(keys.catalogCourt(orgId, claim.entityId), { consistent: true })) !== undefined;
    case 'tournament':
      return (await ctx.deps.repos.tournaments.get(claim.entityId, { consistent: true })) !== null;
    case 'court':
      return claim.tournamentId ? (await ctx.deps.repos.courts.get(claim.tournamentId, claim.entityId)) !== null : false;
    case 'registration':
      return claim.tournamentId ? (await ctx.deps.repos.registrations.get(claim.tournamentId, claim.entityId)) !== null : false;
    case 'player':
      return (await ctx.deps.table.get(keys.globalPlayer(claim.entityId), { consistent: true })) !== undefined;
    default:
      return false;
  }
};

/** The live claim of a ref, or null when there is none or its record was deleted. A court ref needs its tournament. */
export const liveClaim = async (
  ctx: RequestContext,
  orgId: string,
  entityType: ExternalEntityType,
  ref: ExternalRef,
  tournamentId?: string,
): Promise<ExternalRefTargetRecord | null> => {
  const claim = await readClaim(ctx, orgId, entityType, ref, tournamentId);
  if (!claim) return null;
  return (await targetExists(ctx, orgId, claim)) ? { entityType: claim.entityType, entityId: claim.entityId, ...(claim.tournamentId ? { tournamentId: claim.tournamentId } : {}) } : null;
};

/** The live member record of a player ref (member sync, ARCH-07): the player id, or null when there is none. */
export const liveMember = async (ctx: RequestContext, orgId: string, ref: ExternalRef): Promise<string | null> => {
  const claim = await liveClaim(ctx, orgId, 'player', ref);
  if (!claim) return null;
  // A merged player resolves to its survivor, like the member sync does.
  const player = await ctx.deps.table.get(keys.globalPlayer(claim.entityId), { consistent: true });
  return typeof player?.mergedIntoPlayerId === 'string' ? player.mergedIntoPlayerId : claim.entityId;
};

/**
 * Prepares the claim puts for a new record's refs: 409 EXTERNAL_REF_TAKEN when a live record holds one. Returns a
 * decorator that adds the puts to the record's create transaction (a concurrent claim fails that transaction).
 */
export const prepareClaims = async (
  ctx: RequestContext,
  orgId: string,
  target: ExternalRefTargetRecord,
  refs: readonly ExternalRef[] | undefined,
): Promise<(tx: Transaction) => void> => {
  if (!refs || refs.length === 0) return () => undefined;
  assertDistinctSystems(refs);
  const puts: { previous: string | null; ref: ExternalRef }[] = [];
  for (const ref of refs) {
    const existing = await readClaim(ctx, orgId, target.entityType, ref, target.tournamentId);
    if (existing && existing.entityId !== target.entityId && (await targetExists(ctx, orgId, existing))) throw refTaken(ref);
    puts.push({ ref, previous: existing ? existing.entityId : null });
  }
  return (tx) => {
    for (const put of puts) addClaimPut(ctx, tx, orgId, target, put.ref, put.previous);
  };
};

/**
 * Adds one claim put to `tx` for a ref the caller already read: `previous` is the stale claim's entityId, or null
 * when there was no claim. A concurrent claim fails the transaction with 409 EXTERNAL_REF_TAKEN.
 */
export const addClaimPut = (
  ctx: RequestContext,
  tx: Transaction,
  orgId: string,
  target: ExternalRefTargetRecord,
  ref: ExternalRef,
  previous: string | null,
  /** Org-private fields kept on the claim (the member sync stores the facility's view of the member here). */
  extra: Item = {},
  /** `throw-class` lets a caller catch RecordRefTaken and fall back (the member sync creates the member's own player). */
  onRecordTaken: 'problem' | 'throw-class' = 'problem',
): void => {
  const item: Item = {
    ...extra,
    ...claimKey(orgId, target.entityType, ref, target.tournamentId),
    type: 'ExternalRefClaim',
    orgId,
    system: ref.system,
    externalId: ref.externalId,
    entityType: target.entityType,
    entityId: target.entityId,
    ...(target.tournamentId ? { tournamentId: target.tournamentId } : {}),
    claimedAt: ctx.now.toISOString(),
  };
  if (previous === null) tx.put(item, { condition: 'attribute_not_exists(PK)' }, () => refTaken(ref));
  else tx.put(item, { condition: 'entityId = :previous', values: { ':previous': previous } }, () => refTaken(ref));
  // The reverse item: written once per (record, system); a second external ID of the same system fails the transaction.
  tx.put(
    {
      ...keys.externalRefReverse(orgId, target.entityType, target.entityId, ref.system),
      type: 'ExternalRefReverse',
      orgId,
      entityType: target.entityType,
      entityId: target.entityId,
      system: ref.system,
      externalId: ref.externalId,
      ...(target.tournamentId ? { tournamentId: target.tournamentId } : {}),
    },
    { condition: 'attribute_not_exists(PK) OR externalId = :externalId', values: { ':externalId': ref.externalId } },
    () => (onRecordTaken === 'throw-class' ? new RecordRefTaken(ref) : recordRefTaken(ref)),
  );
};

/** API path of a record of `orgId`; none for a player (`/players` is not a partner route, ARCH-08). */
export const hrefOf = (target: ExternalRefTargetRecord, orgId: string): string | undefined => {
  switch (target.entityType) {
    case 'catalog_court':
      return `/v1/orgs/${orgId}/courts/${target.entityId}`;
    case 'tournament':
      return `/v1/tournaments/${target.entityId}`;
    case 'court':
      return `/v1/tournaments/${target.tournamentId}/courts/${target.entityId}`;
    case 'registration':
      return `/v1/tournaments/${target.tournamentId}/registrations/${target.entityId}`;
    default:
      return undefined;
  }
};

/** The API view of a claim or reverse item. */
export const refTargetToApi = (item: Item): Schema<'ExternalRefTarget'> => {
  const target: ExternalRefTargetRecord = {
    entityType: item.entityType as ExternalEntityType,
    entityId: String(item.entityId),
    ...(typeof item.tournamentId === 'string' ? { tournamentId: item.tournamentId } : {}),
  };
  const href = hrefOf(target, String(item.orgId));
  return { entityType: target.entityType, system: String(item.system), externalId: String(item.externalId), entityId: target.entityId, ...(target.tournamentId ? { tournamentId: target.tournamentId } : {}), ...(href ? { href } : {}) };
};

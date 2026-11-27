// The org change feed (ARCH-09): every change to a tournament record a partner can read becomes one OrgEvent item
// `ORG#o#EVT / <at>#<sequence>` with a 30-day TTL, written by this stream consumer (no third Streams reader, ADR-001
// 4.1). The sort key comes from the stream record (its creation time and sequence number), so a redelivered batch
// rewrites the same items. GET /orgs/{orgId}/events reads them with one Query per page.
import type { Item, Table } from '@courtmastr/services-api';
import { TournamentRepository } from '@courtmastr/services-api';
import type { TableChange } from './projector';

/** Item types that become org events, and the entity type partners see. */
export const ORG_EVENT_TYPES: Readonly<Record<string, string>> = {
  Tournament: 'tournament',
  Category: 'category',
  Court: 'court',
  Registration: 'registration',
  MatchState: 'match',
  TbdEntry: 'schedule',
};

export const ORG_EVENT_TTL_SECONDS = 30 * 24 * 3600;

const TOURNAMENT_PK = /^TOURN#([A-Za-z0-9_-]{1,64})(?:#BRKT)?$/;

export interface OrgEventDraft {
  readonly tournamentId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly op: 'created' | 'updated' | 'deleted';
  /** Tournament changes carry their org; other items are mapped through the tournament. */
  readonly orgId?: string;
}

/** The event a change describes, or null when partners have no such record. */
export const orgEventOf = (change: TableChange): OrgEventDraft | null => {
  const image = change.newImage ?? change.oldImage;
  const entityType = ORG_EVENT_TYPES[String(image?.type ?? '')];
  if (!image || !entityType) return null;
  const tournamentId = TOURNAMENT_PK.exec(String(change.keys.PK ?? ''))?.[1];
  if (!tournamentId) return null;
  const entityId = String(image.type === 'MatchState' ? image.apiMatchId : image.type === 'Tournament' ? tournamentId : image.id);
  if (!entityId || entityId === 'undefined') return null;
  const op = !change.oldImage ? 'created' : !change.newImage ? 'deleted' : 'updated';
  const orgId = image.type === 'Tournament' && typeof image.orgId === 'string' ? image.orgId : undefined;
  return { tournamentId, entityType, entityId, op, ...(orgId ? { orgId } : {}) };
};

/** Writes the org events of a batch. Changes of tournaments without an org write nothing. */
export const writeOrgEvents = async (table: Table, changes: readonly TableChange[], now: Date): Promise<number> => {
  const drafts = changes.map((change) => ({ change, draft: orgEventOf(change) })).filter((d): d is { change: TableChange; draft: OrgEventDraft } => d.draft !== null);
  if (drafts.length === 0) return 0;
  const orgOf = new Map<string, string | null>();
  for (const { draft } of drafts) if (draft.orgId) orgOf.set(draft.tournamentId, draft.orgId);
  const tournaments = new TournamentRepository(table);
  for (const { draft } of drafts) {
    if (orgOf.has(draft.tournamentId)) continue;
    orgOf.set(draft.tournamentId, (await tournaments.get(draft.tournamentId))?.orgId ?? null);
  }
  const expiresAt = Math.floor(now.getTime() / 1000) + ORG_EVENT_TTL_SECONDS;
  const puts: { put: Item }[] = [];
  drafts.forEach(({ change, draft }, index) => {
    const orgId = orgOf.get(draft.tournamentId);
    if (!orgId) return;
    const at = change.createdAt ?? now.toISOString();
    // Sequence numbers are unique per shard; the local feed has none, so the batch position stands in.
    const sequence = change.sequenceNumber ?? `${now.getTime()}${String(index).padStart(6, '0')}`;
    puts.push({
      put: {
        PK: `ORG#${orgId}#EVT`,
        SK: `${at}#${sequence.padStart(40, '0')}`,
        type: 'OrgEvent',
        orgId,
        eventType: `${draft.entityType}.${draft.op}`,
        entityType: draft.entityType,
        entityId: draft.entityId,
        tournamentId: draft.tournamentId,
        at,
        expiresAt,
      },
    });
  });
  if (puts.length > 0) await table.batchWrite(puts);
  return puts.length;
};

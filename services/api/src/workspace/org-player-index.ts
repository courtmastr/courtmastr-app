// The org player index (GET /orgs/{orgId}/players): per tournament, the players registered in it, with whether each
// entered (a withdrawn or rejected registration lists the player but is not an entry). One item per tournament,
// `ORG#o#PLAYERS / TOURN#t`, so the org list is one Query instead of two paged reads per tournament. Names only: no
// contact data (SEC-09). The projector rewrites a tournament's item on every rebuild; the handler writes a missing one
// (only if still missing) after reading that tournament live.
import { keys } from '../data/keys';
import { isConditionalCheckFailed, type Item, type Table } from '../data/table';
import type { RegistrationRecord, TournamentPlayerRecord } from '../data/repositories/workspace';

/** One roster player: `k` merges players across tournaments (global identity, else the roster id). */
export interface OrgPlayerIndexEntry {
  readonly k: string;
  readonly id: string;
  readonly f: string;
  readonly l: string;
  /** 1 when the player entered this tournament. */
  readonly e: 0 | 1;
  readonly g?: string;
}

/** Above this the item is not written (DynamoDB's limit is 400 KB) and the handler reads that tournament live. */
export const ORG_PLAYER_INDEX_MAX_BYTES = 350_000;

const NOT_ENTERED = new Set(['withdrawn', 'rejected']);
const playersOf = (regs: readonly Pick<RegistrationRecord, 'playerId' | 'partnerPlayerId'>[]): Set<string> =>
  new Set(regs.flatMap((r) => [r.playerId, r.partnerPlayerId].filter((p): p is string => Boolean(p))));

export const rosterEntries = (
  players: readonly Pick<TournamentPlayerRecord, 'id' | 'firstName' | 'lastName' | 'globalPlayerId'>[],
  registrations: readonly Pick<RegistrationRecord, 'playerId' | 'partnerPlayerId' | 'status'>[],
): OrgPlayerIndexEntry[] => {
  const registered = playersOf(registrations);
  const entered = playersOf(registrations.filter((r) => !NOT_ENTERED.has(r.status)));
  return players
    .filter((p) => registered.has(p.id))
    .map((p) => ({
      k: p.globalPlayerId ? `G#${p.globalPlayerId}` : `T#${p.id}`,
      id: p.globalPlayerId ?? p.id,
      f: p.firstName,
      l: p.lastName,
      e: entered.has(p.id) ? 1 : 0,
      ...(p.globalPlayerId ? { g: p.globalPlayerId } : {}),
    }));
};

/** The index item, or null when it would be too large to store. */
export const orgPlayerIndexItem = (orgId: string, tournamentId: string, entries: readonly OrgPlayerIndexEntry[], builtAt: string): Item | null => {
  const item: Item = { ...keys.orgPlayerIndex(orgId, tournamentId), type: 'OrgPlayerIndex', tournamentId, builtAt, entries };
  return Buffer.byteLength(JSON.stringify(item)) > ORG_PLAYER_INDEX_MAX_BYTES ? null : item;
};

/** Every tournament's entries in the org, by tournament id. */
export const readOrgPlayerIndex = async (table: Table, orgId: string): Promise<Map<string, OrgPlayerIndexEntry[]>> => {
  const items = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
    ExpressionAttributeValues: { ':pk': keys.orgPlayerIndexPartition(orgId), ':sk': 'TOURN#' },
  });
  return new Map(items.map((i) => [String(i.tournamentId), (i.entries as OrgPlayerIndexEntry[] | undefined) ?? []]));
};

/** Projector path: replace the tournament's item (or remove it when too large, so the handler reads live). */
export const writeOrgPlayerIndex = async (table: Table, orgId: string, tournamentId: string, entries: readonly OrgPlayerIndexEntry[], builtAt: string): Promise<void> => {
  const item = orgPlayerIndexItem(orgId, tournamentId, entries, builtAt);
  if (item) await table.put({ Item: item });
  else await table.delete({ Key: keys.orgPlayerIndex(orgId, tournamentId) });
};

/** Handler path: backfill a missing item; never overwrites one the projector wrote meanwhile. */
export const backfillOrgPlayerIndex = async (table: Table, orgId: string, tournamentId: string, entries: readonly OrgPlayerIndexEntry[], builtAt: string): Promise<void> => {
  const item = orgPlayerIndexItem(orgId, tournamentId, entries, builtAt);
  if (!item) return;
  try {
    await table.put({ Item: item, ConditionExpression: 'attribute_not_exists(PK)' });
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
};

// The org player index (GET /orgs/{orgId}/players): per tournament, the players registered in it, with whether each
// entered (a withdrawn or rejected registration lists the player but is not an entry). One item per tournament,
// `ORG#o#PLAYERS / TOURN#t`, so the org list is one Query instead of two paged reads per tournament. Names only: no
// contact data (SEC-09). The projector rewrites a tournament's item on every rebuild, guarded by the rebuild's projection
// generation so an older pass never overwrites a newer roster; the handler writes a missing one (only if still missing)
// after reading that tournament live. A roster too large to store becomes an `oversize` marker, read live each time.
import type { Schema } from '@courtmastr/api-types';
import { keys } from '../data/keys';
import { isConditionalCheckFailed, type Item, type Table } from '../data/table';
import type { Repositories } from '../data/repositories';
import type { RegistrationRecord, TournamentPlayerRecord } from '../data/repositories/workspace';
import { withoutKeys } from './common';
import type { GlobalPlayerRecord } from './global-players';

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

/** Above this the entries are not stored (DynamoDB's limit is 400 KB) and the handler reads that tournament live. */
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

/** Every tournament's entries in the org, by tournament id; null marks a roster too large to store (read it live). */
export const readOrgPlayerIndex = async (table: Table, orgId: string): Promise<Map<string, OrgPlayerIndexEntry[] | null>> => {
  const items = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
    ExpressionAttributeValues: { ':pk': keys.orgPlayerIndexPartition(orgId), ':sk': 'TOURN#' },
  });
  return new Map(items.map((i) => [String(i.tournamentId), i.oversize ? null : ((i.entries as OrgPlayerIndexEntry[] | undefined) ?? [])]));
};

/**
 * Projector path: replace the tournament's item unless a newer rebuild (higher projection generation) already wrote
 * it. A roster too large to store is written as an `oversize` marker. Returns whether this pass wrote.
 */
export const writeOrgPlayerIndex = async (
  table: Table,
  orgId: string,
  tournamentId: string,
  entries: readonly OrgPlayerIndexEntry[],
  builtAt: string,
  generation: number,
): Promise<boolean> => {
  const item = orgPlayerIndexItem(orgId, tournamentId, entries, builtAt)
    ?? { ...keys.orgPlayerIndex(orgId, tournamentId), type: 'OrgPlayerIndex', tournamentId, builtAt, entries: [], oversize: true };
  try {
    await table.put({
      Item: { ...item, generation },
      ConditionExpression: 'attribute_not_exists(#g) OR #g < :g',
      ExpressionAttributeNames: { '#g': 'generation' },
      ExpressionAttributeValues: { ':g': generation },
    });
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false;
    throw err;
  }
};

/**
 * Projector path after a failed write: delete the tournament's item unless a newer rebuild already replaced it, so the
 * API reads that tournament live (and backfills it) instead of serving a stale roster. Returns whether it deleted.
 */
export const invalidateOrgPlayerIndex = async (table: Table, orgId: string, tournamentId: string, generation: number): Promise<boolean> => {
  try {
    await table.delete({
      Key: keys.orgPlayerIndex(orgId, tournamentId),
      ConditionExpression: 'attribute_exists(PK) AND (attribute_not_exists(#g) OR #g < :g)',
      ExpressionAttributeNames: { '#g': 'generation' },
      ExpressionAttributeValues: { ':g': generation },
    });
    return true;
  } catch (err) {
    if (isConditionalCheckFailed(err)) return false;
    throw err;
  }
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

/** What reading an org's rosters needs: the table plus the tournament, roster and registration repositories. */
export interface OrgRosterDeps {
  readonly table: Table;
  readonly repos: Pick<Repositories, 'tournaments' | 'players' | 'registrations'>;
}

/**
 * Every tournament roster of the org: its tournaments and its player index in two parallel queries. A tournament with
 * no index item yet (never rebuilt since the index shipped) is read live and backfilled; an oversize marker stays a
 * live read.
 */
export const readOrgRosters = async (deps: OrgRosterDeps, orgId: string, builtAt: string): Promise<OrgPlayerIndexEntry[][]> => {
  const [tournaments, index] = await Promise.all([deps.repos.tournaments.listByOrg(orgId), readOrgPlayerIndex(deps.table, orgId)]);
  return Promise.all(
    tournaments.map(async (t): Promise<OrgPlayerIndexEntry[]> => {
      const indexed = index.get(t.id);
      if (indexed) return indexed;
      const [players, registrations] = await Promise.all([deps.repos.players.list(t.id), deps.repos.registrations.list(t.id)]);
      const entries = rosterEntries(players, registrations);
      if (indexed === undefined) await backfillOrgPlayerIndex(deps.table, orgId, t.id, entries, builtAt);
      return entries;
    }),
  );
};

/** A merged list row before the global-name overlay. */
export type RosterPlayer = Schema<'PlayerSummary'> & { globalPlayerId?: string; tournamentsEntered: number };

/** Adds rosters into `byKey`: one row per player key, entries summed across tournaments. Returns the touched keys. */
export const mergeRosters = (byKey: Map<string, RosterPlayer>, rosters: readonly (readonly OrgPlayerIndexEntry[])[]): Set<string> => {
  const touched = new Set<string>();
  for (const entries of rosters) {
    for (const e of entries) {
      touched.add(e.k);
      const seen = byKey.get(e.k);
      if (seen) seen.tournamentsEntered += e.e;
      else byKey.set(e.k, { id: e.id, firstName: e.f, lastName: e.l, tournamentsEntered: e.e, ...(e.g ? { globalPlayerId: e.g } : {}) });
    }
  }
  return touched;
};

export const byPlayerName = (a: RosterPlayer, b: RosterPlayer): number =>
  a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName) || a.id.localeCompare(b.id);

/** The rows with their global identity's current name and status, read in BatchGet calls of 100 (consistent). */
export const withGlobalNames = async (table: Table, rows: readonly RosterPlayer[]): Promise<Schema<'PlayerSummary'>[]> => {
  const globalIds = [...new Set(rows.flatMap((p) => (p.globalPlayerId ? [p.globalPlayerId] : [])))];
  const globals = new Map(
    (globalIds.length > 0 ? await table.batchGet(globalIds.map((g) => keys.globalPlayer(g)), { consistent: true }) : [])
      .map((item) => withoutKeys(item) as unknown as GlobalPlayerRecord)
      .map((g) => [g.id, g]),
  );
  return rows.map(({ globalPlayerId, ...summary }): Schema<'PlayerSummary'> => {
    const global = globalPlayerId ? globals.get(globalPlayerId) : undefined;
    return global ? { ...summary, firstName: global.firstName, lastName: global.lastName, identityStatus: global.identityStatus as Schema<'PlayerIdentityStatus'>, isVerified: global.isVerified } : summary;
  });
};

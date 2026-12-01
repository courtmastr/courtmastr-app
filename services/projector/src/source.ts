// What the projector reads (DDB section 8): the tournament partition by allow-listed prefixes only (never PII# or
// PRIVATE#), the bracket partition's MatchState items, the owning org's profile and its tournament list. Every
// record type here is the narrow projection the serializers need; raw items are never spread into a public file.
import {
  fromMatchStateItem,
  keys,
  TournamentRepository,
  type CategoryRecord,
  type CourtRecord,
  type Item,
  type LevelRecord,
  type MatchStateRecord,
  type RegistrationRecord,
  type Table,
  type TournamentPlayerRecord,
  type TournamentRecord,
} from '@courtmastr/services-api';
import type { StandingsRow } from '@courtmastr/domain';

export interface AnnouncementSource {
  readonly id: string;
  readonly text: string;
  readonly order: number;
  readonly isActive: boolean;
}

export interface TbdSource {
  readonly id: string;
  readonly categoryId: string;
  readonly roundLabel: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly court?: string;
  readonly createdAt?: string;
}

export interface OrgSource {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly about?: string | null;
  readonly website?: string | null;
  readonly city?: string | null;
  readonly foundedYear?: number | null;
  readonly socialLinks?: Record<string, string | null> | null;
  readonly logo?: { url: string } | null;
  readonly banner?: { url: string } | null;
  readonly sponsors?: readonly { name: string; logoUrl: string; website?: string; displayOrder: number }[];
  readonly entitlements?: { readonly liveScores?: boolean; readonly freeDisplayLimit?: number };
}

export interface TournamentSource {
  readonly tournament: TournamentRecord;
  readonly org: OrgSource | null;
  /** The org's tournaments (for the org page and lists), the projected one included. */
  readonly orgTournaments: readonly TournamentRecord[];
  readonly categories: readonly CategoryRecord[];
  readonly levels: readonly LevelRecord[];
  readonly courts: readonly CourtRecord[];
  readonly players: readonly TournamentPlayerRecord[];
  readonly registrations: readonly RegistrationRecord[];
  readonly matches: readonly MatchStateRecord[];
  readonly announcements: readonly AnnouncementSource[];
  readonly tbd: readonly TbdSource[];
  /** League sessions (spec 05); only their names, days, states and closed-session snapshots are used (5c table). */
  readonly leagueSessions: readonly LeagueSessionSource[];
}

export interface LeagueSessionSource {
  readonly id: string;
  readonly name: string;
  readonly day: string;
  readonly state: 'open' | 'locked' | 'closed';
  readonly snapshots: readonly (readonly StandingsRow[])[];
}

/** The only prefixes the projector reads (an allow-list; PII# and PRIVATE# are never queried). COURT# is read in the venue partition. */
export const READ_PREFIXES = ['CAT#', 'LEVEL#', 'COURT#', 'PLAYER#', 'REG#', 'ANN#', 'TBD#', 'SESSION#'] as const;

const strip = (item: Item): Item => {
  const { PK: _pk, SK: _sk, GSI1PK: _a, GSI1SK: _b, GSI2PK: _c, GSI2SK: _d, GSI3PK: _e, GSI3SK: _f, type: _type, ...rest } = item;
  return rest;
};

const byPrefix = async (table: Table, pk: string, prefix: string): Promise<Item[]> =>
  table.queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)', ExpressionAttributeValues: { ':pk': pk, ':prefix': prefix }, ConsistentRead: true });

/**
 * Reads everything one tournament's read models need; null when the tournament does not exist. Base-table reads are
 * consistent, so a rebuild triggered by a change sees that change (the org's tournament list is a GSI and cannot be).
 * `beforeOrgReads` runs once the owning org is known and before any org read (the projector takes the org's generation).
 */
export const loadTournamentSource = async (
  table: Table,
  tournamentId: string,
  options: { beforeOrgReads?: (orgId: string) => Promise<void> } = {},
): Promise<TournamentSource | null> => {
  const meta = await table.get(keys.tournament(tournamentId), { consistent: true });
  if (!meta) return null;
  const tournaments = new TournamentRepository(table);
  const tournament = await tournaments.get(tournamentId, { consistent: true });
  if (!tournament) return null;
  if (tournament.orgId) await options.beforeOrgReads?.(tournament.orgId);
  const pk = keys.tournamentPartition(tournamentId);
  const [categories, levels, courts, players, registrations, announcements, tbd, bracketItems, orgItem, orgTournaments, sessions] = await Promise.all([
    byPrefix(table, pk, 'CAT#'),
    byPrefix(table, pk, 'LEVEL#'),
    // Courts live under the venue (slice 3); a tournament transition 3a has not reached yet still has them under itself.
    byPrefix(table, tournament.venueId ? keys.venuePartition(tournament.venueId) : pk, 'COURT#'),
    byPrefix(table, pk, 'PLAYER#'),
    byPrefix(table, pk, 'REG#'),
    byPrefix(table, pk, 'ANN#'),
    byPrefix(table, pk, 'TBD#'),
    byPrefix(table, keys.bracketPartition(tournamentId), 'S#'),
    tournament.orgId ? table.get(keys.org(tournament.orgId), { consistent: true }) : Promise.resolve(undefined),
    tournament.orgId ? tournaments.listByOrg(tournament.orgId) : Promise.resolve([] as TournamentRecord[]),
    tournament.kind === 'league' ? byPrefix(table, pk, 'SESSION#') : Promise.resolve([] as Item[]),
  ]);
  return {
    tournament,
    org: orgItem ? (strip(orgItem) as unknown as OrgSource) : null,
    orgTournaments,
    categories: categories.filter((i) => i.type === 'Category').map((i) => strip(i) as unknown as CategoryRecord),
    levels: levels.filter((i) => i.type === 'Level').map((i) => strip(i) as unknown as LevelRecord),
    courts: courts.filter((i) => i.type === 'Court').map((i) => strip(i) as unknown as CourtRecord),
    players: players.filter((i) => i.type === 'TournamentPlayer').map((i) => strip(i) as unknown as TournamentPlayerRecord),
    registrations: registrations.filter((i) => i.type === 'Registration').map((i) => strip(i) as unknown as RegistrationRecord),
    matches: bracketItems.filter((i) => i.type === 'MatchState').map(fromMatchStateItem),
    announcements: announcements.filter((i) => i.type === 'Announcement').map((i) => strip(i) as unknown as AnnouncementSource),
    tbd: tbd.filter((i) => i.type === 'TbdEntry').map((i) => strip(i) as unknown as TbdSource),
    leagueSessions: sessions
      .filter((i) => i.type === 'LeagueSession')
      .map((i) => ({ id: String(i.id), name: String(i.name), day: String(i.day), state: i.state as LeagueSessionSource['state'], snapshots: (i.snapshots ?? []) as StandingsRow[][] })),
  };
};

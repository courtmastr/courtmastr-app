// Minimal tournament-workspace repositories the bracket and match services need (ADR-001 E6 prerequisites):
// categories, courts, tournament players (public/PII split), registrations (+RegLink) and levels. Epic E5 owns the
// full CRUD surface (updates, deletes, imports, check-in); these cover create, get and list.
import { gsiKeys, keys, type TableKey } from '../keys';
import type { Item, Table } from '../table';
import { transaction, type Transaction } from '../transaction';

type Decorate = (tx: Transaction) => void;

/** A partner system's ID for a record (spec ExternalRef, INT-03). */
export interface ExternalRefRecord {
  readonly system: string;
  readonly externalId: string;
}

/** Payment taken by a partner system (spec RegistrationPayment, INT-05). */
export interface RegistrationPaymentRecord {
  readonly amountMinor?: number;
  readonly currency?: string;
  readonly externalPaymentId?: string;
}

const strip = (record: object): Item => Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
const withoutKeys = (item: Item): Item => {
  const { PK: _pk, SK: _sk, GSI1PK: _g1, GSI1SK: _g1s, GSI2PK: _g2, GSI2SK: _g2s, type: _type, ...rest } = item;
  return rest;
};

const listPrefix = async (table: Table, partition: string, prefix: string): Promise<Item[]> =>
  table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': partition, ':prefix': prefix },
    ConsistentRead: true,
  });

// ---------------------------------------------------------------- categories

export interface CategoryRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly name: string;
  readonly type: string;
  readonly gender: string;
  readonly ageGroup: string;
  readonly format: 'single_elimination' | 'double_elimination' | 'round_robin' | 'pool_to_elimination' | 'league_session';
  /** The league session that owns a `league_session` category (spec 05). */
  readonly leagueSessionId?: string;
  readonly seedingEnabled: boolean;
  readonly status: 'setup' | 'registration' | 'active' | 'completed';
  readonly order?: number;
  readonly scoringOverrideEnabled?: boolean;
  readonly scoringConfig?: Record<string, unknown> | null;
  readonly eliminationScoringEnabled?: boolean;
  readonly eliminationScoringConfig?: Record<string, unknown> | null;
  readonly teamsPerPool?: number | null;
  readonly poolGroupCount?: number | null;
  readonly poolQualifiersPerGroup?: number | null;
  readonly qualifierCount?: number | null;
  readonly qualifierCutMode?: 'global_top_n' | 'pool_first_global' | 'top_n_per_pool' | null;
  readonly poolSeedingMethod?: 'serpentine' | 'random_in_tiers' | 'fully_random' | null;
  readonly stageId?: string | null;
  readonly poolStageId?: string | null;
  readonly eliminationStageId?: string | null;
  readonly poolPhase?: 'pool' | 'elimination' | null;
  readonly poolQualifiedRegistrationIds?: string[];
  readonly poolCompletedAt?: string | null;
  readonly levelingStatus?: 'not_started' | 'configured' | 'generated' | null;
  readonly selectedLevelMode?: 'pool_position' | 'global_bands' | null;
  readonly recommendedLevelMode?: 'pool_position' | 'global_bands' | null;
  readonly levelCount?: number | null;
  readonly levelsVersion?: number | null;
  readonly [extra: string]: unknown;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Fields the bracket service changes on the category (stage pointers, pool phase, leveling state). */
export type CategoryBracketFields = Partial<
  Pick<
    CategoryRecord,
    | 'status'
    | 'stageId'
    | 'poolStageId'
    | 'eliminationStageId'
    | 'poolPhase'
    | 'poolGroupCount'
    | 'poolQualifiersPerGroup'
    | 'poolQualifiedRegistrationIds'
    | 'poolCompletedAt'
    | 'levelingStatus'
    | 'selectedLevelMode'
    | 'recommendedLevelMode'
    | 'levelCount'
    | 'levelsVersion'
  >
>;

/** Category attribute holding the levels lease `{opId, leaseUntil}` while generateLevels batch-writes (DDB 4.2). */
export const LEVELS_LOCK_ATTRIBUTE = 'levelsLock';

/** Condition (on the category item) that no live levels lease is held; bind `:levelsNow` to the caller's clock. */
export const levelsLeaseFree = {
  condition: '(attribute_not_exists(#levelsLock) OR #levelsLock.#levelsUntil < :levelsNow)',
  names: { '#levelsLock': LEVELS_LOCK_ATTRIBUTE, '#levelsUntil': 'leaseUntil' },
} as const;

/**
 * The category's `type` (singles/doubles) is stored as `categoryType`: the item attribute `type` is the entity type
 * ('Category'), and reading the item strips it.
 */
export const CATEGORY_TYPE_ATTRIBUTE = 'categoryType';

export const categoryItem = (record: CategoryRecord): Item => {
  const { type, ...rest } = strip(record) as Record<string, unknown>;
  return { ...rest, [CATEGORY_TYPE_ATTRIBUTE]: type, type: 'Category' };
};

const readCategory = (item: Item): CategoryRecord => {
  const { [CATEGORY_TYPE_ATTRIBUTE]: categoryType, ...rest } = withoutKeys(item);
  return { ...rest, type: categoryType } as unknown as CategoryRecord;
};

export class CategoryRepository {
  constructor(private readonly table: Table) {}

  async get(tournamentId: string, categoryId: string): Promise<CategoryRecord | null> {
    const item = await this.table.get(keys.category(tournamentId, categoryId), { consistent: true });
    return item ? readCategory(item) : null;
  }

  async list(tournamentId: string): Promise<CategoryRecord[]> {
    const items = await listPrefix(this.table, keys.tournamentPartition(tournamentId), keys.categoryPrefix);
    return items
      .map(readCategory)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt));
  }

  async create(record: CategoryRecord, decorate?: Decorate): Promise<void> {
    const tx = transaction(this.table)
      .conditionCheck(keys.tournament(record.tournamentId), { condition: 'attribute_exists(PK)' })
      .put({ ...keys.category(record.tournamentId, record.id), ...categoryItem(record) }, { condition: 'attribute_not_exists(PK)' });
    decorate?.(tx);
    await tx.commit();
  }

  /** Adds the category update to a bracket transaction, conditioned on the version that was read and no live levels lease. */
  updateInTransaction(tx: Transaction, current: CategoryRecord, changes: CategoryBracketFields, now: string, onFail?: () => Error): CategoryRecord {
    const names: Record<string, string> = { '#ver': 'ver', '#updatedAt': 'updatedAt', ...levelsLeaseFree.names };
    const values: Record<string, unknown> = { ':expected': current.ver, ':nextVer': current.ver + 1, ':now': now, ':levelsNow': now };
    const sets = ['#ver = :nextVer', '#updatedAt = :now'];
    const removes: string[] = [];
    Object.entries(changes).forEach(([field, value], index) => {
      if (value === undefined) return;
      names[`#f${index}`] = field;
      if (value === null) removes.push(`#f${index}`);
      else {
        values[`:v${index}`] = value;
        sets.push(`#f${index} = :v${index}`);
      }
    });
    const expression = `SET ${sets.join(', ')}${removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''}`;
    tx.update(keys.category(current.tournamentId, current.id), expression, { condition: `#ver = :expected AND ${levelsLeaseFree.condition}`, names, values }, onFail);
    const next: Record<string, unknown> = { ...current, ...changes, ver: current.ver + 1, updatedAt: now };
    for (const [field, value] of Object.entries(changes)) if (value === null) delete next[field];
    return next as CategoryRecord;
  }
}

// ---------------------------------------------------------------- courts

export interface CourtCurrentMatch {
  readonly scope: string;
  readonly matchId: string;
  readonly bracketMatchId: string;
  /** The tournament whose match this is (slice 3: a venue's courts are shared). Absent on refs written before; see holderOf. */
  readonly tournamentId?: string;
  /** That tournament's name, shown as `heldBy` to the other tournaments at the venue. */
  readonly holderName?: string;
}

/** The match called to the court as next up (Call to Court); it walks on when the current match completes. */
export interface CourtOnDeck extends CourtCurrentMatch {
  readonly calledAt: string;
}

export interface CourtRecord {
  readonly id: string;
  /** The venue that owns the court (slice 3). The tournament of a court view comes from the route, not the item. */
  readonly venueId: string;
  readonly name: string;
  readonly number: number;
  readonly status: 'available' | 'in_use' | 'maintenance';
  readonly currentMatch?: CourtCurrentMatch;
  readonly onDeck?: CourtOnDeck;
  readonly maintenanceReason?: string | null;
  /** Partner IDs (INT-03), set at create. Each has an ExternalRefClaim item. */
  readonly externalRefs?: readonly ExternalRefRecord[];
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Courts of a venue (slice 3). Resolve the venue of a tournament with `venueOf` (workspace/venues.ts). */
export class CourtRepository {
  constructor(private readonly table: Table) {}

  async get(venueId: string, courtId: string): Promise<CourtRecord | null> {
    const item = await this.table.get(keys.court(venueId, courtId), { consistent: true });
    return item ? (withoutKeys(item) as unknown as CourtRecord) : null;
  }

  async list(venueId: string): Promise<CourtRecord[]> {
    const items = await listPrefix(this.table, keys.venuePartition(venueId), keys.courtPrefix);
    return items.map((item) => withoutKeys(item) as unknown as CourtRecord).sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  }

  async create(record: CourtRecord, decorate?: Decorate): Promise<void> {
    const tx = transaction(this.table)
      // courtsVer: a reorder conditions on it, so a court added after the reorder read refuses the reorder (spec 06 6b).
      .update(keys.venue(record.venueId), 'ADD courtsVer :one', { condition: 'attribute_exists(PK)', values: { ':one': 1 } })
      .put({ ...keys.court(record.venueId, record.id), type: 'Court', ...strip(record) }, { condition: 'attribute_not_exists(PK)' });
    decorate?.(tx);
    await tx.commit();
  }
}

// ---------------------------------------------------------------- players

export interface TournamentPlayerRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly skillLevel?: number;
  readonly globalPlayerId?: string | null;
  readonly userId?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TournamentPlayerContact {
  readonly email?: string;
  readonly phone?: string;
}

/** The TournamentPlayer item; a linked global player puts it on the GPLAYER#g roster index (GSI1). */
export const rosterItem = (record: TournamentPlayerRecord): Item => ({
  ...keys.player(record.tournamentId, record.id),
  ...(record.globalPlayerId ? gsiKeys.rosterByGlobalPlayer(record.globalPlayerId, record.tournamentId, record.id) : {}),
  type: 'TournamentPlayer',
  ...strip(record),
});

export class PlayerRepository {
  constructor(private readonly table: Table) {}

  async get(tournamentId: string, playerId: string): Promise<TournamentPlayerRecord | null> {
    const item = await this.table.get(keys.player(tournamentId, playerId), { consistent: true });
    return item ? (withoutKeys(item) as unknown as TournamentPlayerRecord) : null;
  }

  async list(tournamentId: string): Promise<TournamentPlayerRecord[]> {
    const items = await listPrefix(this.table, keys.tournamentPartition(tournamentId), keys.playerPrefix);
    return items.map((item) => withoutKeys(item) as unknown as TournamentPlayerRecord);
  }

  /** Public-safe fields and the PII part (email, phone) are separate items, written together (SEC-09). */
  async create(record: TournamentPlayerRecord, contact: TournamentPlayerContact, decorate?: Decorate): Promise<void> {
    const tx = transaction(this.table)
      .conditionCheck(keys.tournament(record.tournamentId), { condition: 'attribute_exists(PK)' })
      .put(rosterItem(record), { condition: 'attribute_not_exists(PK)' });
    if (contact.email !== undefined || contact.phone !== undefined) {
      tx.put({ ...keys.playerContact(record.tournamentId, record.id), type: 'TournamentPlayerContact', ...strip(contact) });
    }
    decorate?.(tx);
    await tx.commit();
  }
}

// ---------------------------------------------------------------- registrations

export interface RegistrationRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly participantType: 'player' | 'team';
  readonly playerId: string;
  readonly partnerPlayerId?: string;
  readonly teamName?: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'checked_in' | 'no_show';
  readonly seed?: number | null;
  readonly bibNumber?: number | null;
  readonly paymentStatus?: string;
  readonly paymentNote?: string;
  readonly payment?: RegistrationPaymentRecord;
  readonly externalRefs?: readonly ExternalRefRecord[];
  readonly registeredBy: string;
  /** Registered by the player themselves (selfRegister): registeredBy is then the registrant's user id. */
  readonly selfRegistered?: boolean;
  /** A league fixture side (spec 05 decision 5): hidden from registration lists, counts and reports. */
  readonly source?: 'league_fixture';
  readonly registeredAt: string;
  readonly createdAt: string;
  readonly approvedAt?: string;
  readonly approvedBy?: string;
  readonly ver: number;
}

export class RegistrationRepository {
  constructor(private readonly table: Table) {}

  async get(tournamentId: string, registrationId: string): Promise<RegistrationRecord | null> {
    const item = await this.table.get(keys.registration(tournamentId, registrationId), { consistent: true });
    return item ? (withoutKeys(item) as unknown as RegistrationRecord) : null;
  }

  async list(tournamentId: string): Promise<RegistrationRecord[]> {
    const items = await listPrefix(this.table, keys.tournamentPartition(tournamentId), keys.registrationPrefix);
    return items.map((item) => withoutKeys(item) as unknown as RegistrationRecord);
  }

  async listByCategory(tournamentId: string, categoryId: string): Promise<RegistrationRecord[]> {
    return (await this.list(tournamentId)).filter((r) => r.categoryId === categoryId);
  }

  /** The registration, one RegLink per player (AP7) and the sparse pending index (AP8), in one transaction. */
  async create(record: RegistrationRecord, decorate?: Decorate): Promise<void> {
    const t = record.tournamentId;
    const tx = transaction(this.table).put(
      {
        ...keys.registration(t, record.id),
        type: 'Registration',
        ...(record.status === 'pending' ? gsiKeys.registrationPending(record.registeredAt, t, record.id) : {}),
        ...strip(record),
      },
      { condition: 'attribute_not_exists(PK)' },
    );
    for (const playerId of [record.playerId, record.partnerPlayerId].filter((p): p is string => typeof p === 'string')) {
      tx.put({
        ...keys.regLink(t, record.id, playerId),
        ...gsiKeys.regLinkByPlayer(playerId, record.registeredAt, t, record.id),
        type: 'RegLink',
        tournamentId: t,
        registrationId: record.id,
        playerId,
        categoryId: record.categoryId,
      });
    }
    decorate?.(tx);
    await tx.commit();
  }
}

// ---------------------------------------------------------------- levels

export interface LevelRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly name: string;
  readonly order: number;
  readonly eliminationFormat: 'single_elimination' | 'double_elimination' | 'playoff_8';
  readonly participantCount: number;
  readonly stageId?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LevelAssignmentRecord {
  readonly id: string;
  readonly tournamentId: string;
  readonly categoryId: string;
  readonly registrationId: string;
  readonly levelId: string;
  readonly levelName: string;
  readonly sourceMode: 'pool_position' | 'global_bands';
  readonly poolId?: string;
  readonly poolLabel?: string;
  readonly poolRank?: number;
  readonly globalRank?: number;
  readonly levelSeed?: number | null;
  readonly overridden: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LevelConfigRecord {
  readonly mode: 'pool_position' | 'global_bands';
  readonly levelCount: number;
  readonly levelNames: string[];
  readonly recommendedMode?: 'pool_position' | 'global_bands';
  readonly poolMappings?: { poolId: string; rank1LevelId: string; rank2LevelId: string; rank3PlusLevelId: string }[];
  readonly globalBands?: number[];
  readonly createdBy?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class LevelRepository {
  constructor(private readonly table: Table) {}

  async get(tournamentId: string, categoryId: string, levelId: string): Promise<LevelRecord | null> {
    const item = await this.table.get(keys.level(tournamentId, categoryId, levelId), { consistent: true });
    return item ? (withoutKeys(item) as unknown as LevelRecord) : null;
  }

  async list(tournamentId: string, categoryId: string): Promise<LevelRecord[]> {
    const items = await listPrefix(this.table, keys.tournamentPartition(tournamentId), keys.levelPrefix(categoryId));
    return items.map((item) => withoutKeys(item) as unknown as LevelRecord).sort((a, b) => a.order - b.order);
  }

  async assignments(tournamentId: string, categoryId: string): Promise<LevelAssignmentRecord[]> {
    const items = await listPrefix(this.table, keys.tournamentPartition(tournamentId), keys.levelAssignmentPrefix(categoryId));
    return items.map((item) => withoutKeys(item) as unknown as LevelAssignmentRecord);
  }

  async config(tournamentId: string, categoryId: string): Promise<LevelConfigRecord | null> {
    const item = await this.table.get(keys.levelConfig(tournamentId, categoryId), { consistent: true });
    return item ? (withoutKeys(item) as unknown as LevelConfigRecord) : null;
  }

  levelItem(record: LevelRecord): Item {
    return { ...keys.level(record.tournamentId, record.categoryId, record.id), type: 'Level', ...strip(record) };
  }

  assignmentItem(record: LevelAssignmentRecord): Item {
    return { ...keys.levelAssignment(record.tournamentId, record.categoryId, record.registrationId), type: 'LevelAssignment', ...strip(record) };
  }

  configItem(tournamentId: string, categoryId: string, record: LevelConfigRecord): Item {
    return { ...keys.levelConfig(tournamentId, categoryId), type: 'LevelGenConfig', tournamentId, categoryId, ...strip(record) };
  }

  levelKey(record: Pick<LevelRecord, 'tournamentId' | 'categoryId' | 'id'>): TableKey {
    return keys.level(record.tournamentId, record.categoryId, record.id);
  }

  assignmentKey(tournamentId: string, categoryId: string, registrationId: string): TableKey {
    return keys.levelAssignment(tournamentId, categoryId, registrationId);
  }
}

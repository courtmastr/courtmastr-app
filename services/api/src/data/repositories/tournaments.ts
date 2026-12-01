// Tournament META, slug claims and the membership commands that keep META's organizer/owner counters in step.
//
// META carries `organizerCount` and `ownerCount` (server-internal, never serialized). Adding or removing an organizer
// updates them in the same transaction under a `> 1` condition, so "the last organizer / last owner cannot be
// removed" holds even when two removals race (SEC-02).
import { errors } from '../../http/problem';
import { gsiKeys, keys } from '../keys';
import type { Item, Table } from '../table';
import { transaction, type Transaction } from '../transaction';
import { tournamentMemberItem, type TournamentMemberRole, type TournamentMembership } from './memberships';
import { buildUpdate } from './users';

export type TournamentStatus = 'draft' | 'registration' | 'active' | 'completed' | 'cancelled';

export interface TournamentRecord {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly sport?: string | null;
  readonly format: string;
  /** `league` for a league (spec 05); absent means tournament. */
  readonly kind?: 'tournament' | 'league';
  readonly status: TournamentStatus;
  readonly state: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly registrationDeadline?: string;
  readonly location?: string;
  /** IANA timezone of the venue (O17); check-in day keys use it. */
  readonly timezone?: string;
  readonly maxParticipants?: number;
  readonly settings: Record<string, unknown>;
  /** Org-less legacy tournaments (O20) have no orgId; new tournaments always do. */
  readonly orgId: string;
  readonly createdBy: string;
  readonly slug: string;
  readonly archived: boolean;
  readonly archivedAt?: string;
  readonly tournamentLogo?: { url: string; storagePath?: string; uploadedAt?: string } | null;
  readonly sponsors?: TournamentSponsorRecord[];
  readonly publicSnapshot?: { pushedAt: string; pushedBy: string; storageUrl?: string; version?: number } | null;
  /** Stats aggregation claim (COR-12): absent/none, processing, done. Server-internal. */
  readonly statsState?: 'none' | 'processing' | 'done';
  /** Partner IDs (INT-03), set at create. Each has an ExternalRefClaim item. */
  readonly externalRefs?: readonly { readonly system: string; readonly externalId: string }[];
  /** Paid-feature overrides (spec 01); null or absent inherits the org's value. Platform admins write it. */
  readonly entitlements?: { readonly liveScores?: boolean | null; readonly freeDisplayLimit?: number | null };
  /** The venue whose courts the tournament plays on (slice 3); set by transition 3a or setTournamentVenue. */
  readonly venueId?: string;
  readonly organizerCount: number;
  readonly ownerCount: number;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TournamentSponsorRecord {
  readonly id: string;
  readonly name: string;
  readonly logoUrl: string;
  readonly logoPath?: string;
  readonly website?: string;
  readonly displayOrder: number;
}

export type NewTournament = Omit<TournamentRecord, 'archived' | 'organizerCount' | 'ownerCount' | 'ver' | 'updatedAt'>;

/** Fields updateTournament may change (TournamentUpdate); null removes optional fields. */
export const TOURNAMENT_UPDATE_FIELDS = [
  'name',
  'description',
  'sport',
  'format',
  'startDate',
  'endDate',
  'registrationDeadline',
  'location',
  'timezone',
  'maxParticipants',
  'slug',
] as const;
export type TournamentChanges = Partial<Record<(typeof TOURNAMENT_UPDATE_FIELDS)[number], unknown>>;

export interface AuditInput {
  readonly id: string;
  readonly tournamentId: string;
  readonly actorId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly description: string;
  readonly metadata?: Record<string, unknown>;
  readonly now: string;
}

/** An AuditEntry item, written inside the command's transaction (COR-08). */
export const auditItem = (input: AuditInput): Item => ({
  ...keys.auditEntry(input.tournamentId, input.now, input.id),
  type: 'AuditEntry',
  id: input.id,
  tournamentId: input.tournamentId,
  actorId: input.actorId,
  actorRole: input.actorRole,
  action: input.action,
  entityType: input.entityType,
  entityId: input.entityId,
  description: input.description,
  ...(input.metadata ? { metadata: input.metadata } : {}),
  createdAt: input.now,
});

/** Audit entries outside a tournament: org membership changes (ORG#o#LOG) and platform administration (PLATFORM#LOG). */
export type ScopedAuditInput = Omit<AuditInput, 'tournamentId'>;

const scopedAudit = (key: { PK: string; SK: string }, scope: Record<string, string>, input: ScopedAuditInput): Item => ({
  ...key,
  type: 'AuditEntry',
  id: input.id,
  ...scope,
  actorId: input.actorId,
  actorRole: input.actorRole,
  action: input.action,
  entityType: input.entityType,
  entityId: input.entityId,
  description: input.description,
  ...(input.metadata ? { metadata: input.metadata } : {}),
  createdAt: input.now,
});

export const orgAuditItem = (orgId: string, input: ScopedAuditInput): Item => scopedAudit(keys.orgAuditEntry(orgId, input.now, input.id), { orgId }, input);
export const platformAuditItem = (input: ScopedAuditInput): Item => scopedAudit(keys.platformAuditEntry(input.now, input.id), { scope: 'platform' }, input);

const toTournament = (item: Item): TournamentRecord => ({
  id: item.id as string,
  name: item.name as string,
  description: item.description as string | undefined,
  sport: item.sport as string | null | undefined,
  format: item.format as string,
  ...(item.kind === 'league' ? { kind: 'league' as const } : {}),
  status: item.status as TournamentStatus,
  state: item.state as string,
  startDate: item.startDate as string,
  endDate: item.endDate as string,
  registrationDeadline: item.registrationDeadline as string | undefined,
  location: item.location as string | undefined,
  timezone: item.timezone as string | undefined,
  maxParticipants: item.maxParticipants as number | undefined,
  settings: (item.settings as Record<string, unknown> | undefined) ?? {},
  orgId: item.orgId as string,
  createdBy: item.createdBy as string,
  slug: item.slug as string,
  archived: item.archived === true,
  archivedAt: item.archivedAt as string | undefined,
  tournamentLogo: item.tournamentLogo as TournamentRecord['tournamentLogo'],
  sponsors: item.sponsors as TournamentSponsorRecord[] | undefined,
  publicSnapshot: item.publicSnapshot as TournamentRecord['publicSnapshot'],
  statsState: item.statsState as TournamentRecord['statsState'],
  externalRefs: item.externalRefs as TournamentRecord['externalRefs'],
  entitlements: item.entitlements as TournamentRecord['entitlements'],
  ...(typeof item.venueId === 'string' ? { venueId: item.venueId } : {}),
  organizerCount: (item.organizerCount as number | undefined) ?? 0,
  ownerCount: (item.ownerCount as number | undefined) ?? 0,
  ver: item.ver as number,
  createdAt: item.createdAt as string,
  updatedAt: item.updatedAt as string,
});

export const tournamentIndexKeys = (t: { id: string; orgId?: string; status: string; startDate: string }): Item => ({
  // Org-less legacy tournaments (O20) carry no ORG# index keys.
  ...(t.orgId ? gsiKeys.tournamentByOrg(t.orgId, t.startDate, t.id) : {}),
  ...gsiKeys.tournamentByStatus(t.status, t.startDate, t.id),
});
const indexKeys = tournamentIndexKeys;

type Decorate = (tx: Transaction) => void;

/** The META record a create writes: the creator is the only organizer and owner. */
export const newTournamentRecord = (input: NewTournament): TournamentRecord => ({
  ...input,
  archived: false,
  organizerCount: 1,
  ownerCount: 1,
  ver: 1,
  updatedAt: input.createdAt,
});

export class TournamentRepository {
  constructor(private readonly table: Table) {}

  async get(tournamentId: string, options: { consistent?: boolean } = {}): Promise<TournamentRecord | null> {
    const item = await this.table.get(keys.tournament(tournamentId), options);
    return item ? toTournament(item) : null;
  }

  async getMany(tournamentIds: readonly string[]): Promise<TournamentRecord[]> {
    if (tournamentIds.length === 0) return [];
    return (await this.table.batchGet(tournamentIds.map((t) => keys.tournament(t)))).map(toTournament);
  }

  /** AP2: an org's tournaments, newest start date first. */
  async listByOrg(orgId: string): Promise<TournamentRecord[]> {
    const items = await this.table.queryAll({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': gsiKeys.orgPartition(orgId), ':prefix': 'TOURN#' },
      ScanIndexForward: false,
    });
    return items.map(toTournament);
  }

  /** AP4: tournaments by status (platform admin listing). */
  async listByStatus(status: TournamentStatus): Promise<TournamentRecord[]> {
    const items = await this.table.queryAll({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': gsiKeys.tournamentStatusPartition(status) },
      ScanIndexForward: false,
    });
    return items.map(toTournament);
  }

  /**
   * One transaction: org exists, META, slug claim, and the creator's owner membership (ADR-001 4.4, DDB section 1).
   * `decorate` lets the caller add items (the idempotency record) to the same commit. `owner: false` writes no
   * membership: a tournament created with a partner API key has no user to own it and is managed by the org's
   * admins and organizers through their org role (INT-02).
   */
  async create(record: TournamentRecord, decorate?: Decorate, options: { owner?: boolean } = {}): Promise<TournamentRecord> {
    const input = record;
    const tx = transaction(this.table)
      .conditionCheck(keys.org(input.orgId), { condition: 'attribute_exists(PK)' }, () =>
        errors.unprocessable('ORG_NOT_FOUND', 'The org does not exist.'),
      )
      .put({ ...keys.tournament(input.id), ...indexKeys(input), type: 'Tournament', ...stripUndefined(record) }, { condition: 'attribute_not_exists(PK)' }, () =>
        errors.conflict('TOURNAMENT_EXISTS', 'A tournament with this id already exists.'),
      )
      .put({ ...keys.tournamentSlug(input.slug), type: 'SlugClaim', tournamentId: input.id, createdAt: input.createdAt }, { condition: 'attribute_not_exists(PK)' }, () =>
        errors.conflict('SLUG_TAKEN', 'The slug is already used by another tournament.'),
      );
    if (options.owner !== false) {
      tx.put(
        tournamentMemberItem({ tournamentId: input.id, userId: input.createdBy, role: 'organizer', isOwner: true, addedBy: input.createdBy, now: input.createdAt }),
        { condition: 'attribute_not_exists(PK)' },
      );
    }
    decorate?.(tx);
    await tx.commit();
    return record;
  }

  /**
   * Applies allow-listed changes conditioned on the version that was read (`current.ver`). Slug changes move the
   * claim in the same transaction; start-date and status changes keep the GSI keys in step.
   */
  async update(current: TournamentRecord, changes: TournamentChanges, now: string): Promise<TournamentRecord> {
    const allowed: Record<string, unknown> = {};
    for (const field of TOURNAMENT_UPDATE_FIELDS) if (changes[field] !== undefined) allowed[field] = changes[field];
    const next = { ...current, ...allowed, ver: current.ver + 1, updatedAt: now } as TournamentRecord;
    const startDateChanged = allowed.startDate !== undefined && allowed.startDate !== current.startDate;
    const derived: Record<string, unknown> = { updatedAt: now, ver: next.ver };
    if (startDateChanged) Object.assign(derived, indexKeys(next));
    const update = buildUpdate(allowed, derived);

    const tx = transaction(this.table).update(
      keys.tournament(current.id),
      update.expression,
      { condition: '#ver = :expectedVer', names: { ...update.names, '#ver': 'ver' }, values: { ...update.values, ':expectedVer': current.ver } },
      () => errors.preconditionFailed('The tournament changed since it was read.'),
    );
    const newSlug = allowed.slug as string | undefined;
    if (newSlug && newSlug !== current.slug) {
      tx.put({ ...keys.tournamentSlug(newSlug), type: 'SlugClaim', tournamentId: current.id, createdAt: now }, { condition: 'attribute_not_exists(PK)' }, () =>
        errors.conflict('SLUG_TAKEN', 'The slug is already used by another tournament.'),
      );
      tx.delete(keys.tournamentSlug(current.slug), { condition: 'tournamentId = :t', values: { ':t': current.id } });
    }
    await tx.commit();
    const cleaned: Record<string, unknown> = { ...next };
    for (const [field, value] of Object.entries(allowed)) if (value === null) delete cleaned[field];
    return cleaned as unknown as TournamentRecord;
  }

  async addMember(
    input: { tournamentId: string; userId: string; role: TournamentMemberRole; addedBy: string; now: string },
    audit: AuditInput,
    decorate?: Decorate,
  ): Promise<Item> {
    const member = tournamentMemberItem({ ...input, isOwner: false });
    const tx = transaction(this.table);
    const notFound = (): Error => errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.');
    if (input.role === 'organizer') {
      tx.update(keys.tournament(input.tournamentId), 'ADD #oc :one', { condition: 'attribute_exists(PK)', names: { '#oc': 'organizerCount' }, values: { ':one': 1 } }, notFound);
    } else {
      tx.conditionCheck(keys.tournament(input.tournamentId), { condition: 'attribute_exists(PK)' }, notFound);
    }
    tx.conditionCheck(keys.user(input.userId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('USER_NOT_FOUND', 'No user with this id.'));
    tx.put(member, { condition: 'attribute_not_exists(PK)' }, () => errors.conflict('MEMBER_EXISTS', 'The user is already a member of this tournament.'));
    tx.put(auditItem(audit));
    decorate?.(tx);
    await tx.commit();
    return member;
  }

  /**
   * updateTournamentMember: role and/or owner flag, conditioned on the membership that was read. META's organizer
   * and owner counters move in the same transaction; a change that would leave no organizer or no owner is a 409.
   */
  async changeMember(
    current: TournamentMembership,
    next: { role: TournamentMemberRole; isOwner: boolean },
    now: string,
    audit: AuditInput,
    decorate?: Decorate,
  ): Promise<TournamentMembership> {
    const isOwner = next.role === 'organizer' && next.isOwner;
    const organizerDelta = (next.role === 'organizer' ? 1 : 0) - (current.role === 'organizer' ? 1 : 0);
    const ownerDelta = (isOwner ? 1 : 0) - (current.isOwner ? 1 : 0);
    const tx = transaction(this.table).update(
      keys.tournamentMember(current.tournamentId, current.userId),
      'SET #role = :role, isOwner = :owner, updatedAt = :now ADD ver :one',
      {
        condition: '#role = :currentRole AND isOwner = :currentOwner',
        names: { '#role': 'role' },
        values: { ':role': next.role, ':owner': isOwner, ':now': now, ':one': 1, ':currentRole': current.role, ':currentOwner': current.isOwner },
      },
      () => errors.conflict('MEMBER_CHANGED', 'The membership changed concurrently; reload and retry.'),
    );
    if (organizerDelta !== 0 || ownerDelta !== 0) {
      const adds: string[] = [];
      const conditions = ['attribute_exists(PK)'];
      const names: Record<string, string> = {};
      const values: Record<string, unknown> = {};
      if (organizerDelta !== 0) {
        adds.push('#oc :oc');
        names['#oc'] = 'organizerCount';
        values[':oc'] = organizerDelta;
        if (organizerDelta < 0) conditions.push('#oc > :one');
      }
      if (ownerDelta !== 0) {
        adds.push('#ow :ow');
        names['#ow'] = 'ownerCount';
        values[':ow'] = ownerDelta;
        if (ownerDelta < 0) conditions.push('#ow > :one');
      }
      if (organizerDelta < 0 || ownerDelta < 0) values[':one'] = 1;
      tx.update(keys.tournament(current.tournamentId), `ADD ${adds.join(', ')}`, { condition: conditions.join(' AND '), names, values }, () =>
        ownerDelta < 0
          ? errors.conflict('LAST_OWNER', 'The last owner of a tournament cannot be demoted. Make another organizer an owner first.')
          : errors.conflict('LAST_ORGANIZER', 'The last organizer of a tournament cannot be demoted.'),
      );
    }
    tx.put(auditItem(audit));
    decorate?.(tx);
    await tx.commit();
    return { ...current, role: next.role, isOwner, ver: current.ver + 1 };
  }

  async removeMember(
    input: { tournamentId: string; userId: string; role: TournamentMemberRole; isOwner: boolean },
    audit: AuditInput,
    decorate?: Decorate,
  ): Promise<void> {
    const tx = transaction(this.table).delete(
      keys.tournamentMember(input.tournamentId, input.userId),
      { condition: '#role = :role AND isOwner = :owner', names: { '#role': 'role' }, values: { ':role': input.role, ':owner': input.isOwner } },
      () => errors.conflict('MEMBER_CHANGED', 'The membership changed concurrently; reload and retry.'),
    );
    if (input.role === 'organizer') {
      const condition = input.isOwner ? '#oc > :one AND #ow > :one' : '#oc > :one';
      const update = input.isOwner ? 'ADD #oc :minus, #ow :minus' : 'ADD #oc :minus';
      tx.update(
        keys.tournament(input.tournamentId),
        update,
        { condition, names: input.isOwner ? { '#oc': 'organizerCount', '#ow': 'ownerCount' } : { '#oc': 'organizerCount' }, values: { ':one': 1, ':minus': -1 } },
        () =>
          input.isOwner
            ? errors.conflict('LAST_OWNER', 'The last owner (or last organizer) of a tournament cannot be removed. Transfer ownership first.')
            : errors.conflict('LAST_ORGANIZER', 'The last organizer of a tournament cannot be removed.'),
      );
    }
    tx.put(auditItem(audit));
    decorate?.(tx);
    await tx.commit();
  }
}

const stripUndefined = (record: object): Item => Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));

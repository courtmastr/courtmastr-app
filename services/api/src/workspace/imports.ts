// Registration imports (E5): rows resolve their category by id or name, find or create roster players (and global
// identities when an email is given), skip rows already registered, and create registrations with a server-chosen
// status (pending or approved, never checked_in, SEC-12). CSV uploads are parsed with a small RFC 4180 reader.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import type { CategoryRecord, RegistrationRecord, TournamentPlayerRecord } from '../data/repositories';
import type { TournamentRecord } from '../data/repositories/tournaments';
import { keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { ApiError, errors } from '../http/problem';
import { normalizeEmailAddress, searchText, versionedUpdate } from './common';
import { liveClaim, liveMember, prepareClaims } from './external-refs';
import { createUnclaimedGlobalPlayer, findOrCreateGlobalPlayer } from './global-players';
import { tournamentContacts } from './tournament-players';

/** RegistrationImportRow (the generated type loses its fields to the anyOf category requirement). */
export interface Row {
  readonly categoryId?: string;
  readonly categoryName?: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly email?: string;
  readonly phone?: string;
  readonly skillLevel?: number;
  readonly partnerFirstName?: string;
  readonly partnerLastName?: string;
  readonly partnerEmail?: string;
  readonly teamName?: string;
  readonly seed?: number;
  readonly paymentStatus?: Schema<'PaymentStatus'>;
  readonly payment?: Schema<'RegistrationPayment'>;
  readonly externalRef?: Schema<'ExternalRef'>;
  /** The member sync's ID of the player and partner (ARCH-07): the registration uses that member's player. */
  readonly player?: { readonly externalRef: Schema<'ExternalRef'> };
  readonly partner?: { readonly externalRef: Schema<'ExternalRef'> };
  /** Mode upsert: `withdrawn` withdraws the claimed registration (a cancelled booking). */
  readonly status?: 'withdrawn';
}
type Result = Schema<'RegistrationImportResult'>;

export const MAX_IMPORT_ROWS = 1000;

interface Roster {
  readonly players: TournamentPlayerRecord[];
  readonly emails: Map<string, string>;
}

const findPlayer = (roster: Roster, first: string, last: string, email?: string): TournamentPlayerRecord | undefined => {
  if (email) {
    const byEmail = roster.emails.get(normalizeEmailAddress(email));
    if (byEmail) return roster.players.find((p) => p.id === byEmail);
  }
  return roster.players.find((p) => searchText(p.firstName) === searchText(first) && searchText(p.lastName) === searchText(last) && !email);
};

export const importRows = async (
  ctx: RequestContext,
  tournament: TournamentRecord,
  rows: readonly Row[],
  options: {
    defaultStatus: 'pending' | 'approved';
    dryRun: boolean;
    actorId: string;
    rowNumbers?: readonly number[];
    /** upsert: a row whose externalRef names a registration updates it (INT-05). */
    mode?: 'create' | 'upsert';
  },
): Promise<Result> => {
  const categories = await ctx.deps.repos.categories.list(tournament.id);
  const byName = new Map(categories.map((c) => [searchText(c.name), c]));
  const byId = new Map(categories.map((c) => [c.id, c]));
  const contacts = await tournamentContacts(ctx, tournament.id);
  const roster: Roster = {
    players: await ctx.deps.repos.players.list(tournament.id),
    emails: new Map([...contacts].filter(([, c]) => c.email).map(([playerId, c]) => [c.email as string, playerId])),
  };
  const registrations = await ctx.deps.repos.registrations.list(tournament.id);
  const result: Result = { dryRun: options.dryRun, created: 0, updated: 0, skipped: 0, playersCreated: 0, playersLinked: 0, registrationIds: [], errors: [], results: [] };
  type RowStatus = 'created' | 'updated' | 'skipped' | 'failed';
  const seenRefs = new Set<string>();

  const ensurePlayer = async (
    first: string,
    last: string,
    email: string | undefined,
    phone: string | undefined,
    skillLevel: number | undefined,
    memberPlayerId?: string,
  ): Promise<string> => {
    // A member ref names the global player directly; the roster player linked to it is reused.
    const existing = memberPlayerId ? roster.players.find((p) => p.globalPlayerId === memberPlayerId) : findPlayer(roster, first, last, email);
    if (existing) return existing.id;
    const now = ctx.now.toISOString();
    let globalPlayerId: string | null = memberPlayerId ?? null;
    if (!memberPlayerId && email && !options.dryRun) {
      globalPlayerId = (await findOrCreateGlobalPlayer(ctx, { firstName: first, lastName: last, email, phone, skillLevel }, options.actorId)).player.id;
      result.playersLinked = (result.playersLinked ?? 0) + 1;
    } else if (!memberPlayerId && !options.dryRun) {
      // Every roster entry is a person (slice 2a): no email, so an unclaimed global player.
      globalPlayerId = (await createUnclaimedGlobalPlayer(ctx, { firstName: first, lastName: last, phone, skillLevel, ...(tournament.orgId ? { sourceOrgId: tournament.orgId } : {}) }, options.actorId, () => undefined)).id;
    }
    const record: TournamentPlayerRecord = {
      id: ctx.deps.ids.next(),
      tournamentId: tournament.id,
      firstName: first,
      lastName: last,
      ...(skillLevel !== undefined ? { skillLevel } : {}),
      globalPlayerId,
      userId: null,
      createdAt: now,
      updatedAt: now,
    };
    if (!options.dryRun) await ctx.deps.repos.players.create(record, { ...(email ? { email: normalizeEmailAddress(email) } : {}), ...(phone ? { phone } : {}) });
    roster.players.push(record);
    if (email) roster.emails.set(normalizeEmailAddress(email), record.id);
    result.playersCreated = (result.playersCreated ?? 0) + 1;
    return record.id;
  };

  for (const [index, row] of rows.entries()) {
    const rowNumber = options.rowNumbers?.[index] ?? index + 1;
    const ref = row.externalRef;
    const note = (status: RowStatus, registrationId?: string, code?: string): void =>
      void result.results!.push({ row: rowNumber, status, ...(registrationId ? { registrationId } : {}), ...(ref ? { externalId: ref.externalId } : {}), ...(code ? { code } : {}) });
    const fail = (code: string, detail: string): void => {
      result.errors.push({ row: rowNumber, code, detail });
      note('failed', undefined, code);
    };
    if (row.status !== undefined && (options.mode !== 'upsert' || !ref)) {
      fail('STATUS_NEEDS_UPSERT', 'status is accepted only in mode upsert, on a row with an externalRef.');
      continue;
    }
    if (ref) {
      if (!tournament.orgId) {
        fail('ORG_REQUIRED', 'External IDs need a tournament that belongs to an organization.');
        continue;
      }
      const seenKey = `${ref.system}#${ref.externalId}`;
      if (seenRefs.has(seenKey)) {
        fail('DUPLICATE_ROW', 'The import already has a row with this externalRef.');
        continue;
      }
      seenRefs.add(seenKey);
      const claim = await liveClaim(ctx, tournament.orgId, 'registration', ref);
      if (claim) {
        const existing = claim.tournamentId === tournament.id ? registrations.find((r) => r.id === claim.entityId) : undefined;
        if (!existing) {
          fail('EXTERNAL_REF_TAKEN', `External ID ${ref.system}:${ref.externalId} names a registration of another tournament.`);
          continue;
        }
        if (options.mode !== 'upsert') {
          fail('EXTERNAL_REF_TAKEN', `External ID ${ref.system}:${ref.externalId} already names registration ${existing.id}; use mode upsert to update it.`);
          continue;
        }
        try {
          if (await upsertRegistration(ctx, existing, row, options.dryRun)) {
            result.updated = (result.updated ?? 0) + 1;
            note('updated', existing.id);
          } else {
            result.skipped += 1;
            note('skipped', existing.id);
          }
        } catch (err) {
          if (!(err instanceof ApiError)) throw err;
          fail(err.code, err.detail ?? err.message);
        }
        continue;
      }
      if (row.status === 'withdrawn') {
        // Nothing to withdraw: the facility cancelled a booking CourtMastr never had.
        result.skipped += 1;
        note('skipped');
        continue;
      }
    }
    const category: CategoryRecord | undefined = row.categoryId ? byId.get(row.categoryId) : row.categoryName ? byName.get(searchText(row.categoryName)) : undefined;
    if (!category || category.format === 'league_session') {
      fail('CATEGORY_NOT_FOUND', `No category ${row.categoryId ?? row.categoryName ?? ''}.`);
      continue;
    }
    const doubles = category.type !== 'singles';
    const hasPartner = Boolean(row.partnerFirstName && row.partnerLastName);
    if (doubles && !hasPartner) {
      fail('PARTNER_REQUIRED', `${category.name} needs a partner.`);
      continue;
    }
    if (!doubles && hasPartner) {
      fail('PARTNER_NOT_ALLOWED', `${category.name} is a singles category.`);
      continue;
    }
    let memberIds: { player?: string; partner?: string } = {};
    if (row.player || row.partner) {
      if (!tournament.orgId) {
        fail('ORG_REQUIRED', 'Member refs need a tournament that belongs to an organization.');
        continue;
      }
      const player = row.player ? await liveMember(ctx, tournament.orgId, row.player.externalRef) : undefined;
      const partner = row.partner ? await liveMember(ctx, tournament.orgId, row.partner.externalRef) : undefined;
      if (player === null || partner === null) {
        fail('MEMBER_NOT_FOUND', 'The member sync has no member with this externalRef; sync the member first.');
        continue;
      }
      memberIds = { ...(player ? { player } : {}), ...(partner ? { partner } : {}) };
    }
    const playerId = await ensurePlayer(row.firstName.trim(), row.lastName.trim(), row.email, row.phone, row.skillLevel, memberIds.player);
    const partnerId = hasPartner ? await ensurePlayer(row.partnerFirstName!.trim(), row.partnerLastName!.trim(), row.partnerEmail, undefined, undefined, memberIds.partner) : undefined;
    if (partnerId === playerId) {
      fail('SAME_PLAYER', 'A player cannot partner themselves.');
      continue;
    }
    // QA-03: the partner counts too, so a person never lands in two live entries of one category.
    const entered = [playerId, partnerId].filter((p): p is string => typeof p === 'string');
    const duplicate = registrations.some(
      (r) => r.categoryId === category.id && r.status !== 'withdrawn' && r.status !== 'rejected' && [r.playerId, r.partnerPlayerId].some((p) => typeof p === 'string' && entered.includes(p)),
    );
    if (duplicate) {
      // A re-sync of a roster first imported without IDs: the ref attaches to the registration already there.
      const match = registrations.find(
        (r) => r.categoryId === category.id && r.status !== 'withdrawn' && r.status !== 'rejected' && [r.playerId, r.partnerPlayerId].includes(playerId),
      );
      if (ref && match && options.mode === 'upsert' && !match.externalRefs?.some((r) => r.system === ref.system)) {
        if (!options.dryRun) await attachRef(ctx, tournament.orgId, match, ref);
        await upsertRegistration(ctx, match, row, options.dryRun);
        result.updated = (result.updated ?? 0) + 1;
        note('updated', match.id);
        continue;
      }
      result.skipped += 1;
      note('skipped', match?.id);
      continue;
    }
    const now = ctx.now.toISOString();
    const record: RegistrationRecord = {
      id: ctx.deps.ids.next(),
      tournamentId: tournament.id,
      categoryId: category.id,
      participantType: doubles ? 'team' : 'player',
      playerId,
      ...(partnerId ? { partnerPlayerId: partnerId } : {}),
      ...(row.teamName ? { teamName: row.teamName } : {}),
      status: options.defaultStatus,
      ...(row.seed !== undefined ? { seed: row.seed } : {}),
      paymentStatus: row.paymentStatus ?? 'unpaid',
      ...(row.payment ? { payment: row.payment } : {}),
      ...(ref ? { externalRefs: [ref] } : {}),
      registeredBy: options.actorId,
      registeredAt: now,
      createdAt: now,
      ...(options.defaultStatus === 'approved' ? { approvedAt: now, approvedBy: options.actorId } : {}),
      ver: 1,
    };
    if (!options.dryRun) {
      const claims = ref ? await prepareClaims(ctx, tournament.orgId, { entityType: 'registration', entityId: record.id, tournamentId: tournament.id }, [ref]) : undefined;
      await ctx.deps.repos.registrations.create(record, claims);
    }
    registrations.push(record);
    result.created += 1;
    result.registrationIds!.push(record.id);
    note('created', options.dryRun ? undefined : record.id);
  }
  if (options.dryRun) result.registrationIds = [];
  return result;
};

/** Statuses a sync may withdraw from (the withdraw route's rule). */
const WITHDRAWABLE = new Set(['pending', 'approved', 'no_show']);

/**
 * Upsert of a claimed registration: team name, payment fields, and `status: withdrawn` (ARCH-07). False when nothing
 * changes; 409 INVALID_REGISTRATION_STATUS for a registration that can no longer be withdrawn.
 */
const upsertRegistration = async (ctx: RequestContext, current: RegistrationRecord, row: Row, dryRun: boolean): Promise<boolean> => {
  const changes: Record<string, unknown> = {};
  const extra: { extraCondition?: string; extraNames?: Record<string, string>; extraValues?: Record<string, unknown> } = {};
  if (row.status === 'withdrawn' && current.status !== 'withdrawn') {
    if (!WITHDRAWABLE.has(current.status)) throw errors.conflict('INVALID_REGISTRATION_STATUS', `A ${current.status} registration cannot be moved to withdrawn.`);
    changes.status = 'withdrawn';
    if (current.status === 'pending') Object.assign(changes, { GSI2PK: null, GSI2SK: null });
    Object.assign(extra, { extraCondition: '#status = :fromStatus', extraNames: { '#status': 'status' }, extraValues: { ':fromStatus': current.status } });
  }
  if (row.teamName !== undefined && row.teamName !== current.teamName) changes.teamName = row.teamName;
  if (row.paymentStatus !== undefined && row.paymentStatus !== current.paymentStatus) changes.paymentStatus = row.paymentStatus;
  if (row.payment !== undefined && JSON.stringify(row.payment) !== JSON.stringify(current.payment ?? null)) changes.payment = row.payment;
  if (Object.keys(changes).length === 0) return false;
  if (!dryRun) {
    const tx = transaction(ctx.deps.table);
    versionedUpdate(tx, keys.registration(current.tournamentId, current.id), current.ver, changes, ctx.now.toISOString(), {
      ...extra,
      onConflict: () => errors.conflict('VERSION_CONFLICT', 'The registration changed during the import; retry.'),
    });
    await tx.commit();
    const { GSI2PK: _pk, GSI2SK: _sk, ...recordChanges } = changes;
    Object.assign(current, recordChanges, { ver: current.ver + 1 });
  }
  return true;
};

/** Attaches a ref to a registration that was imported without one (claim + externalRefs, one transaction). */
const attachRef = async (ctx: RequestContext, orgId: string, current: RegistrationRecord, ref: Schema<'ExternalRef'>): Promise<void> => {
  const claims = await prepareClaims(ctx, orgId, { entityType: 'registration', entityId: current.id, tournamentId: current.tournamentId }, [ref]);
  const externalRefs = [...(current.externalRefs ?? []), ref];
  const tx = transaction(ctx.deps.table);
  versionedUpdate(tx, keys.registration(current.tournamentId, current.id), current.ver, { externalRefs }, ctx.now.toISOString());
  claims(tx);
  await tx.commit();
  Object.assign(current, { externalRefs, ver: current.ver + 1 });
};

// ------------------------------------------------------------------ CSV

/** RFC 4180: quoted fields, doubled quotes, CRLF or LF line ends. */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
};

const COLUMNS: Record<string, keyof Row> = Object.fromEntries(
  (['categoryId', 'categoryName', 'firstName', 'lastName', 'email', 'phone', 'skillLevel', 'partnerFirstName', 'partnerLastName', 'partnerEmail', 'teamName', 'seed', 'paymentStatus'] as const).map(
    (field) => [field.toLowerCase(), field],
  ),
);
const NUMERIC = new Set<keyof Row>(['skillLevel', 'seed']);
const PAYMENT = new Set(['unpaid', 'paid', 'partial', 'refunded']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** CSV text to import rows; invalid cells become row errors instead of failing the whole file. */
export const csvRows = (text: string): { rows: Row[]; rowNumbers: number[]; errors: Result['errors'] } => {
  const table = parseCsv(text.replace(/^\uFEFF/, ''));
  if (table.length === 0) throw errors.unprocessable('EMPTY_IMPORT', 'The file has no rows.');
  const header = table[0].map((h) => COLUMNS[h.trim().toLowerCase().replace(/[\s_-]+/g, '')]);
  if (!header.includes('firstName') || !header.includes('lastName')) throw errors.unprocessable('IMPORT_COLUMNS', 'The header needs firstName and lastName columns.');
  if (table.length - 1 > MAX_IMPORT_ROWS) throw errors.unprocessable('IMPORT_TOO_LARGE', `At most ${MAX_IMPORT_ROWS} rows per import.`);
  const rows: Row[] = [];
  const rowNumbers: number[] = [];
  const rowErrors: Result['errors'] = [];
  table.slice(1).forEach((cells, index) => {
    const row: Record<string, unknown> = {};
    header.forEach((field, column) => {
      const value = (cells[column] ?? '').trim();
      if (!field || value === '') return;
      row[field] = NUMERIC.has(field) ? Number(value) : value.slice(0, 120);
    });
    const bad =
      !row.firstName || !row.lastName
        ? 'firstName and lastName are required'
        : (row.email && !EMAIL.test(String(row.email))) || (row.partnerEmail && !EMAIL.test(String(row.partnerEmail)))
          ? 'invalid email'
          : [...NUMERIC].some((f) => row[f] !== undefined && (!Number.isInteger(row[f]) || (row[f] as number) < 1))
            ? 'invalid number'
            : row.paymentStatus && !PAYMENT.has(String(row.paymentStatus))
              ? 'invalid paymentStatus'
              : !row.categoryId && !row.categoryName
                ? 'categoryId or categoryName is required'
                : null;
    if (bad) rowErrors.push({ row: index + 1, code: 'INVALID_ROW', detail: bad });
    else {
      rows.push(row as unknown as Row);
      rowNumbers.push(index + 1);
    }
  });
  return { rows, rowNumbers, errors: rowErrors };
};

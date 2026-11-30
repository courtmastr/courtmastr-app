// Global players (DDB section 1): GPLAYER#p PROFILE (public-safe, projected to the GSI3 directory with an INCLUDE
// projection of names and identity flags only), PII#CONTACT (email, phone: owner and platform admin only, SEC-09)
// and the server-only EMAIL#<normalized>/CLAIM uniqueness item, written with attribute_not_exists (SEC-10).
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { directoryLetter, directoryText, gsiKeys, isClaimableEmail, keys } from '../data/keys';
import type { Item } from '../data/table';
import { transaction, type Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import { defined, normalizeEmailAddress, withoutKeys } from './common';

export interface GlobalPlayerRecord {
  readonly id: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly skillLevel?: number | null;
  readonly userId?: string | null;
  readonly isActive: boolean;
  readonly isVerified: boolean;
  readonly identityStatus: 'active' | 'merged' | 'pending_merge';
  readonly mergedIntoPlayerId?: string | null;
  /** The normalized email the EMAIL# claim points at (server-internal; contact reads use PII#CONTACT). */
  readonly emailClaim?: string;
  readonly createdBy: string;
  /** The org whose member sync created the player (INT-05); only that org's sync may change the names. */
  readonly sourceOrgId?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GlobalPlayerContact {
  readonly email?: string;
  readonly phone?: string;
}

export interface PlayerStatsTotals {
  wins: number;
  losses: number;
  gamesPlayed: number;
  tournamentsPlayed: number;
}

export const emptyTotals = (): PlayerStatsTotals => ({
  wins: 0,
  losses: 0,
  gamesPlayed: 0,
  tournamentsPlayed: 0,
});

/** PROFILE item; merged players leave the directory (no GSI3 keys). */
export const profileItem = (record: GlobalPlayerRecord): Item => ({
  ...keys.globalPlayer(record.id),
  ...(record.identityStatus === 'merged' ? {} : gsiKeys.playerDirectory(record.lastName, record.firstName, record.id)),
  type: 'GlobalPlayer',
  ...defined(record),
});

export const getGlobalPlayer = async (ctx: RequestContext, playerId: string): Promise<GlobalPlayerRecord | null> => {
  const item = await ctx.deps.table.get(keys.globalPlayer(playerId), {
    consistent: true,
  });
  return item ? (withoutKeys(item) as unknown as GlobalPlayerRecord) : null;
};

export const requireGlobalPlayer = async (ctx: RequestContext, playerId: string): Promise<GlobalPlayerRecord> => {
  const player = await getGlobalPlayer(ctx, playerId);
  if (!player) throw errors.notFound('PLAYER_NOT_FOUND', 'Player not found.');
  return player;
};

export const getGlobalContact = async (ctx: RequestContext, playerId: string): Promise<GlobalPlayerContact> => {
  const item = await ctx.deps.table.get(keys.globalPlayerContact(playerId), {
    consistent: true,
  });
  return item
    ? {
        ...(typeof item.email === 'string' ? { email: item.email } : {}),
        ...(typeof item.phone === 'string' ? { phone: item.phone } : {}),
      }
    : {};
};

export const getStatsItem = async (ctx: RequestContext, playerId: string): Promise<Item | undefined> =>
  ctx.deps.table.get(keys.globalPlayerStats(playerId), { consistent: true });

export const statsOf = (item: Item | undefined): Schema<'GlobalPlayerStats'> => {
  const stats = (item?.stats ?? {
    overall: emptyTotals(),
  }) as Schema<'GlobalPlayerStats'>;
  return stats;
};

/** The public-safe identity (never contact data, SEC-09). */
export const globalPlayerToApi = (p: GlobalPlayerRecord, statsItem?: Item): Schema<'GlobalPlayer'> => ({
  id: p.id,
  firstName: p.firstName,
  lastName: p.lastName,
  skillLevel: p.skillLevel ?? null,
  userId: p.userId ?? null,
  isActive: p.isActive,
  isVerified: p.isVerified,
  identityStatus: p.identityStatus,
  mergedIntoPlayerId: p.mergedIntoPlayerId ?? null,
  stats: statsOf(statsItem),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

export const summaryToApi = (item: Item): Schema<'PlayerSummary'> => ({
  id: String(item.id ?? String(item.PK).slice('GPLAYER#'.length)),
  firstName: String(item.firstName ?? ''),
  lastName: String(item.lastName ?? ''),
  ...(typeof item.identityStatus === 'string' ? { identityStatus: item.identityStatus as Schema<'PlayerIdentityStatus'> } : {}),
  ...(typeof item.isVerified === 'boolean' ? { isVerified: item.isVerified } : {}),
});

class EmailClaimLost extends Error {}

export const emailTaken = (): Error => errors.conflict('EMAIL_ALREADY_CLAIMED', 'Another player already uses this email.');

/** Puts the EMAIL# claim for `playerId` (fails when another player holds it). */
export const claimEmail = (tx: Transaction, normalized: string, playerId: string, now: string): void => {
  tx.put(
    {
      ...keys.emailClaim(normalized),
      type: 'EmailClaim',
      playerId,
      claimedAt: now,
    },
    {
      condition: 'attribute_not_exists(PK) OR playerId = :playerId',
      values: { ':playerId': playerId },
    },
    emailTaken,
  );
};

export const releaseEmail = (tx: Transaction, normalized: string, playerId: string): void => {
  tx.delete(keys.emailClaim(normalized), { condition: 'playerId = :playerId', values: { ':playerId': playerId } }, emailTaken);
};

/** The normalized email when it can be an EMAIL# claim key; 422 INVALID_EMAIL otherwise (never a KeyPartError 500). */
export const claimableEmail = (email: string): string => {
  const normalized = normalizeEmailAddress(email);
  if (!isClaimableEmail(normalized)) throw errors.unprocessable('INVALID_EMAIL', 'The email is not a valid address (at most 64 characters before the @).');
  return normalized;
};

export const playerIdByEmail = async (ctx: RequestContext, email: string): Promise<string | null> => {
  const normalized = normalizeEmailAddress(email);
  if (!isClaimableEmail(normalized)) return null;
  const claim = await ctx.deps.table.get(keys.emailClaim(normalized), { consistent: true });
  return typeof claim?.playerId === 'string' ? claim.playerId : null;
};

export interface NewGlobalPlayer {
  readonly firstName: string;
  readonly lastName: string;
  readonly email: string;
  readonly phone?: string;
  readonly skillLevel?: number;
  readonly userId?: string;
  readonly sourceOrgId?: string;
}

/**
 * Finds the player that holds the email claim, or creates PROFILE + PII#CONTACT + EMAIL# claim in one transaction.
 * Of two concurrent creates for one email exactly one claim wins; the loser returns the winner's player (SEC-10).
 */
export const findOrCreateGlobalPlayer = async (
  ctx: RequestContext,
  input: NewGlobalPlayer,
  createdBy: string,
  /** Adds writes to the create transaction only (not applied when an existing player is found). */
  decorate?: (tx: Transaction, playerId: string) => void,
): Promise<{ player: GlobalPlayerRecord; created: boolean }> => {
  const normalized = claimableEmail(input.email);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existingId = await playerIdByEmail(ctx, normalized);
    if (existingId) {
      const existing = await getGlobalPlayer(ctx, existingId);
      // A merged identity's email resolves to the player it was merged into.
      const survivor = existing?.mergedIntoPlayerId ? await getGlobalPlayer(ctx, existing.mergedIntoPlayerId) : null;
      if (survivor) return { player: survivor, created: false };
      if (existing) return { player: existing, created: false };
    }
    const now = ctx.now.toISOString();
    const record: GlobalPlayerRecord = {
      id: ctx.deps.ids.next(),
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel } : {}),
      userId: input.userId ?? null,
      isActive: true,
      isVerified: input.userId !== undefined,
      identityStatus: 'active',
      emailClaim: normalized,
      createdBy,
      ...(input.sourceOrgId ? { sourceOrgId: input.sourceOrgId } : {}),
      ver: 1,
      createdAt: now,
      updatedAt: now,
    };
    const tx = transaction(ctx.deps.table)
      .put(profileItem(record), { condition: 'attribute_not_exists(PK)' })
      .put({
        ...keys.globalPlayerContact(record.id),
        type: 'GlobalPlayerContact',
        playerId: record.id,
        email: normalized,
        ...(input.phone ? { phone: input.phone } : {}),
      });
    tx.put(
      {
        ...keys.emailClaim(normalized),
        type: 'EmailClaim',
        playerId: record.id,
        claimedAt: now,
      },
      { condition: 'attribute_not_exists(PK)' },
      () => new EmailClaimLost('email claimed concurrently'),
    );
    if (input.userId)
      tx.put({
        ...keys.userPlayerLink(input.userId, record.id),
        type: 'UserPlayerLink',
        userId: input.userId,
        playerId: record.id,
        linkedAt: now,
      });
    decorate?.(tx, record.id);
    try {
      await tx.commit();
      return { player: record, created: true };
    } catch (err) {
      if (err instanceof EmailClaimLost) continue; // the other claim won: read it on the next pass
      throw err;
    }
  }
  throw errors.conflict('EMAIL_CLAIM_CONTENDED', 'The email is being claimed concurrently; retry.');
};

/**
 * Creates a player that holds no EMAIL# claim (ARCH-05): a facility member with no email, or one whose email already
 * names another member of this org's sync (family accounts). The contact keeps the email for organizers.
 */
export const createUnclaimedGlobalPlayer = async (
  ctx: RequestContext,
  input: Omit<NewGlobalPlayer, 'email' | 'userId'> & { readonly email?: string },
  createdBy: string,
  decorate: (tx: Transaction, playerId: string) => void,
): Promise<GlobalPlayerRecord> => {
  const record = unclaimedGlobalPlayer(ctx, input, createdBy);
  const tx = transaction(ctx.deps.table);
  putUnclaimedGlobalPlayer(tx, record, input);
  decorate(tx, record.id);
  await tx.commit();
  return record;
};

/** The writes of a new unclaimed global player: its profile (only if new) and, with an email or phone, its contact. */
export const putUnclaimedGlobalPlayer = (tx: Transaction, record: GlobalPlayerRecord, contact: { readonly email?: string; readonly phone?: string }): void => {
  tx.put(profileItem(record), { condition: 'attribute_not_exists(PK)' });
  if (contact.email || contact.phone) {
    tx.put({
      ...keys.globalPlayerContact(record.id),
      type: 'GlobalPlayerContact',
      playerId: record.id,
      ...(contact.email ? { email: normalizeEmailAddress(contact.email) } : {}),
      ...(contact.phone ? { phone: contact.phone } : {}),
    });
  }
};

/** The record of a new unclaimed global player (no user, unverified); the caller writes `profileItem` of it. */
export const unclaimedGlobalPlayer = (ctx: RequestContext, input: Omit<NewGlobalPlayer, 'email' | 'userId'>, createdBy: string): GlobalPlayerRecord => {
  const now = ctx.now.toISOString();
  return {
    id: ctx.deps.ids.next(),
    firstName: input.firstName.trim(),
    lastName: input.lastName.trim(),
    ...(input.skillLevel !== undefined ? { skillLevel: input.skillLevel } : {}),
    userId: null,
    isActive: true,
    isVerified: false,
    identityStatus: 'active',
    createdBy,
    ...(input.sourceOrgId ? { sourceOrgId: input.sourceOrgId } : {}),
    ver: 1,
    createdAt: now,
    updatedAt: now,
  };
};

/** Directory search on GSI3 (AP16): only the projected names and identity flags can come back (SEC-09). */
export const searchDirectory = async (
  ctx: RequestContext,
  q: string,
  limit: number,
  cursor?: string,
): Promise<{ items: Item[]; nextCursor: string | null }> => {
  const text = q.trim();
  const letter = text.split(/\s+/)[0] ?? '';
  const startKey = cursor ? decodeCursor(cursor) : undefined;
  const page = await ctx.deps.table.query({
    IndexName: 'GSI3',
    KeyConditionExpression: 'GSI3PK = :pk AND begins_with(GSI3SK, :prefix)',
    ExpressionAttributeValues: {
      ':pk': `PDIR#${directoryLetter(letter)}`,
      ':prefix': directoryText(letter),
    },
    Limit: limit,
    ...(startKey ? { ExclusiveStartKey: startKey } : {}),
  });
  return {
    items: page.items,
    nextCursor: page.lastKey ? Buffer.from(JSON.stringify(page.lastKey)).toString('base64url') : null,
  };
};

const decodeCursor = (cursor: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && typeof (parsed as Item).GSI3PK === 'string' && String((parsed as Item).GSI3PK).startsWith('PDIR#'))
      return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

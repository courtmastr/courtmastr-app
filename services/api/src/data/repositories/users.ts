// User, UserContact (PII) and CognitoLink items (DDB section 1). The user item never has a `role` attribute:
// platform authority is only the Cognito `admin` group (SEC-01).
import { errors } from '../../http/problem';
import { gsiKeys, keys } from '../keys';
import type { Item, Table } from '../table';
import { transaction } from '../transaction';

export interface UserRecord {
  readonly id: string;
  readonly displayName: string;
  readonly photoUrl?: string;
  readonly isActive: boolean;
  readonly activeOrgId?: string;
  readonly lastLoginAt?: string;
  /** The Cognito sub linked to this user (server-internal; never serialized). Needed for group changes. */
  readonly cognitoSub?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UserContactRecord {
  readonly email: string;
  readonly phone?: string;
}

export interface UserProfile {
  readonly user: UserRecord;
  readonly contact: UserContactRecord | null;
}

export interface CreateProfileInput {
  readonly sub: string;
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly phone?: string;
  readonly photoUrl?: string;
  readonly now: string;
}

/** Field changes; `null` removes the attribute. */
export interface ProfileChanges {
  readonly displayName?: string;
  readonly photoUrl?: string | null;
  readonly activeOrgId?: string | null;
  readonly phone?: string | null;
}

const toUser = (item: Item): UserRecord => ({
  id: item.id as string,
  displayName: item.displayName as string,
  photoUrl: item.photoUrl as string | undefined,
  isActive: item.isActive !== false,
  activeOrgId: item.activeOrgId as string | undefined,
  lastLoginAt: item.lastLoginAt as string | undefined,
  cognitoSub: item.cognitoSub as string | undefined,
  ver: item.ver as number,
  createdAt: item.createdAt as string,
  updatedAt: item.updatedAt as string,
});

const toContact = (item: Item | undefined): UserContactRecord | null =>
  item ? { email: item.email as string, phone: item.phone as string | undefined } : null;

/** Builds `SET a = :a, ... REMOVE b` with placeholder maps from a change set (`undefined` = untouched). */
export const buildUpdate = (
  changes: Record<string, unknown>,
  always: Record<string, unknown> = {},
): { expression: string; names: Record<string, string>; values: Record<string, unknown> } => {
  const sets: string[] = [];
  const removes: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  let i = 0;
  for (const [field, value] of Object.entries({ ...changes, ...always })) {
    if (value === undefined) continue;
    i += 1;
    names[`#f${i}`] = field;
    if (value === null) removes.push(`#f${i}`);
    else {
      values[`:v${i}`] = value;
      sets.push(`#f${i} = :v${i}`);
    }
  }
  const expression = [sets.length ? `SET ${sets.join(', ')}` : '', removes.length ? `REMOVE ${removes.join(', ')}` : ''].filter(Boolean).join(' ');
  return { expression, names, values };
};

/** Cursor over GSI2 USERS; decoding re-validates it so it cannot address other keys. */
const USER_SK = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z#[A-Za-z0-9_-]{1,64}$/;
const encodeUserCursor = (lastKey: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify({ sk: lastKey.GSI2SK, id: lastKey.PK })).toString('base64url');
const decodeUserCursor = (cursor: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { sk?: unknown; id?: unknown };
    if (typeof parsed.sk === 'string' && USER_SK.test(parsed.sk) && typeof parsed.id === 'string' && /^USER#[A-Za-z0-9_-]{1,64}$/.test(parsed.id)) {
      return { GSI2PK: 'USERS', GSI2SK: parsed.sk, PK: parsed.id, SK: 'PROFILE' };
    }
  } catch {
    // fall through to the 400 below
  }
  throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
};

export class UserRepository {
  constructor(private readonly table: Table) {}

  async userIdForSub(sub: string): Promise<string | null> {
    const link = await this.table.get(keys.cognitoLink(sub));
    // A deleted account's link is a tombstone without userId (DELETE /me).
    return typeof link?.userId === 'string' ? link.userId : null;
  }

  /** Whether this sign-in or user id belongs to a deleted account (DELETE /me tombstones). */
  async isDeleted(sub: string, userId: string | null): Promise<boolean> {
    const [link, tombstone] = await Promise.all([
      this.table.get(keys.cognitoLink(sub), { consistent: true }),
      userId ? this.table.get(keys.deletedUser(userId), { consistent: true }) : Promise.resolve(undefined),
    ]);
    return typeof link?.deletedAt === 'string' || Boolean(tombstone);
  }

  async getProfile(userId: string, options: { consistent?: boolean } = {}): Promise<UserProfile | null> {
    const [user, contact] = await Promise.all([this.table.get(keys.user(userId), options), this.table.get(keys.userContact(userId), options)]);
    return user ? { user: toUser(user), contact: toContact(contact) } : null;
  }

  async getUsers(userIds: readonly string[]): Promise<Map<string, UserRecord>> {
    if (userIds.length === 0) return new Map();
    const items = await this.table.batchGet(userIds.map((u) => keys.user(u)));
    return new Map(items.map((item) => [item.id as string, toUser(item)]));
  }

  async exists(userId: string): Promise<boolean> {
    return Boolean(await this.table.get(keys.user(userId)));
  }

  /** The linked global player identity (UserPlayerLink, AP30), if any. */
  async linkedPlayerId(userId: string): Promise<string | null> {
    const page = await this.table.query({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': keys.userPartition(userId), ':prefix': keys.userPlayerLinkPrefix },
      Limit: 1,
    });
    const item = page.items[0];
    return item ? (item.playerId as string) : null;
  }

  /**
   * Creates the link, profile and contact items in one transaction. The link may already exist (written by the
   * Post Confirmation trigger in production) as long as it points at the same user.
   */
  async createProfile(input: CreateProfileInput): Promise<void> {
    const tx = transaction(this.table);
    tx.put(
      { ...keys.cognitoLink(input.sub), type: 'CognitoLink', sub: input.sub, userId: input.userId, createdAt: input.now },
      { condition: 'attribute_not_exists(PK) OR userId = :u', values: { ':u': input.userId } },
      () => errors.conflict('IDENTITY_LINK_CONFLICT', 'This sign-in is linked to a different user.'),
    );
    tx.put(
      {
        ...keys.user(input.userId),
        ...gsiKeys.userList(input.now, input.userId),
        type: 'User',
        id: input.userId,
        displayName: input.displayName,
        ...(input.photoUrl ? { photoUrl: input.photoUrl } : {}),
        cognitoSub: input.sub,
        isActive: true,
        ver: 1,
        createdAt: input.now,
        updatedAt: input.now,
      },
      { condition: 'attribute_not_exists(PK)' },
      () => errors.conflict('PROFILE_EXISTS', 'The profile already exists.'),
    );
    tx.put(
      {
        ...keys.userContact(input.userId),
        type: 'UserContact',
        userId: input.userId,
        email: input.email,
        ...(input.phone ? { phone: input.phone } : {}),
        ver: 1,
        createdAt: input.now,
        updatedAt: input.now,
      },
      { condition: 'attribute_not_exists(PK)' },
      () => errors.conflict('PROFILE_EXISTS', 'The profile already exists.'),
    );
    await tx.commit();
  }

  /**
   * Lazy link for users whose profile exists without one (migrated by the ETL, signed in through the Migrate User
   * trigger): writes COGNITO#<sub> and records the sub on the profile. A link to a different user is a 409.
   */
  async ensureLink(sub: string, userId: string, now: string): Promise<void> {
    await transaction(this.table)
      .put(
        { ...keys.cognitoLink(sub), type: 'CognitoLink', sub, userId, createdAt: now },
        { condition: 'attribute_not_exists(PK) OR userId = :u', values: { ':u': userId } },
        () => errors.conflict('IDENTITY_LINK_CONFLICT', 'This sign-in is linked to a different user.'),
      )
      .update(keys.user(userId), 'SET cognitoSub = :sub', {
        condition: 'attribute_exists(PK) AND (attribute_not_exists(cognitoSub) OR cognitoSub = :sub)',
        values: { ':sub': sub },
      }, () => errors.conflict('IDENTITY_LINK_CONFLICT', 'This user is linked to a different sign-in.'))
      .commit();
  }

  /** Contact items (PII) of several users; admin routes only. */
  async getContacts(userIds: readonly string[]): Promise<Map<string, UserContactRecord>> {
    if (userIds.length === 0) return new Map();
    const items = await this.table.batchGet(userIds.map((u) => keys.userContact(u)));
    return new Map(items.map((item) => [item.userId as string, toContact(item) as UserContactRecord]));
  }

  /** Admin user list (GSI2 USERS), newest first, one page. */
  async listPage(page: { limit: number; cursor?: string }): Promise<{ items: UserRecord[]; nextCursor: string | null }> {
    const result = await this.table.query({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': 'USERS' },
      ScanIndexForward: false,
      Limit: page.limit,
      ExclusiveStartKey: page.cursor ? decodeUserCursor(page.cursor) : undefined,
    });
    return { items: result.items.map(toUser), nextCursor: result.lastKey ? encodeUserCursor(result.lastKey) : null };
  }

  /** Platform-admin changes (UserAdminUpdate): activation and display name, conditioned on the profile existing. */
  async adminUpdate(userId: string, changes: { isActive?: boolean; displayName?: string }, now: string): Promise<void> {
    const update = buildUpdate(changes as Record<string, unknown>, { updatedAt: now });
    await this.table.update({
      Key: { ...keys.user(userId) },
      UpdateExpression: `${update.expression} ADD #ver :one`,
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeNames: { ...update.names, '#ver': 'ver' },
      ExpressionAttributeValues: { ...update.values, ':one': 1 },
    }).catch((err: unknown) => {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') throw errors.notFound('USER_NOT_FOUND', 'No user with this id.');
      throw err;
    });
  }

  /** Applies allow-listed changes; profile fields and contact fields live on different items. */
  async updateProfile(userId: string, changes: ProfileChanges, now: string): Promise<void> {
    const { phone, ...profileChanges } = changes;
    const tx = transaction(this.table);
    const profile = buildUpdate(profileChanges as Record<string, unknown>, { updatedAt: now });
    tx.update(
      keys.user(userId),
      `${profile.expression} ADD #ver :one`,
      { condition: 'attribute_exists(PK)', names: { ...profile.names, '#ver': 'ver' }, values: { ...profile.values, ':one': 1 } },
      () => errors.notFound('PROFILE_NOT_CREATED', 'Create the profile with POST /me first.'),
    );
    if (phone !== undefined) {
      const contact = buildUpdate({ phone }, { updatedAt: now });
      tx.update(keys.userContact(userId), `${contact.expression} ADD #ver :one`, {
        condition: 'attribute_exists(PK)',
        names: { ...contact.names, '#ver': 'ver' },
        values: { ...contact.values, ':one': 1 },
      });
    }
    await tx.commit();
  }
}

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

export class UserRepository {
  constructor(private readonly table: Table) {}

  async userIdForSub(sub: string): Promise<string | null> {
    const link = await this.table.get(keys.cognitoLink(sub));
    return link ? (link.userId as string) : null;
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

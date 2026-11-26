// The user directory behind sign-in (Cognito in AWS). Handlers and the Cognito triggers depend on this interface only.
//
// Gap: the Cognito implementation needs @aws-sdk/client-cognito-identity-provider (AdminAddUserToGroup,
// AdminRemoveUserFromGroup, AdminListGroupsForUser, ListUsers with an email/sub filter, AdminDisableUser,
// AdminEnableUser, AdminUserGlobalSignOut, AdminLinkProviderForUser). That package is not in the ADR-001 4.2 approved
// dependency list, so until the owner approves it the Lambda entry point wires `unavailableIdentityDirectory`, and the
// local runner and the tests use `InMemoryIdentityDirectory`.
import { PLATFORM_ADMIN_GROUP } from '../auth/principal';

export interface DirectoryUser {
  /** Cognito username (a UUID for email-alias pools, `Google_<id>` for an unlinked federated user). */
  readonly username: string;
  readonly sub: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly enabled: boolean;
  /** Linked external providers, e.g. ['Google']. */
  readonly providers: readonly string[];
  /** Immutable `custom:uid` attribute (migrated users and new users created by the triggers). */
  readonly uid?: string;
}

export interface ProviderLink {
  /** The existing native user that receives the external identity. */
  readonly destinationUsername: string;
  readonly providerName: string;
  /** The external provider's user id (`Google_<id>` -> `<id>`). */
  readonly providerUserId: string;
}

export class IdentityDirectoryUnavailable extends Error {
  constructor(operation: string) {
    super(`The identity directory is not configured in this runtime (${operation})`);
    this.name = 'IdentityDirectoryUnavailable';
  }
}

export interface IdentityDirectory {
  findByEmail(email: string): Promise<DirectoryUser[]>;
  getBySub(sub: string): Promise<DirectoryUser | null>;
  groupsOf(sub: string): Promise<string[]>;
  /** Subs of every member of a group (Cognito ListUsersInGroup). */
  listSubsInGroup(group: string): Promise<string[]>;
  addToGroup(sub: string, group: string): Promise<void>;
  removeFromGroup(sub: string, group: string): Promise<void>;
  setEnabled(sub: string, enabled: boolean): Promise<void>;
  /** Revokes refresh tokens. Access tokens stay valid until they expire (1 h). */
  signOutEverywhere(sub: string): Promise<void>;
  linkProvider(link: ProviderLink): Promise<void>;
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** AWS deployments until the Cognito client is approved: every call fails with IdentityDirectoryUnavailable. */
export const unavailableIdentityDirectory: IdentityDirectory = {
  findByEmail: () => Promise.reject(new IdentityDirectoryUnavailable('findByEmail')),
  getBySub: () => Promise.reject(new IdentityDirectoryUnavailable('getBySub')),
  groupsOf: () => Promise.reject(new IdentityDirectoryUnavailable('groupsOf')),
  listSubsInGroup: () => Promise.reject(new IdentityDirectoryUnavailable('listSubsInGroup')),
  addToGroup: () => Promise.reject(new IdentityDirectoryUnavailable('addToGroup')),
  removeFromGroup: () => Promise.reject(new IdentityDirectoryUnavailable('removeFromGroup')),
  setEnabled: () => Promise.reject(new IdentityDirectoryUnavailable('setEnabled')),
  signOutEverywhere: () => Promise.reject(new IdentityDirectoryUnavailable('signOutEverywhere')),
  linkProvider: () => Promise.reject(new IdentityDirectoryUnavailable('linkProvider')),
};

interface MutableUser {
  username: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  enabled: boolean;
  providers: string[];
  uid?: string;
  groups: Set<string>;
  signOuts: number;
}

/** In-memory directory for the local runner and the tests. Behaves like a Cognito pool with email as an alias. */
export class InMemoryIdentityDirectory implements IdentityDirectory {
  private readonly bySub = new Map<string, MutableUser>();
  private readonly links: ProviderLink[] = [];

  /** Registers (or updates) a user. `groups` replaces the user's groups when given. */
  upsert(user: { sub: string; email: string; username?: string; emailVerified?: boolean; enabled?: boolean; uid?: string; groups?: readonly string[] }): DirectoryUser {
    const existing = this.bySub.get(user.sub);
    const next: MutableUser = existing ?? {
      username: user.username ?? user.sub,
      sub: user.sub,
      email: normalizeEmail(user.email),
      emailVerified: user.emailVerified ?? true,
      enabled: user.enabled ?? true,
      providers: [],
      uid: user.uid,
      groups: new Set(),
      signOuts: 0,
    };
    next.email = normalizeEmail(user.email);
    if (user.emailVerified !== undefined) next.emailVerified = user.emailVerified;
    if (user.enabled !== undefined) next.enabled = user.enabled;
    if (user.uid !== undefined) next.uid = user.uid;
    if (user.groups) next.groups = new Set(user.groups);
    this.bySub.set(user.sub, next);
    return this.snapshot(next);
  }

  private snapshot(user: MutableUser): DirectoryUser {
    return {
      username: user.username,
      sub: user.sub,
      email: user.email,
      emailVerified: user.emailVerified,
      enabled: user.enabled,
      providers: [...user.providers],
      ...(user.uid ? { uid: user.uid } : {}),
    };
  }

  private require(sub: string): MutableUser {
    const user = this.bySub.get(sub);
    if (!user) throw Object.assign(new Error(`User ${sub} not found`), { name: 'UserNotFoundException' });
    return user;
  }

  isKnown(sub: string): boolean {
    return this.bySub.has(sub);
  }

  /** Groups to put into the next access token for this user (the local token issuer uses this). */
  tokenGroups(sub: string): string[] {
    return [...(this.bySub.get(sub)?.groups ?? [])];
  }

  signOutCount(sub: string): number {
    return this.bySub.get(sub)?.signOuts ?? 0;
  }

  linkedProviders(): readonly ProviderLink[] {
    return this.links;
  }

  async findByEmail(email: string): Promise<DirectoryUser[]> {
    const wanted = normalizeEmail(email);
    return [...this.bySub.values()].filter((u) => u.email === wanted).map((u) => this.snapshot(u));
  }

  async getBySub(sub: string): Promise<DirectoryUser | null> {
    const user = this.bySub.get(sub);
    return user ? this.snapshot(user) : null;
  }

  async groupsOf(sub: string): Promise<string[]> {
    return [...this.require(sub).groups].sort();
  }

  async listSubsInGroup(group: string): Promise<string[]> {
    return [...this.bySub.values()].filter((u) => u.groups.has(group)).map((u) => u.sub);
  }

  async addToGroup(sub: string, group: string): Promise<void> {
    this.require(sub).groups.add(group);
  }

  async removeFromGroup(sub: string, group: string): Promise<void> {
    this.require(sub).groups.delete(group);
  }

  async setEnabled(sub: string, enabled: boolean): Promise<void> {
    this.require(sub).enabled = enabled;
  }

  async signOutEverywhere(sub: string): Promise<void> {
    this.require(sub).signOuts += 1;
  }

  async linkProvider(link: ProviderLink): Promise<void> {
    const destination = [...this.bySub.values()].find((u) => u.username === link.destinationUsername);
    if (!destination) throw Object.assign(new Error('destination user not found'), { name: 'UserNotFoundException' });
    if (!destination.providers.includes(link.providerName)) destination.providers.push(link.providerName);
    this.links.push(link);
  }
}

export const isPlatformAdminGroups = (groups: readonly string[]): boolean => groups.includes(PLATFORM_ADMIN_GROUP);

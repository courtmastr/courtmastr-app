// Cognito-backed IdentityDirectory for AWS (ADR-001 4.5). The API Lambdas and the Pre Sign-up trigger wire this;
// the local runner and the tests keep InMemoryIdentityDirectory. Every admin call goes through the user pool's
// username, so sub-based calls resolve the username first with ListUsers (filter `sub = "..."`).
import {
  AdminAddUserToGroupCommand,
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminLinkProviderForUserCommand,
  AdminListGroupsForUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
  type AttributeType,
  type UserType,
} from '@aws-sdk/client-cognito-identity-provider';
import { normalizeEmail, type DirectoryUser, type IdentityDirectory, type ProviderLink } from './directory';

/** The slice of the SDK client this module uses, so tests can pass a fake. */
export interface CognitoSender {
  send(command: object): Promise<unknown>;
}

export interface CognitoDirectoryOptions {
  readonly userPoolId: string;
  readonly client?: CognitoSender;
  readonly region?: string;
}

const attr = (attributes: readonly AttributeType[] | undefined, name: string): string | undefined =>
  attributes?.find((a) => a.Name === name)?.Value;

/** Cognito filter values are double-quoted; a quote or backslash in the value would end the filter early. */
export const cognitoFilterValue = (value: string): string => {
  if (/["\\]/.test(value)) throw new Error('Cognito filter value must not contain quotes or backslashes');
  return `"${value}"`;
};

const providersOf = (attributes: readonly AttributeType[] | undefined): string[] => {
  const raw = attr(attributes, 'identities');
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry: unknown) => (entry && typeof entry === 'object' && 'providerName' in entry ? String((entry as { providerName: unknown }).providerName) : ''))
      .filter((name) => name.length > 0);
  } catch (err) {
    console.error('Error parsing Cognito identities attribute:', err);
    return [];
  }
};

export const toDirectoryUser = (user: UserType): DirectoryUser | null => {
  const sub = attr(user.Attributes, 'sub');
  const email = attr(user.Attributes, 'email');
  if (!user.Username || !sub || !email) return null;
  const uid = attr(user.Attributes, 'custom:uid');
  return {
    username: user.Username,
    sub,
    email: normalizeEmail(email),
    emailVerified: attr(user.Attributes, 'email_verified') === 'true',
    enabled: user.Enabled !== false,
    providers: providersOf(user.Attributes),
    ...(uid ? { uid } : {}),
  };
};

const userNotFound = (sub: string): Error => Object.assign(new Error(`User ${sub} not found`), { name: 'UserNotFoundException' });

export class CognitoIdentityDirectory implements IdentityDirectory {
  private readonly client: CognitoSender;
  private readonly userPoolId: string;

  constructor(options: CognitoDirectoryOptions) {
    this.userPoolId = options.userPoolId;
    this.client = options.client ?? new CognitoIdentityProviderClient({ region: options.region });
  }

  private async listUsers(filter: string): Promise<UserType[]> {
    const users: UserType[] = [];
    let token: string | undefined;
    do {
      const page = (await this.client.send(
        new ListUsersCommand({ UserPoolId: this.userPoolId, Filter: filter, PaginationToken: token }),
      )) as { Users?: UserType[]; PaginationToken?: string };
      users.push(...(page.Users ?? []));
      token = page.PaginationToken;
    } while (token);
    return users;
  }

  private async usernameOf(sub: string): Promise<string> {
    const user = await this.getBySub(sub);
    if (!user) throw userNotFound(sub);
    return user.username;
  }

  async findByEmail(email: string): Promise<DirectoryUser[]> {
    const users = await this.listUsers(`email = ${cognitoFilterValue(normalizeEmail(email))}`);
    return users.map(toDirectoryUser).filter((u): u is DirectoryUser => u !== null);
  }

  async getBySub(sub: string): Promise<DirectoryUser | null> {
    const [user] = await this.listUsers(`sub = ${cognitoFilterValue(sub)}`);
    return user ? toDirectoryUser(user) : null;
  }

  async groupsOf(sub: string): Promise<string[]> {
    const username = await this.usernameOf(sub);
    const groups: string[] = [];
    let token: string | undefined;
    do {
      const page = (await this.client.send(
        new AdminListGroupsForUserCommand({ UserPoolId: this.userPoolId, Username: username, NextToken: token }),
      )) as { Groups?: { GroupName?: string }[]; NextToken?: string };
      for (const group of page.Groups ?? []) if (group.GroupName) groups.push(group.GroupName);
      token = page.NextToken;
    } while (token);
    return groups.sort();
  }

  async listSubsInGroup(group: string): Promise<string[]> {
    const subs: string[] = [];
    let token: string | undefined;
    do {
      const page = (await this.client.send(
        new ListUsersInGroupCommand({ UserPoolId: this.userPoolId, GroupName: group, NextToken: token }),
      )) as { Users?: UserType[]; NextToken?: string };
      for (const user of page.Users ?? []) {
        const sub = attr(user.Attributes, 'sub');
        if (sub) subs.push(sub);
      }
      token = page.NextToken;
    } while (token);
    return subs;
  }

  async addToGroup(sub: string, group: string): Promise<void> {
    await this.client.send(new AdminAddUserToGroupCommand({ UserPoolId: this.userPoolId, Username: await this.usernameOf(sub), GroupName: group }));
  }

  async removeFromGroup(sub: string, group: string): Promise<void> {
    await this.client.send(new AdminRemoveUserFromGroupCommand({ UserPoolId: this.userPoolId, Username: await this.usernameOf(sub), GroupName: group }));
  }

  async setEnabled(sub: string, enabled: boolean): Promise<void> {
    const input = { UserPoolId: this.userPoolId, Username: await this.usernameOf(sub) };
    await this.client.send(enabled ? new AdminEnableUserCommand(input) : new AdminDisableUserCommand(input));
  }

  async signOutEverywhere(sub: string): Promise<void> {
    await this.client.send(new AdminUserGlobalSignOutCommand({ UserPoolId: this.userPoolId, Username: await this.usernameOf(sub) }));
  }

  async linkProvider(link: ProviderLink): Promise<void> {
    await this.client.send(
      new AdminLinkProviderForUserCommand({
        UserPoolId: this.userPoolId,
        DestinationUser: { ProviderName: 'Cognito', ProviderAttributeValue: link.destinationUsername },
        SourceUser: { ProviderName: link.providerName, ProviderAttributeName: 'Cognito_Subject', ProviderAttributeValue: link.providerUserId },
      }),
    );
  }

  /** AdminDeleteUser by sub. Linked external identities (Google) go with the native user. Gone already: no-op. */
  async deleteBySub(sub: string): Promise<void> {
    const user = await this.getBySub(sub);
    if (!user) return;
    try {
      await this.client.send(new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: user.username }));
    } catch (err) {
      if ((err as { name?: string }).name === 'UserNotFoundException') return;
      throw err;
    }
  }
}

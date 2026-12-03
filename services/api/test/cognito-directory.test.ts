// @vitest-environment node
// CognitoIdentityDirectory against a fake SDK sender: filters, pagination, sub -> username resolution and the
// command inputs the user pool receives.
import { describe, expect, it } from 'vitest';
import type { UserType } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoIdentityDirectory, cognitoFilterValue, type CognitoSender } from '../src/identity/cognito-directory';

interface Sent {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

const user = (username: string, sub: string, email: string, extra: Record<string, string> = {}, enabled = true): UserType => ({
  Username: username,
  Enabled: enabled,
  Attributes: [
    { Name: 'sub', Value: sub },
    { Name: 'email', Value: email },
    { Name: 'email_verified', Value: 'true' },
    ...Object.entries(extra).map(([Name, Value]) => ({ Name, Value })),
  ],
});

const fakeSender = (respond: (sent: Sent) => unknown): { sender: CognitoSender; sent: Sent[] } => {
  const sent: Sent[] = [];
  const sender: CognitoSender = {
    send: async (command: object) => {
      const entry = { name: command.constructor.name, input: (command as { input: Record<string, unknown> }).input };
      sent.push(entry);
      return respond(entry);
    },
  };
  return { sender, sent };
};

describe('CognitoIdentityDirectory', () => {
  it('deletes a user by sub through its username, and treats a missing user as done', async () => {
    const { sender, sent } = fakeSender((s) => (s.name === 'ListUsersCommand' ? { Users: s.input.Filter === 'sub = "s1"' ? [user('u1', 's1', 'a@x.org')] : [] } : {}));
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    await dir.deleteBySub('s1');
    await dir.deleteBySub('gone');
    expect(sent.filter((s) => s.name === 'AdminDeleteUserCommand').map((s) => s.input)).toEqual([{ UserPoolId: 'pool', Username: 'u1' }]);
  });

  it('treats UserNotFoundException on delete as already deleted', async () => {
    const { sender } = fakeSender((s) => {
      if (s.name === 'ListUsersCommand') return { Users: [user('u1', 's1', 'a@x.org')] };
      throw Object.assign(new Error('gone'), { name: 'UserNotFoundException' });
    });
    await expect(new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender }).deleteBySub('s1')).resolves.toBeUndefined();
  });

  it('finds users by normalized email across pages and maps attributes', async () => {
    const { sender, sent } = fakeSender((s) =>
      s.input.PaginationToken
        ? { Users: [user('u2', 's2', 'ann@x.org', { identities: JSON.stringify([{ providerName: 'Google' }]) }, false)] }
        : { Users: [user('u1', 's1', 'Ann@X.org', { 'custom:uid': 'legacy-1' })], PaginationToken: 'p2' },
    );
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    const found = await dir.findByEmail('  ANN@x.org ');
    expect(sent.map((s) => s.input.Filter)).toEqual(['email = "ann@x.org"', 'email = "ann@x.org"']);
    expect(found).toEqual([
      { username: 'u1', sub: 's1', email: 'ann@x.org', emailVerified: true, enabled: true, providers: [], uid: 'legacy-1' },
      { username: 'u2', sub: 's2', email: 'ann@x.org', emailVerified: true, enabled: false, providers: ['Google'] },
    ]);
  });

  it('resolves the username from the sub before admin calls', async () => {
    const { sender, sent } = fakeSender((s) => (s.name === 'ListUsersCommand' ? { Users: [user('uname-1', 'sub-1', 'a@x.org')] } : {}));
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    await dir.addToGroup('sub-1', 'admin');
    await dir.setEnabled('sub-1', false);
    await dir.signOutEverywhere('sub-1');
    const admin = sent.filter((s) => s.name !== 'ListUsersCommand');
    expect(admin.map((s) => s.name)).toEqual(['AdminAddUserToGroupCommand', 'AdminDisableUserCommand', 'AdminUserGlobalSignOutCommand']);
    expect(admin.every((s) => s.input.Username === 'uname-1' && s.input.UserPoolId === 'pool')).toBe(true);
    expect(sent.find((s) => s.name === 'ListUsersCommand')?.input.Filter).toBe('sub = "sub-1"');
  });

  it('throws UserNotFoundException for an unknown sub', async () => {
    const { sender } = fakeSender(() => ({ Users: [] }));
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    await expect(dir.groupsOf('missing')).rejects.toMatchObject({ name: 'UserNotFoundException' });
    expect(await dir.getBySub('missing')).toBeNull();
  });

  it('pages groups and group members', async () => {
    const { sender } = fakeSender((s) => {
      if (s.name === 'ListUsersCommand') return { Users: [user('u', 's', 'a@x.org')] };
      if (s.name === 'AdminListGroupsForUserCommand') return s.input.NextToken ? { Groups: [{ GroupName: 'admin' }] } : { Groups: [{ GroupName: 'beta' }], NextToken: 'n' };
      return s.input.NextToken ? { Users: [user('b', 'sb', 'b@x.org')] } : { Users: [user('a', 'sa', 'a@x.org')], NextToken: 'n' };
    });
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    expect(await dir.groupsOf('s')).toEqual(['admin', 'beta']);
    expect(await dir.listSubsInGroup('admin')).toEqual(['sa', 'sb']);
  });

  it('links an external identity to the native user', async () => {
    const { sender, sent } = fakeSender(() => ({}));
    const dir = new CognitoIdentityDirectory({ userPoolId: 'pool', client: sender });
    await dir.linkProvider({ destinationUsername: 'native-1', providerName: 'Google', providerUserId: '1234' });
    expect(sent[0]).toEqual({
      name: 'AdminLinkProviderForUserCommand',
      input: {
        UserPoolId: 'pool',
        DestinationUser: { ProviderName: 'Cognito', ProviderAttributeValue: 'native-1' },
        SourceUser: { ProviderName: 'Google', ProviderAttributeName: 'Cognito_Subject', ProviderAttributeValue: '1234' },
      },
    });
  });

  it('refuses filter values that could break out of the quoted filter', () => {
    expect(() => cognitoFilterValue('a"b')).toThrow();
    expect(() => cognitoFilterValue('a\\b')).toThrow();
    expect(cognitoFilterValue('a@b.org')).toBe('"a@b.org"');
  });
});

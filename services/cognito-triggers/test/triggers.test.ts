// @vitest-environment node
// Cognito trigger unit tests: Pre Sign-up (Google auto-link by verified email), Post Confirmation (profile items,
// never a role) and Migrate User (lazy Firebase password migration), against the in-memory directory, the in-process
// DynamoDB fake and the in-memory Firebase Auth fake.
import { createFakeDocumentClient } from '@courtmastr/ddb-local-fake';
import {
  createRepositories,
  ensureTable,
  IdentityDirectoryUnavailable,
  InMemoryIdentityDirectory,
  MemoryLogger,
  Table,
  ulidSource,
  unavailableIdentityDirectory,
  type IdentityDirectory,
} from '@courtmastr/services-api';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PostConfirmationEvent, PreSignUpEvent, PreTokenGenerationV2Event, UserMigrationEvent } from '../src/events';
import { FirebaseLookupUnsupported, InMemoryFirebaseAuth, RestFirebaseAuthVerifier } from '../src/firebase-auth';
import { createMigrateUserHandler, MigrationRejected } from '../src/migrate-user';
import { createPostConfirmationHandler, displayNameFrom, ensureProfile } from '../src/post-confirmation';
import { createPreSignUpHandler, linkExternalUser } from '../src/pre-signup';
import { accessTokenClaims, preTokenGeneration } from '../src/pre-token-generation';
import { preTokenGenerationHandler } from '../src/lambda';

const base = { version: '1', region: 'eu-west-1', userPoolId: 'eu-west-1_test', callerContext: { awsSdkVersion: 'x', clientId: 'client' } };

const preSignUp = (userName: string, attributes: Record<string, string>, triggerSource: PreSignUpEvent['triggerSource'] = 'PreSignUp_ExternalProvider'): PreSignUpEvent => ({
  ...base,
  triggerSource,
  userName,
  request: { userAttributes: attributes },
  response: { autoConfirmUser: false, autoVerifyEmail: false, autoVerifyPhone: false },
});

describe('Pre Sign-up: Google auto-link', () => {
  let identity: InMemoryIdentityDirectory;
  const deps = (): { identity: IdentityDirectory; logger: MemoryLogger } => ({ identity, logger: new MemoryLogger() });

  beforeEach(() => {
    identity = new InMemoryIdentityDirectory();
  });

  it('links a first Google sign-in to the native user with the same verified email', async () => {
    identity.upsert({ sub: 'native-sub', username: 'native-user', email: 'Ana@Example.test' });
    const event = preSignUp('Google_1234567890', { email: 'ana@example.TEST', email_verified: 'true' });
    const result = await createPreSignUpHandler(deps())(event);
    expect(result).toBe(event);
    expect(identity.linkedProviders()).toEqual([{ destinationUsername: 'native-user', providerName: 'Google', providerUserId: '1234567890' }]);
    expect(await identity.groupsOf('native-sub')).toEqual([]);
  });

  it('links when Cognito sends the provider prefix in lower case (case-insensitive pool usernames)', async () => {
    identity.upsert({ sub: 'native-sub', username: 'native-user', email: 'ana@example.test' });
    identity.upsert({ sub: 'fed-sub', username: 'google_999', email: 'ana@example.test' });
    expect(await linkExternalUser(preSignUp('google_1234567890', { email: 'ana@example.test', email_verified: 'true' }), deps())).toBe('linked');
    expect(identity.linkedProviders()).toEqual([{ destinationUsername: 'native-user', providerName: 'Google', providerUserId: '1234567890' }]);
  });

  it('does not link unverified emails, unknown emails, ambiguous matches, disabled or unverified natives, or other providers', async () => {
    identity.upsert({ sub: 's1', username: 'u1', email: 'one@example.test' });
    expect(await linkExternalUser(preSignUp('Google_1', { email: 'one@example.test', email_verified: 'false' }), deps())).toBe('unverified_email');
    expect(await linkExternalUser(preSignUp('Google_1', { email: 'one@example.test' }), deps())).toBe('unverified_email');
    expect(await linkExternalUser(preSignUp('Google_1', { email: 'nobody@example.test', email_verified: 'true' }), deps())).toBe('no_match');
    expect(await linkExternalUser(preSignUp('Facebook_1', { email: 'one@example.test', email_verified: 'true' }), deps())).toBe('not_external');
    expect(await linkExternalUser(preSignUp('Google_', { email: 'one@example.test', email_verified: 'true' }), deps())).toBe('not_external');
    expect(await linkExternalUser(preSignUp('native', { email: 'one@example.test', email_verified: 'true' }, 'PreSignUp_SignUp'), deps())).toBe('not_external');

    identity.upsert({ sub: 's2', username: 'u2', email: 'one@example.test' });
    expect(await linkExternalUser(preSignUp('Google_1', { email: 'one@example.test', email_verified: 'true' }), deps())).toBe('ambiguous');

    identity.upsert({ sub: 's3', username: 'u3', email: 'off@example.test', enabled: false });
    expect(await linkExternalUser(preSignUp('Google_2', { email: 'off@example.test', email_verified: 'true' }), deps())).toBe('no_match');
    identity.upsert({ sub: 's4', username: 'u4', email: 'unverified@example.test', emailVerified: false });
    expect(await linkExternalUser(preSignUp('Google_3', { email: 'unverified@example.test', email_verified: 'true' }), deps())).toBe('no_match');
    identity.upsert({ sub: 's5', username: 'Google_9', email: 'fed@example.test' });
    expect(await linkExternalUser(preSignUp('Google_4', { email: 'fed@example.test', email_verified: 'true' }), deps())).toBe('no_match');
    expect(identity.linkedProviders()).toEqual([]);
  });

  it('lets sign-up proceed unlinked when the directory is unavailable, and rethrows other failures', async () => {
    const event = preSignUp('Google_5', { email: 'x@example.test', email_verified: 'true' });
    expect(await linkExternalUser(event, { identity: unavailableIdentityDirectory, logger: new MemoryLogger() })).toBe('directory_unavailable');
    const broken: IdentityDirectory = { ...unavailableIdentityDirectory, findByEmail: () => Promise.reject(new Error('throttled')) };
    await expect(createPreSignUpHandler({ identity: broken, logger: new MemoryLogger() })(event)).rejects.toThrow('throttled');
    expect(new IdentityDirectoryUnavailable('x')).toBeInstanceOf(Error);
  });
});

describe('Post Confirmation: profile items, never a role', () => {
  let table: Table;
  let deps: Parameters<typeof createPostConfirmationHandler>[0];
  const clock = { now: () => new Date('2026-12-01T10:00:00Z') };

  const confirmed = (attributes: Record<string, string>, triggerSource: PostConfirmationEvent['triggerSource'] = 'PostConfirmation_ConfirmSignUp'): PostConfirmationEvent => ({
    ...base,
    triggerSource,
    userName: attributes.sub ?? 'user',
    request: { userAttributes: attributes },
    response: {},
  });

  beforeEach(async () => {
    const client = createFakeDocumentClient();
    await ensureTable(client, 'triggers-test');
    table = new Table(client, 'triggers-test');
    deps = { users: createRepositories(table).users, ids: ulidSource(clock), clock, logger: new MemoryLogger() };
  });

  it('creates CognitoLink, User and UserContact for a new user, with no role, group or membership', async () => {
    const handler = createPostConfirmationHandler(deps);
    const event = confirmed({ sub: 'sub-1', email: 'New.User@Example.test', name: 'New User' });
    expect(await handler(event)).toBe(event);
    const userId = await deps.users.userIdForSub('sub-1');
    expect(userId).toMatch(/^[0-9A-Z]{26}$/);
    const profile = await deps.users.getProfile(userId ?? '');
    expect(profile?.user).toMatchObject({ displayName: 'New User', isActive: true, cognitoSub: 'sub-1' });
    expect(profile?.contact?.email).toBe('new.user@example.test');
    const raw = await table.get({ PK: `USER#${userId}`, SK: 'PROFILE' });
    expect(raw).not.toHaveProperty('role');
    const memberships = await table.query({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': `USER#${userId}` } });
    expect(memberships.items.map((i) => i.type).sort()).toEqual(['User', 'UserContact']);
  });

  it('uses custom:uid as the user id, and only links a profile the migration already wrote', async () => {
    expect(await ensureProfile(confirmed({ sub: 'sub-2', email: 'a@example.test', 'custom:uid': 'firebaseUid2' }), deps)).toBe('created');
    expect(await deps.users.userIdForSub('sub-2')).toBe('firebaseUid2');

    await deps.users.createProfile({ sub: 'etl-placeholder', userId: 'firebaseUid3', email: 'b@example.test', displayName: 'Migrated', now: clock.now().toISOString() });
    // The ETL writes profiles without a link; drop the placeholder link and cognitoSub to model that.
    await table.delete({ Key: { PK: 'COGNITO#etl-placeholder', SK: 'LINK' } });
    await table.update({ Key: { PK: 'USER#firebaseUid3', SK: 'PROFILE' }, UpdateExpression: 'REMOVE cognitoSub' });
    expect(await ensureProfile(confirmed({ sub: 'sub-3', email: 'b@example.test', 'custom:uid': 'firebaseUid3' }), deps)).toBe('linked');
    expect(await deps.users.userIdForSub('sub-3')).toBe('firebaseUid3');
    expect((await deps.users.getProfile('firebaseUid3'))?.user.displayName).toBe('Migrated');
  });

  it('is idempotent on retries and ignores forgot-password confirmations', async () => {
    const event = confirmed({ sub: 'sub-4', email: 'c@example.test' });
    expect(await ensureProfile(event, deps)).toBe('created');
    const first = await deps.users.userIdForSub('sub-4');
    expect(await ensureProfile(event, deps)).toBe('already_linked');
    expect(await deps.users.userIdForSub('sub-4')).toBe(first);
    expect(await ensureProfile(confirmed({ sub: 'sub-5', email: 'd@example.test' }, 'PostConfirmation_ConfirmForgotPassword'), deps)).toBe('skipped');
    expect(await deps.users.userIdForSub('sub-5')).toBeNull();
    await expect(ensureProfile(confirmed({ sub: 'sub-6' }), deps)).rejects.toThrow(/sub or email/);
  });

  it('derives a display name from name, given/family name or the email', () => {
    expect(displayNameFrom({ name: '  Ana Lopez ' }, 'a@x.test')).toBe('Ana Lopez');
    expect(displayNameFrom({ given_name: 'Ana', family_name: 'Lopez' }, 'a@x.test')).toBe('Ana Lopez');
    expect(displayNameFrom({}, 'ana.lopez@x.test')).toBe('ana.lopez');
    expect(displayNameFrom({ name: 'x'.repeat(200) }, 'a@x.test')).toHaveLength(80);
  });
});

describe('Migrate User: lazy Firebase password migration', () => {
  let firebase: InMemoryFirebaseAuth;
  let logger: MemoryLogger;

  const migration = (userName: string, triggerSource: UserMigrationEvent['triggerSource'], password?: string): UserMigrationEvent => ({
    ...base,
    triggerSource,
    userName,
    request: { password },
    response: {},
  });

  beforeEach(async () => {
    firebase = new InMemoryFirebaseAuth();
    logger = new MemoryLogger();
    await firebase.add({ uid: 'fbUid1', email: 'Player@Example.test', password: 'correct horse', displayName: 'Player One' });
    await firebase.add({ uid: 'fbUid2', email: 'unverified@example.test', password: 'pw-unverified', emailVerified: false });
    await firebase.add({ uid: 'fbUid3', email: 'disabled@example.test', password: 'pw-disabled', disabled: true });
  });

  it('migrates a valid password sign-in with the Firebase uid as custom:uid and no role', async () => {
    const handler = createMigrateUserHandler({ firebase, logger });
    const event = await handler(migration('player@example.test', 'UserMigration_Authentication', 'correct horse'));
    expect(event.response).toEqual({
      userAttributes: { email: 'player@example.test', email_verified: 'true', 'custom:uid': 'fbUid1', name: 'Player One' },
      finalUserStatus: 'CONFIRMED',
      messageAction: 'SUPPRESS',
    });
    const unverified = await handler(migration('unverified@example.test', 'UserMigration_Authentication', 'pw-unverified'));
    expect(unverified.response.userAttributes?.email_verified).toBe('false');
    expect(JSON.stringify(logger.entries)).not.toContain('correct horse');
  });

  it('rejects a wrong password, unknown and disabled accounts and missing passwords with one generic error', async () => {
    const handler = createMigrateUserHandler({ firebase, logger });
    const cases = [
      migration('player@example.test', 'UserMigration_Authentication', 'wrong'),
      migration('nobody@example.test', 'UserMigration_Authentication', 'correct horse'),
      migration('disabled@example.test', 'UserMigration_Authentication', 'pw-disabled'),
      migration('player@example.test', 'UserMigration_Authentication'),
      migration('not-an-email', 'UserMigration_Authentication', 'correct horse'),
    ];
    for (const event of cases) {
      await expect(handler(event)).rejects.toThrow(MigrationRejected);
      expect(event.response.userAttributes).toBeUndefined();
    }
  });

  it('migrates forgot-password with a lookup-capable verifier and rejects it when lookup is unsupported', async () => {
    const event = await createMigrateUserHandler({ firebase, logger })(migration('player@example.test', 'UserMigration_ForgotPassword'));
    expect(event.response.userAttributes?.['custom:uid']).toBe('fbUid1');
    expect(event.response.finalUserStatus).toBeUndefined();

    const rest = new RestFirebaseAuthVerifier('web-api-key', () => Promise.reject(new Error('no network in this test')));
    await expect(rest.lookupByEmail()).rejects.toBeInstanceOf(FirebaseLookupUnsupported);
    await expect(createMigrateUserHandler({ firebase: rest, logger })(migration('player@example.test', 'UserMigration_ForgotPassword'))).rejects.toThrow(MigrationRejected);
  });
});

describe('RestFirebaseAuthVerifier', () => {
  interface Call {
    readonly url: string;
    readonly body: Record<string, unknown>;
  }
  const respond = (status: number, data: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(data) });

  it('signs in with the web API key, then looks up the account with the ID token', async () => {
    const calls: Call[] = [];
    const verifier = new RestFirebaseAuthVerifier('key/1', async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return url.includes('signInWithPassword')
        ? respond(200, { localId: 'fbUid1', idToken: 'id-token' })
        : respond(200, { users: [{ localId: 'fbUid1', email: 'P@Example.test', emailVerified: true, displayName: 'P' }] });
    });
    expect(await verifier.verifyPassword('p@example.test', 'pw')).toEqual({ uid: 'fbUid1', email: 'p@example.test', emailVerified: true, displayName: 'P', disabled: false });
    expect(calls[0].url).toBe('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=key%2F1');
    expect(calls[0].body).toEqual({ email: 'p@example.test', password: 'pw', returnSecureToken: true });
    expect(calls[1].body).toEqual({ idToken: 'id-token' });
  });

  it('maps credential errors to null and other failures to an error', async () => {
    for (const message of ['INVALID_PASSWORD', 'EMAIL_NOT_FOUND', 'INVALID_LOGIN_CREDENTIALS', 'USER_DISABLED : The user account has been disabled.']) {
      const verifier = new RestFirebaseAuthVerifier('k', async () => respond(400, { error: { message } }));
      expect(await verifier.verifyPassword('p@example.test', 'pw'), message).toBeNull();
    }
    const outage = new RestFirebaseAuthVerifier('k', async () => respond(503, { error: { message: 'UNAVAILABLE' } }));
    await expect(outage.verifyPassword('p@example.test', 'pw')).rejects.toThrow(/503/);
    const tooMany = new RestFirebaseAuthVerifier('k', async () => respond(400, { error: { message: 'TOO_MANY_ATTEMPTS_TRY_LATER' } }));
    await expect(tooMany.verifyPassword('p@example.test', 'pw')).rejects.toThrow(/TOO_MANY/);
    expect(() => new RestFirebaseAuthVerifier('')).toThrow();
  });
});

describe('Pre Token Generation: custom:uid and only a verified email', () => {
  const tokenEvent = (attributes: Record<string, string>): PreTokenGenerationV2Event => ({
    ...base,
    version: '2',
    triggerSource: 'TokenGeneration_Authentication',
    userName: 'native-user',
    request: { userAttributes: attributes, groupConfiguration: { groupsToOverride: ['admin'] }, scopes: ['openid'] },
    response: { claimsAndScopeOverrideDetails: null },
  });

  it('adds custom:uid and the email when Cognito reports it verified', async () => {
    const event = await preTokenGenerationHandler(tokenEvent({ sub: 's', email: 'ana@example.test', email_verified: 'true', 'custom:uid': 'legacy-uid' }));
    expect(event.response.claimsAndScopeOverrideDetails).toEqual({
      accessTokenGeneration: { claimsToAddOrOverride: { 'custom:uid': 'legacy-uid', email: 'ana@example.test' }, claimsToSuppress: [] },
    });
  });

  it('never puts an unverified or missing email into the token, and leaves groups to Cognito', () => {
    expect(accessTokenClaims({ email: 'ana@example.test', email_verified: 'false' })).toEqual({});
    expect(accessTokenClaims({ email: 'ana@example.test' })).toEqual({});
    expect(accessTokenClaims({ email_verified: 'true', 'custom:uid': 'u1' })).toEqual({ 'custom:uid': 'u1' });
    const event = preTokenGeneration(tokenEvent({ email: 'ana@example.test', email_verified: 'false' }));
    expect(event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration).toEqual({ claimsToAddOrOverride: {}, claimsToSuppress: ['email'] });
    expect(event.response.claimsAndScopeOverrideDetails).not.toHaveProperty('groupOverrideDetails');
  });
});

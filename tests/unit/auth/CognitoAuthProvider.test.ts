import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Callbacks {
  onSuccess: (session: unknown) => void;
  onFailure: (err: unknown) => void;
  newPasswordRequired: () => void;
}

const sdk = vi.hoisted(() => ({
  authenticate: vi.fn<(username: string, password: string, callbacks: Callbacks) => void>(),
  refresh: vi.fn<(token: string, cb: (err: unknown, session: unknown) => void) => void>(),
  signUp: vi.fn<(username: string, password: string, attrs: unknown[], cb: (err: unknown, result: unknown) => void) => void>(),
  confirm: vi.fn<(code: string, cb: (err: unknown) => void) => void>(),
  userSignOut: vi.fn(),
  setSession: vi.fn(),
  changePassword: vi.fn<(oldPassword: string, newPassword: string, cb: (err: unknown) => void) => void>(),
}));

vi.mock('amazon-cognito-identity-js', () => {
  class CognitoUserPool {
    constructor(readonly data: unknown) {}
    signUp(username: string, password: string, attrs: unknown[], _validation: unknown[], cb: (err: unknown, result: unknown) => void): void {
      sdk.signUp(username, password, attrs, cb);
    }
  }
  class CognitoUser {
    readonly username: string;
    constructor(data: { Username: string }) {
      this.username = data.Username;
    }
    getUsername(): string {
      return this.username;
    }
    setAuthenticationFlowType(): void {}
    authenticateUser(details: { Username: string; Password: string }, callbacks: Callbacks): void {
      sdk.authenticate(details.Username, details.Password, callbacks);
    }
    refreshSession(token: { RefreshToken: string }, cb: (err: unknown, session: unknown) => void): void {
      sdk.refresh(token.RefreshToken, cb);
    }
    confirmRegistration(code: string, _force: boolean, cb: (err: unknown) => void): void {
      sdk.confirm(code, cb);
    }
    signOut(): void {
      sdk.userSignOut();
    }
    setSignInUserSession(session: unknown): void {
      sdk.setSession(session);
    }
    changePassword(oldPassword: string, newPassword: string, cb: (err: unknown) => void): void {
      sdk.changePassword(oldPassword, newPassword, cb);
    }
  }
  class AuthenticationDetails {
    readonly Username: string;
    readonly Password: string;
    constructor(data: { Username: string; Password: string }) {
      this.Username = data.Username;
      this.Password = data.Password;
    }
  }
  class CognitoRefreshToken {
    readonly RefreshToken: string;
    constructor(data: { RefreshToken: string }) {
      this.RefreshToken = data.RefreshToken;
    }
    getToken(): string {
      return this.RefreshToken;
    }
  }
  class CognitoUserAttribute {
    constructor(readonly data: { Name: string; Value: string }) {}
  }
  class CognitoIdToken {
    constructor(readonly data: unknown) {}
  }
  class CognitoAccessToken {
    constructor(readonly data: unknown) {}
  }
  class CognitoUserSession {
    constructor(readonly data: unknown) {}
  }
  return { AuthenticationDetails, CognitoAccessToken, CognitoIdToken, CognitoRefreshToken, CognitoUser, CognitoUserAttribute, CognitoUserPool, CognitoUserSession };
});

import { CognitoAuthProvider, mapCognitoError } from '@/services/auth/CognitoAuthProvider';
import { createMemoryRefreshTokenStore } from '@/services/auth/refreshTokenStore';

const fakeSession = (opts: { access: string; exp: number; refresh: string; sub?: string; email?: string; name?: string }) => ({
  getAccessToken: () => ({ getJwtToken: () => opts.access, getExpiration: () => opts.exp, decodePayload: () => ({ sub: opts.sub ?? 'sub-1' }) }),
  getIdToken: () => ({ decodePayload: () => ({ sub: opts.sub ?? 'sub-1', email: opts.email ?? 'a@b.co', name: opts.name }) }),
  getRefreshToken: () => ({ getToken: () => opts.refresh }),
});

const config = { userPoolId: 'eu-west-1_pool', clientId: 'client-1' };

describe('CognitoAuthProvider', () => {
  beforeEach(() => {
    Object.values(sdk).forEach((fn) => fn.mockReset());
  });

  it('refuses to start without a pool and client id', () => {
    expect(() => new CognitoAuthProvider({ userPoolId: '', clientId: '' })).toThrow(/VITE_COGNITO_USER_POOL_ID/);
  });

  it('signs in with USER_PASSWORD_AUTH and persists only the refresh token', async () => {
    const tokenStore = createMemoryRefreshTokenStore();
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(fakeSession({ access: 'access-1', exp: 2_000, refresh: 'refresh-1', name: 'Ann' })));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0 });

    const session = await provider.signInWithPassword(' Ann@Example.com ', 'secret-pass');

    expect(sdk.authenticate).toHaveBeenCalledWith('ann@example.com', 'secret-pass', expect.anything());
    expect(session).toMatchObject({ sub: 'sub-1', email: 'a@b.co', displayName: 'Ann', accessToken: 'access-1', expiresAtMs: 2_000_000 });
    expect(await tokenStore.load()).toEqual({ username: 'ann@example.com', refreshToken: 'refresh-1' });
    expect(await provider.getAccessToken()).toBe('access-1');
  });

  it('maps Cognito failures to stable codes', async () => {
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onFailure({ code: 'NotAuthorizedException', message: 'Incorrect username or password.' }));
    const provider = new CognitoAuthProvider(config, { tokenStore: createMemoryRefreshTokenStore(), redirectStorage: null });
    await expect(provider.signInWithPassword('a@b.co', 'bad')).rejects.toMatchObject({ code: 'invalid_credentials' });

    expect(mapCognitoError({ code: 'NotAuthorizedException', message: 'User is disabled.' }).code).toBe('user_disabled');
    expect(mapCognitoError({ name: 'UsernameExistsException' }).code).toBe('user_exists');
    expect(mapCognitoError({ code: 'Weird' }).code).toBe('unknown');
  });

  it('refreshes an expiring access token and saves a rotated refresh token', async () => {
    let nowMs = 0;
    const tokenStore = createMemoryRefreshTokenStore();
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(fakeSession({ access: 'access-1', exp: 100, refresh: 'refresh-1' })));
    sdk.refresh.mockImplementation((_t, cb) => cb(null, fakeSession({ access: 'access-2', exp: 10_000, refresh: 'refresh-2' })));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => nowMs });
    await provider.signInWithPassword('a@b.co', 'pw');

    nowMs = 90_000; // 10s before expiry, inside the margin
    expect(await provider.getAccessToken()).toBe('access-2');
    expect(sdk.refresh).toHaveBeenCalledWith('refresh-1', expect.any(Function));
    expect(await tokenStore.load()).toEqual({ username: 'a@b.co', refreshToken: 'refresh-2' });
  });

  it('restores from the stored refresh token and signs out when it was revoked', async () => {
    const tokenStore = createMemoryRefreshTokenStore();
    await tokenStore.save({ username: 'a@b.co', refreshToken: 'stored' });
    sdk.refresh.mockImplementationOnce((_t, cb) => cb(null, fakeSession({ access: 'restored', exp: 10_000, refresh: 'stored' })));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0 });
    expect((await provider.restore())?.accessToken).toBe('restored');

    sdk.refresh.mockImplementationOnce((_t, cb) => cb({ code: 'NotAuthorizedException', message: 'Refresh Token has been revoked' }, null));
    const revoked = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0 });
    expect(await revoked.restore()).toBeNull();
    expect(await tokenStore.load()).toBeNull();
  });

  it('keeps the session and refresh token when a token refresh fails on the network (C-03)', async () => {
    let nowMs = 0;
    const tokenStore = createMemoryRefreshTokenStore();
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(fakeSession({ access: 'access-1', exp: 100, refresh: 'refresh-1' })));
    sdk.refresh.mockImplementationOnce((_t, cb) => cb({ code: 'NetworkError', message: 'Network error' }, null));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => nowMs });
    await provider.signInWithPassword('a@b.co', 'pw');

    nowMs = 90_000; // inside the refresh margin, access token still valid
    expect(await provider.getAccessToken()).toBe('access-1');
    nowMs = 200_000; // access token expired, still offline
    sdk.refresh.mockImplementationOnce((_t, cb) => cb({ code: 'NetworkError', message: 'Network error' }, null));
    expect(await provider.getAccessToken()).toBeNull();
    expect(sdk.userSignOut).not.toHaveBeenCalled();
    expect(await tokenStore.load()).toEqual({ username: 'a@b.co', refreshToken: 'refresh-1' });

    // Signal is back: the next call refreshes with the kept refresh token.
    sdk.refresh.mockImplementationOnce((_t, cb) => cb(null, fakeSession({ access: 'access-2', exp: 10_000, refresh: 'refresh-1' })));
    expect(await provider.getAccessToken()).toBe('access-2');
    expect(sdk.refresh).toHaveBeenLastCalledWith('refresh-1', expect.any(Function));
  });

  it('signs out when a token refresh is refused by Cognito (C-03)', async () => {
    let nowMs = 0;
    const tokenStore = createMemoryRefreshTokenStore();
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(fakeSession({ access: 'access-1', exp: 100, refresh: 'refresh-1' })));
    sdk.refresh.mockImplementationOnce((_t, cb) => cb({ code: 'NotAuthorizedException', message: 'Refresh Token has been revoked' }, null));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => nowMs });
    await provider.signInWithPassword('a@b.co', 'pw');

    nowMs = 90_000;
    expect(await provider.getAccessToken()).toBeNull();
    expect(await tokenStore.load()).toBeNull();
    expect(await provider.getAccessToken()).toBeNull();
  });

  it('keeps the stored refresh token when restoring offline (C-03)', async () => {
    const tokenStore = createMemoryRefreshTokenStore();
    await tokenStore.save({ username: 'a@b.co', refreshToken: 'stored' });
    sdk.refresh.mockImplementationOnce((_t, cb) => cb({ code: 'NetworkError', message: 'Network error' }, null));
    const offline = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0 });
    expect(await offline.restore()).toBeNull();
    expect(await tokenStore.load()).toEqual({ username: 'a@b.co', refreshToken: 'stored' });

    sdk.refresh.mockImplementationOnce((_t, cb) => cb(null, fakeSession({ access: 'restored', exp: 10_000, refresh: 'stored' })));
    const online = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0 });
    expect((await online.restore())?.accessToken).toBe('restored');
  });

  it('reports a sign-up that needs an emailed confirmation code', async () => {
    sdk.signUp.mockImplementation((_u, _p, _a, cb) => cb(null, { userConfirmed: false }));
    sdk.confirm.mockImplementation((_c, cb) => cb(null));
    const provider = new CognitoAuthProvider(config, { tokenStore: createMemoryRefreshTokenStore(), redirectStorage: null });

    await expect(provider.signUp('new@b.co', 'long-password', 'New')).resolves.toEqual({ status: 'confirmation_required', email: 'new@b.co' });
    await expect(provider.confirmSignUp('new@b.co', ' 123456 ')).resolves.toBeUndefined();
    expect(sdk.confirm).toHaveBeenCalledWith('123456', expect.any(Function));
  });

  it('starts Google sign-in with PKCE and rejects a redirect whose state does not match', async () => {
    const stored = new Map<string, string>();
    const redirectStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) };
    const navigate = vi.fn();
    const provider = new CognitoAuthProvider(
      { ...config, domain: 'https://auth.example.com/', redirectUri: 'https://app.example.com/login' },
      { tokenStore: createMemoryRefreshTokenStore(), redirectStorage, navigate, randomBytes: (n) => new Uint8Array(n).fill(7) },
    );
    expect(provider.supportsGoogle).toBe(true);

    await expect(provider.signInWithGoogle()).resolves.toBeNull();
    const url = new URL(String(navigate.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://auth.example.com/oauth2/authorize');
    expect(url.searchParams.get('identity_provider')).toBe('Google');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();

    await expect(provider.completeRedirect('https://app.example.com/login?code=abc&state=wrong')).rejects.toMatchObject({ code: 'invalid_code' });
    // Nothing pending any more: a plain /login visit completes nothing.
    await expect(provider.completeRedirect('https://app.example.com/login')).resolves.toBeNull();
  });

  it('falls back to <origin>/login for redirect_uri on both the authorize URL and the token exchange (#323)', async () => {
    // Production builds set no VITE_COGNITO_REDIRECT_URI (#315), so this fallback is the only path Google sign-in uses.
    const stored = new Map<string, string>();
    const redirectStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) };
    const navigate = vi.fn();
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('{}', { status: 400 }));
    const provider = new CognitoAuthProvider(
      { ...config, domain: 'https://auth.example.com', redirectUri: undefined },
      { tokenStore: createMemoryRefreshTokenStore(), redirectStorage, navigate, fetch: fetchFn, randomBytes: (n) => new Uint8Array(n).fill(7) },
    );
    const expected = `${window.location.origin}/login`;

    await provider.signInWithGoogle();
    const authorize = new URL(String(navigate.mock.calls[0][0]));
    expect(authorize.searchParams.get('redirect_uri')).toBe(expected);

    const state = (JSON.parse(stored.get([...stored.keys()][0]) as string) as { state: string }).state;
    await expect(provider.completeRedirect(`${expected}?code=abc&state=${encodeURIComponent(state)}`)).rejects.toMatchObject({ code: 'invalid_code' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [tokenUrl, init] = fetchFn.mock.calls[0];
    expect(String(tokenUrl)).toBe('https://auth.example.com/oauth2/token');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('redirect_uri')).toBe(expected);
    expect(body.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
    expect(body.get('code')).toBe('abc');
  });

  it('changes the password on the signed-in session and maps Cognito refusals', async () => {
    const provider = new CognitoAuthProvider(config, { tokenStore: createMemoryRefreshTokenStore(), redirectStorage: null, now: () => 0 });
    await expect(provider.changePassword('old-pass', 'new-pass-1')).rejects.toMatchObject({ code: 'not_signed_in' });

    const signedIn = fakeSession({ access: 'access-1', exp: 2_000, refresh: 'refresh-1' });
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(signedIn));
    await provider.signInWithPassword('a@b.co', 'old-pass');

    sdk.changePassword.mockImplementationOnce((_o, _n, cb) => cb(null));
    await expect(provider.changePassword('old-pass', 'new-pass-1')).resolves.toBeUndefined();
    expect(sdk.setSession).toHaveBeenCalledWith(signedIn);
    expect(sdk.changePassword).toHaveBeenCalledWith('old-pass', 'new-pass-1', expect.any(Function));

    sdk.changePassword.mockImplementationOnce((_o, _n, cb) => cb({ code: 'NotAuthorizedException', message: 'Incorrect username or password.' }));
    await expect(provider.changePassword('bad', 'new-pass-1')).rejects.toMatchObject({ code: 'invalid_credentials' });
    sdk.changePassword.mockImplementationOnce((_o, _n, cb) => cb({ code: 'LimitExceededException', message: 'Attempt limit exceeded' }));
    await expect(provider.changePassword('old-pass', 'new-pass-1')).rejects.toMatchObject({ code: 'too_many_attempts' });
  });
  it('revokes the refresh token at Cognito on sign-out, and still signs out when that fails', async () => {
    const tokenStore = createMemoryRefreshTokenStore();
    sdk.authenticate.mockImplementation((_u, _p, cb) => cb.onSuccess(fakeSession({ access: 'access-1', exp: 2_000, refresh: 'refresh-1' })));
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const provider = new CognitoAuthProvider(config, { tokenStore, redirectStorage: null, now: () => 0, fetch: fetchFn });
    await provider.signInWithPassword('ann@example.com', 'secret-pass');

    await provider.signOut();

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://cognito-idp.eu-west-1.amazonaws.com/');
    expect((init?.headers as Record<string, string>)['x-amz-target']).toBe('AWSCognitoIdentityProviderService.RevokeToken');
    expect(JSON.parse(String(init?.body))).toEqual({ Token: 'refresh-1', ClientId: 'client-1' });
    expect(await tokenStore.load()).toBeNull();
    expect(await provider.getAccessToken()).toBeNull();

    fetchFn.mockRejectedValueOnce(new TypeError('offline'));
    await provider.signInWithPassword('ann@example.com', 'secret-pass');
    await expect(provider.signOut()).resolves.toBeUndefined();
    expect(await tokenStore.load()).toBeNull();
  });
});

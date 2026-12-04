// Cognito sign-in (ADR-001 4.4) on amazon-cognito-identity-js.
// - Email + password through USER_PASSWORD_AUTH (the Migrate User trigger needs the plaintext password during
//   the lazy migration window; switch to SRP once it ends).
// - Google through managed login: OAuth authorization code + PKCE, completed on return to the redirect URI.
// - Access/ID tokens live in memory; only the refresh token is persisted, in IndexedDB (refreshTokenStore).
import './cognitoGlobalShim';
import {
  AuthenticationDetails,
  CognitoAccessToken,
  CognitoIdToken,
  CognitoRefreshToken,
  CognitoUser,
  CognitoUserAttribute,
  CognitoUserPool,
  CognitoUserSession,
  type ICognitoStorage,
} from 'amazon-cognito-identity-js';
import {
  AuthProviderError,
  EMAIL_PATTERN,
  decodeJwtPayload,
  type AuthProvider,
  type AuthSession,
  type SignUpResult,
} from './AuthProvider';
import { createRefreshTokenStore, type RefreshTokenStore } from './refreshTokenStore';
import { logger } from '@/utils/logger';

export interface CognitoAuthConfig {
  readonly userPoolId: string;
  readonly clientId: string;
  /** Managed login domain (https://<prefix>.auth.<region>.amazoncognito.com or a custom domain), for Google. */
  readonly domain?: string;
  /** Where managed login returns with `?code=` (default: <origin>/login). */
  readonly redirectUri?: string;
}

export interface CognitoAuthProviderOptions {
  readonly tokenStore?: RefreshTokenStore;
  /** Holds the PKCE verifier and state across the Google redirect. */
  readonly redirectStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  readonly fetch?: typeof fetch;
  readonly navigate?: (url: string) => void;
  readonly now?: () => number;
  readonly randomBytes?: (length: number) => Uint8Array;
}

const REFRESH_MARGIN_MS = 60_000;
const REVOKE_TIMEOUT_MS = 3_000;
const PKCE_KEY = 'courtmastr.cognito.pkce';

/** In-memory storage for the SDK, so it never writes tokens to localStorage. */
export class MemoryCognitoStorage implements ICognitoStorage {
  private readonly items = new Map<string, string>();
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  clear(): void {
    this.items.clear();
  }
}

const COGNITO_ERROR_CODES: Record<string, string> = {
  NotAuthorizedException: 'invalid_credentials',
  UserNotFoundException: 'invalid_credentials',
  UsernameExistsException: 'user_exists',
  InvalidPasswordException: 'weak_password',
  InvalidParameterException: 'invalid_email',
  UserNotConfirmedException: 'user_not_confirmed',
  TooManyRequestsException: 'too_many_attempts',
  TooManyFailedAttemptsException: 'too_many_attempts',
  LimitExceededException: 'too_many_attempts',
  CodeMismatchException: 'invalid_code',
  ExpiredCodeException: 'invalid_code',
  NetworkError: 'network',
};

export const mapCognitoError = (error: unknown): AuthProviderError => {
  if (error instanceof AuthProviderError) return error;
  const candidate = (error ?? {}) as { code?: string; name?: string; message?: string };
  const key = candidate.code ?? candidate.name ?? '';
  const message = candidate.message ?? 'Cognito request failed';
  if (key === 'NotAuthorizedException' && /disabled/i.test(message)) return new AuthProviderError('user_disabled', message, { cause: error });
  return new AuthProviderError(COGNITO_ERROR_CODES[key] ?? 'unknown', message, { cause: error });
};

/** Cognito refused the refresh token or the user (revoked, expired, disabled, deleted): the session is over. */
const isDefinitiveAuthFailure = (error: unknown): boolean => {
  const code = mapCognitoError(error).code;
  return code === 'invalid_credentials' || code === 'user_disabled';
};

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const defaultRandomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length));

export class CognitoAuthProvider implements AuthProvider {
  readonly kind = 'cognito' as const;
  readonly personas = [] as const;

  private readonly pool: CognitoUserPool;
  private readonly storage = new MemoryCognitoStorage();
  private readonly tokenStore: RefreshTokenStore;
  private readonly redirectStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  private readonly fetchFn: typeof fetch;
  private readonly navigate: (url: string) => void;
  private readonly now: () => number;
  private readonly randomBytes: (length: number) => Uint8Array;
  private user: CognitoUser | null = null;
  private session: CognitoUserSession | null = null;
  private refreshing: Promise<CognitoUserSession> | null = null;

  constructor(
    private readonly config: CognitoAuthConfig,
    options: CognitoAuthProviderOptions = {},
  ) {
    if (!config.userPoolId || !config.clientId) throw new AuthProviderError('not_configured', 'VITE_COGNITO_USER_POOL_ID and VITE_COGNITO_CLIENT_ID are required');
    this.pool = new CognitoUserPool({ UserPoolId: config.userPoolId, ClientId: config.clientId, Storage: this.storage });
    this.tokenStore = options.tokenStore ?? createRefreshTokenStore();
    this.redirectStorage = options.redirectStorage === undefined ? (typeof window !== 'undefined' ? window.sessionStorage : null) : options.redirectStorage;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.navigate = options.navigate ?? ((url) => window.location.assign(url));
    this.now = options.now ?? (() => Date.now());
    this.randomBytes = options.randomBytes ?? defaultRandomBytes;
  }

  get supportsGoogle(): boolean {
    return Boolean(this.config.domain);
  }

  async restore(): Promise<AuthSession | null> {
    const stored = await this.tokenStore.load();
    if (!stored) return null;
    this.user = this.newUser(stored.username);
    try {
      this.session = await this.refresh(stored.refreshToken);
      return this.toAuthSession(this.session);
    } catch (err) {
      if (isDefinitiveAuthFailure(err)) {
        // Revoked or expired refresh token: signed out.
        await this.clearSession();
        return null;
      }
      // C-03: offline or Cognito unreachable. Keep the stored refresh token so the next load can restore.
      logger.warn('Session restore failed; keeping the stored session for a later retry:', err);
      this.user = null;
      return null;
    }
  }

  signInWithPassword(email: string, password: string): Promise<AuthSession> {
    const username = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(username)) return Promise.reject(new AuthProviderError('invalid_email', 'Invalid email'));
    const user = this.newUser(username);
    user.setAuthenticationFlowType('USER_PASSWORD_AUTH');
    return new Promise<AuthSession>((resolve, reject) => {
      user.authenticateUser(new AuthenticationDetails({ Username: username, Password: password }), {
        onSuccess: (session) => {
          this.user = user;
          void this.adopt(user.getUsername(), session).then(resolve, reject);
        },
        onFailure: (err: unknown) => reject(mapCognitoError(err)),
        newPasswordRequired: () => reject(new AuthProviderError('password_reset_required', 'A new password is required. Use "Forgot password".')),
        mfaRequired: () => reject(new AuthProviderError('mfa_unsupported', 'Multi-factor sign-in is not supported yet')),
        totpRequired: () => reject(new AuthProviderError('mfa_unsupported', 'Multi-factor sign-in is not supported yet')),
      });
    });
  }

  signUp(email: string, password: string, displayName: string): Promise<SignUpResult> {
    const username = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(username)) return Promise.reject(new AuthProviderError('invalid_email', 'Invalid email'));
    const attributes = [new CognitoUserAttribute({ Name: 'email', Value: username })];
    if (displayName.trim()) attributes.push(new CognitoUserAttribute({ Name: 'name', Value: displayName.trim() }));
    return new Promise<SignUpResult>((resolve, reject) => {
      this.pool.signUp(username, password, attributes, [], (err, result) => {
        if (err || !result) {
          reject(mapCognitoError(err));
          return;
        }
        if (!result.userConfirmed) {
          resolve({ status: 'confirmation_required', email: username });
          return;
        }
        this.signInWithPassword(username, password).then(
          (session) => resolve({ status: 'signed_in', session: { ...session, displayName: displayName.trim() || session.displayName } }),
          reject,
        );
      });
    });
  }

  confirmSignUp(email: string, code: string): Promise<void> {
    const user = this.newUser(email.trim().toLowerCase());
    return new Promise<void>((resolve, reject) => {
      user.confirmRegistration(code.trim(), true, (err) => (err ? reject(mapCognitoError(err)) : resolve()));
    });
  }

  async signInWithGoogle(): Promise<AuthSession | null> {
    if (!this.config.domain) throw new AuthProviderError('google_unavailable', 'VITE_COGNITO_DOMAIN is not set');
    const verifier = base64Url(this.randomBytes(32));
    const state = base64Url(this.randomBytes(16));
    const challenge = base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    this.redirectStorage?.setItem(PKCE_KEY, JSON.stringify({ verifier, state }));
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri(),
      identity_provider: 'Google',
      scope: 'openid email profile aws.cognito.signin.user.admin',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    this.navigate(`${this.config.domain.replace(/\/$/, '')}/oauth2/authorize?${params.toString()}`);
    return null;
  }

  async completeRedirect(url: string): Promise<AuthSession | null> {
    const parsed = new URL(url);
    const code = parsed.searchParams.get('code');
    const state = parsed.searchParams.get('state');
    const oauthError = parsed.searchParams.get('error');
    const pending = this.readPkce();
    if (!pending || (!code && !oauthError)) return null;
    this.redirectStorage?.removeItem(PKCE_KEY);
    if (oauthError) throw new AuthProviderError('google_cancelled', parsed.searchParams.get('error_description') ?? oauthError);
    if (!code || state !== pending.state) throw new AuthProviderError('invalid_code', 'Sign-in response did not match this browser');
    if (!this.config.domain) throw new AuthProviderError('google_unavailable', 'VITE_COGNITO_DOMAIN is not set');
    let response: Response;
    try {
      response = await this.fetchFn(`${this.config.domain.replace(/\/$/, '')}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: this.config.clientId,
          code,
          redirect_uri: this.redirectUri(),
          code_verifier: pending.verifier,
        }).toString(),
      });
    } catch (cause) {
      throw new AuthProviderError('network', 'Could not reach Cognito', { cause });
    }
    if (!response.ok) throw new AuthProviderError('invalid_code', `Token exchange failed (${response.status})`);
    const tokens = (await response.json()) as { id_token?: string; access_token?: string; refresh_token?: string };
    if (!tokens.access_token || !tokens.id_token || !tokens.refresh_token) throw new AuthProviderError('invalid_code', 'Token exchange returned no tokens');
    const session = new CognitoUserSession({
      IdToken: new CognitoIdToken({ IdToken: tokens.id_token }),
      AccessToken: new CognitoAccessToken({ AccessToken: tokens.access_token }),
      RefreshToken: new CognitoRefreshToken({ RefreshToken: tokens.refresh_token }),
    });
    const username = String(decodeJwtPayload(tokens.access_token).username ?? decodeJwtPayload(tokens.access_token).sub ?? '');
    this.user = this.newUser(username);
    return this.adopt(username, session);
  }

  async getAccessToken(): Promise<string | null> {
    if (!this.session || !this.user) return null;
    const expiresAtMs = this.session.getAccessToken().getExpiration() * 1000;
    if (expiresAtMs - REFRESH_MARGIN_MS > this.now()) return this.session.getAccessToken().getJwtToken();
    const current = this.session;
    try {
      this.session = await this.refresh(current.getRefreshToken().getToken());
      return this.session.getAccessToken().getJwtToken();
    } catch (err) {
      if (isDefinitiveAuthFailure(err)) {
        await this.clearSession();
        return null;
      }
      // C-03: a network/unknown failure keeps the session and refresh token; the next call retries the refresh.
      logger.warn('Token refresh failed; keeping the session for a retry:', err);
      return expiresAtMs > this.now() ? current.getAccessToken().getJwtToken() : null;
    }
  }

  async signOut(): Promise<void> {
    await this.revokeRefreshToken();
    await this.clearSession();
  }

  /** Drops the local session. Used alone when Cognito already refused the refresh token. */
  private async clearSession(): Promise<void> {
    this.user?.signOut();
    this.user = null;
    this.session = null;
    this.refreshing = null;
    this.storage.clear();
    await this.tokenStore.clear();
  }

  /**
   * Best effort: revokes the refresh token at Cognito so a copied token stops working after sign-out. A failure
   * (offline, already revoked) never blocks the local sign-out.
   */
  private async revokeRefreshToken(): Promise<void> {
    const token = this.session?.getRefreshToken().getToken() ?? (await this.tokenStore.load().catch(() => null))?.refreshToken;
    const region = this.config.userPoolId.split('_')[0];
    if (!token || !region) return;
    // AbortController, not AbortSignal.timeout: iOS 15 WebViews lack the latter.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REVOKE_TIMEOUT_MS);
    try {
      const response = await this.fetchFn(`https://cognito-idp.${region}.amazonaws.com/`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.RevokeToken' },
        body: JSON.stringify({ Token: token, ClientId: this.config.clientId }),
        signal: abort.signal,
      });
      if (!response.ok) logger.warn(`Refresh token revocation was refused (${response.status}); signing out locally`);
    } catch (err) {
      logger.warn('Refresh token revocation failed; signing out locally:', err);
    } finally {
      clearTimeout(timer);
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    // getAccessToken refreshes an expiring session first; Cognito needs a valid access token for the change.
    await this.getAccessToken();
    const user = this.user;
    const session = this.session;
    if (!user || !session) throw new AuthProviderError('not_signed_in', 'Not signed in');
    // A Google or restored session was not created by authenticateUser, so the SDK user does not hold it yet.
    user.setSignInUserSession(session);
    await new Promise<void>((resolve, reject) => {
      user.changePassword(currentPassword, newPassword, (err) => (err ? reject(mapCognitoError(err)) : resolve()));
    });
  }

  private newUser(username: string): CognitoUser {
    return new CognitoUser({ Username: username, Pool: this.pool, Storage: this.storage });
  }

  private refresh(refreshToken: string): Promise<CognitoUserSession> {
    if (this.refreshing) return this.refreshing;
    const user = this.user;
    if (!user) return Promise.reject(new AuthProviderError('invalid_credentials', 'Not signed in'));
    this.refreshing = new Promise<CognitoUserSession>((resolve, reject) => {
      user.refreshSession(new CognitoRefreshToken({ RefreshToken: refreshToken }), (err: unknown, session: CognitoUserSession | null) => {
        if (err || !session) {
          reject(mapCognitoError(err));
          return;
        }
        // Refresh-token rotation: persist the new one when Cognito issued it.
        const rotated = session.getRefreshToken()?.getToken() || refreshToken;
        void this.tokenStore.save({ username: user.getUsername(), refreshToken: rotated });
        resolve(session);
      });
    }).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async adopt(username: string, session: CognitoUserSession): Promise<AuthSession> {
    this.session = session;
    await this.tokenStore.save({ username, refreshToken: session.getRefreshToken().getToken() });
    return this.toAuthSession(session);
  }

  private toAuthSession(session: CognitoUserSession): AuthSession {
    const id = session.getIdToken().decodePayload() as Record<string, unknown>;
    const access = session.getAccessToken();
    return {
      sub: String(id.sub ?? access.decodePayload().sub ?? ''),
      email: String(id.email ?? ''),
      displayName: typeof id.name === 'string' ? id.name : undefined,
      accessToken: access.getJwtToken(),
      expiresAtMs: access.getExpiration() * 1000,
    };
  }

  private redirectUri(): string {
    return this.config.redirectUri ?? `${window.location.origin}/login`;
  }

  private readPkce(): { verifier: string; state: string } | null {
    try {
      const raw = this.redirectStorage?.getItem(PKCE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { verifier?: unknown; state?: unknown };
      return typeof parsed.verifier === 'string' && typeof parsed.state === 'string' ? { verifier: parsed.verifier, state: parsed.state } : null;
    } catch {
      return null;
    }
  }
}

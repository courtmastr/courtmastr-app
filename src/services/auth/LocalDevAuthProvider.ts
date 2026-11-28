// Local stack sign-in (ADR-001 4.7): the API's dev token issuer (`POST /__dev/token`) mints Cognito-shaped tokens
// for a persona. No password check and no AWS account; refuses to exist in production builds (see auth/index.ts).
// The SPA sends only the persona's subject and email, never groups: the local user directory owns those, as
// Cognito would (they are bootstrapped by the API seed or changed through PUT /users/{id}/platform-role).
import {
  AuthProviderError,
  EMAIL_PATTERN,
  MIN_PASSWORD_LENGTH,
  jwtExpiryMs,
  type AuthProvider,
  type AuthSession,
  type DevPersona,
  type SignUpResult,
} from './AuthProvider';

const PERSONA_STORAGE_KEY = 'courtmastr.dev.persona';
/** Re-issue the token this long before it expires. */
const REFRESH_MARGIN_MS = 60_000;

/** The personas `npm run api:seed:e2e` creates (and their seeded roles), for the dev quick-login list. */
export const DEV_PERSONAS: readonly DevPersona[] = [
  { email: 'admin@courtmastr.com', label: 'Platform admin', description: 'Cognito group admin: every org and tournament' },
  { email: 'organizer@courtmastr.com', label: 'Org organizer', description: 'Organizer of the demo club org' },
  { email: 'scorekeeper@courtmastr.com', label: 'Scorekeeper', description: 'Scorekeeper of the seeded tournament' },
  { email: 'checkin@courtmastr.com', label: 'Check-in desk', description: 'Check-in member of the seeded tournament' },
  { email: 'player@courtmastr.com', label: 'Player', description: 'Signed-in user with no staff role' },
];

interface StoredPersona {
  readonly sub: string;
  readonly email: string;
  readonly displayName?: string;
}

/** The dev issuer's subject for an email: lowercase, `[a-z0-9_-]` only (the issuer's `sub` pattern). */
export const personaSubject = (email: string): string =>
  `dev-${email.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 128);

export interface LocalDevAuthProviderOptions {
  /** Origin of the dev issuer; empty means the page origin (Vite proxies `/__dev` to the API). */
  readonly baseUrl?: string;
  readonly storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export class LocalDevAuthProvider implements AuthProvider {
  readonly kind = 'local' as const;
  readonly supportsGoogle = false;
  readonly personas = DEV_PERSONAS;

  private session: AuthSession | null = null;
  private pending: Promise<AuthSession> | null = null;
  private readonly baseUrl: string;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: LocalDevAuthProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
    this.storage = options.storage === undefined ? (typeof window !== 'undefined' ? window.localStorage : null) : options.storage;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  async restore(): Promise<AuthSession | null> {
    const persona = this.readPersona();
    if (!persona) return null;
    try {
      return await this.issue(persona);
    } catch (error) {
      // The local API is down or the persona was disabled: start signed out rather than half signed in.
      this.clearPersona();
      throw error;
    }
  }

  async signInWithPassword(email: string, password: string): Promise<AuthSession> {
    const normalized = email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(normalized)) throw new AuthProviderError('invalid_email', 'Invalid email');
    if (!password) throw new AuthProviderError('invalid_credentials', 'Password is required');
    const session = await this.issue({ sub: personaSubject(normalized), email: normalized });
    this.writePersona({ sub: session.sub, email: session.email });
    return session;
  }

  async signUp(email: string, password: string, displayName: string): Promise<SignUpResult> {
    if (password.length < MIN_PASSWORD_LENGTH) throw new AuthProviderError('weak_password', 'Password too short');
    const session = await this.signInWithPassword(email, password);
    const named: AuthSession = { ...session, displayName: displayName.trim() || undefined };
    this.session = named;
    this.writePersona({ sub: named.sub, email: named.email, displayName: named.displayName });
    return { status: 'signed_in', session: named };
  }

  async confirmSignUp(): Promise<void> {
    // The dev issuer has no confirmation step.
  }

  async signInWithGoogle(): Promise<AuthSession | null> {
    throw new AuthProviderError('google_unavailable', 'Google sign-in needs the Cognito provider');
  }

  async completeRedirect(): Promise<AuthSession | null> {
    return null;
  }

  async getAccessToken(): Promise<string | null> {
    if (this.session && this.session.expiresAtMs - REFRESH_MARGIN_MS > this.now()) return this.session.accessToken;
    const persona = this.session ? { sub: this.session.sub, email: this.session.email, displayName: this.session.displayName } : this.readPersona();
    if (!persona) return null;
    return (await this.issue(persona)).accessToken;
  }

  async signOut(): Promise<void> {
    this.session = null;
    this.pending = null;
    this.clearPersona();
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    // The dev issuer checks no passwords; an empty current password still fails so the error path can be exercised.
    if (!this.session && !this.readPersona()) throw new AuthProviderError('not_signed_in', 'Not signed in');
    if (!currentPassword) throw new AuthProviderError('invalid_credentials', 'Current password is required');
    if (newPassword.length < MIN_PASSWORD_LENGTH) throw new AuthProviderError('weak_password', 'Password too short');
  }

  private issue(persona: StoredPersona): Promise<AuthSession> {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      let response: Response;
      try {
        response = await this.fetchFn(`${this.baseUrl}/__dev/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sub: persona.sub, email: persona.email }),
        });
      } catch (cause) {
        throw new AuthProviderError('network', 'The local API (npm run api:dev) is not reachable', { cause });
      }
      if (response.status === 403) throw new AuthProviderError('user_disabled', 'Persona disabled');
      if (!response.ok) throw new AuthProviderError('not_configured', `Dev token issuer answered ${response.status}`);
      const body = (await response.json()) as { accessToken?: unknown; expiresIn?: unknown };
      if (typeof body.accessToken !== 'string') throw new AuthProviderError('not_configured', 'Dev token issuer answered without a token');
      const fallbackExpiry = this.now() + (typeof body.expiresIn === 'number' ? body.expiresIn * 1000 : 3_600_000);
      const session: AuthSession = {
        sub: persona.sub,
        email: persona.email,
        displayName: persona.displayName,
        accessToken: body.accessToken,
        expiresAtMs: jwtExpiryMs(body.accessToken, fallbackExpiry),
      };
      this.session = session;
      return session;
    })();
    return this.pending.finally(() => {
      this.pending = null;
    });
  }

  private readPersona(): StoredPersona | null {
    try {
      const raw = this.storage?.getItem(PERSONA_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<StoredPersona>;
      if (typeof parsed.sub !== 'string' || typeof parsed.email !== 'string') return null;
      return { sub: parsed.sub, email: parsed.email, displayName: typeof parsed.displayName === 'string' ? parsed.displayName : undefined };
    } catch {
      return null;
    }
  }

  private writePersona(persona: StoredPersona): void {
    try {
      this.storage?.setItem(PERSONA_STORAGE_KEY, JSON.stringify(persona));
    } catch {
      // Storage can be unavailable (private mode); the session still works until reload.
    }
  }

  private clearPersona(): void {
    try {
      this.storage?.removeItem(PERSONA_STORAGE_KEY);
    } catch {
      // ignore: nothing to clear
    }
  }
}

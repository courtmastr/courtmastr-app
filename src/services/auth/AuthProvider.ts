// Sign-in abstraction (ADR-001 4.4, E8). The SPA never decides a role: a provider only proves who the user is and
// hands out an access token; roles and memberships come from GET /me.

export type AuthProviderKind = 'local' | 'cognito';

export interface AuthSession {
  /** Stable subject of the identity provider (Cognito `sub`, or the dev persona). */
  readonly sub: string;
  readonly email: string;
  /** Display name the provider knows (Cognito `name`, Google profile), used only to create the /me profile. */
  readonly displayName?: string;
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

export type SignUpResult =
  | { readonly status: 'signed_in'; readonly session: AuthSession }
  | { readonly status: 'confirmation_required'; readonly email: string };

export interface DevPersona {
  readonly email: string;
  readonly label: string;
  readonly description: string;
}

export interface AuthProvider {
  readonly kind: AuthProviderKind;
  readonly supportsGoogle: boolean;
  /** Dev-only quick logins (LocalDevAuthProvider). Empty for real identity providers. */
  readonly personas: readonly DevPersona[];
  /** Restores a session after a reload (refresh token or dev persona), or null when signed out. */
  restore(): Promise<AuthSession | null>;
  signInWithPassword(email: string, password: string): Promise<AuthSession>;
  signUp(email: string, password: string, displayName: string): Promise<SignUpResult>;
  /** Confirms a sign-up with the emailed code (providers that need it). */
  confirmSignUp(email: string, code: string): Promise<void>;
  /** Starts Google sign-in. Redirect-based providers navigate away and resolve null. */
  signInWithGoogle(): Promise<AuthSession | null>;
  /** Completes a redirect sign-in when the current URL carries its result; null when there is nothing to complete. */
  completeRedirect(url: string): Promise<AuthSession | null>;
  /** A valid access token, refreshed when it is about to expire; null when signed out. */
  getAccessToken(): Promise<string | null>;
  signOut(): Promise<void>;
  /** Changes the signed-in user's password; rejects with `invalid_credentials` when the current one is wrong. */
  changePassword(currentPassword: string, newPassword: string): Promise<void>;
}

/** Shortest password the app accepts (sign-up and password change). */
export const MIN_PASSWORD_LENGTH = 8;

/** Error with a stable code for the sign-in UI to translate. */
export class AuthProviderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    if (options?.cause !== undefined) Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false });
    this.name = 'AuthProviderError';
  }
}

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  invalid_credentials: 'Invalid email or password',
  invalid_email: 'Please enter a valid email address',
  weak_password: 'Password should be at least 8 characters',
  user_exists: 'This email is already registered',
  user_not_confirmed: 'Confirm your email address before signing in',
  user_disabled: 'This account has been disabled',
  too_many_attempts: 'Too many failed attempts. Please try again later',
  network: 'Network error. Please check your internet connection and try again',
  not_configured: 'Sign-in is not configured for this deployment',
  google_cancelled: 'Google sign-in was cancelled',
  google_unavailable: 'Google sign-in is not available here',
  invalid_code: 'That confirmation code is not valid',
};

export const authErrorMessage = (error: unknown): string => {
  if (error instanceof AuthProviderError) return AUTH_ERROR_MESSAGES[error.code] ?? error.message;
  if (error instanceof Error && error.message) return `Authentication failed (${error.message})`;
  return 'Authentication failed';
};

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Decodes a JWT payload without verifying it (the API verifies; the SPA only reads `exp` and profile claims). */
export const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const part = token.split('.')[1];
  if (!part) return {};
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    const json = decodeURIComponent(
      Array.from(atob(base64))
        .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
        .join(''),
    );
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** Expiry of a JWT in ms, or `fallbackMs` when the token carries none. */
export const jwtExpiryMs = (token: string, fallbackMs: number): number => {
  const exp = decodeJwtPayload(token).exp;
  return typeof exp === 'number' ? exp * 1000 : fallbackMs;
};

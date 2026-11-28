// Verifies legacy Firebase Auth credentials for the Migrate User trigger (O16: lazy migration). Injectable so the
// trigger is tested without Google: `RestFirebaseAuthVerifier` calls the Identity Toolkit REST API with the project's
// web API key, `InMemoryFirebaseAuth` is the local fake.
import { scrypt as scryptCallback, timingSafeEqual, randomBytes } from 'node:crypto';
import { normalizeEmail } from '@courtmastr/services-api';

export interface FirebaseAccount {
  readonly uid: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName?: string;
  readonly disabled: boolean;
}

export class FirebaseLookupUnsupported extends Error {
  constructor() {
    super('Looking up Firebase accounts by email needs admin credentials, which this verifier does not have');
    this.name = 'FirebaseLookupUnsupported';
  }
}

export interface FirebaseAuthVerifier {
  /** The account when the email/password pair is valid, otherwise null (wrong password, unknown email). */
  verifyPassword(email: string, password: string): Promise<FirebaseAccount | null>;
  /** The account for a forgot-password migration; FirebaseLookupUnsupported when the verifier cannot look up. */
  lookupByEmail(email: string): Promise<FirebaseAccount | null>;
}

type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const IDENTITY_TOOLKIT = 'https://identitytoolkit.googleapis.com/v1';
/** Identity Toolkit error messages that mean "these credentials are not valid" rather than an outage. */
const BAD_CREDENTIALS = /^(EMAIL_NOT_FOUND|INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS|INVALID_EMAIL|MISSING_PASSWORD|USER_DISABLED)/;

/**
 * accounts:signInWithPassword with the web API key, then accounts:lookup with the returned ID token for the
 * verified/disabled flags. The ID token is used only for that lookup and never stored. Email lookup without a password
 * needs a service account (admin API), which is not wired here.
 */
export class RestFirebaseAuthVerifier implements FirebaseAuthVerifier {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {
    if (!apiKey) throw new Error('Firebase web API key is required');
  }

  private async post(method: string, body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    const res = await this.fetchImpl(`${IDENTITY_TOOLKIT}/${method}?key=${encodeURIComponent(this.apiKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { ok: res.ok, status: res.status, data: (await res.json()) as Record<string, unknown> };
  }

  async verifyPassword(email: string, password: string): Promise<FirebaseAccount | null> {
    const signIn = await this.post('accounts:signInWithPassword', { email, password, returnSecureToken: true });
    if (!signIn.ok) {
      const message = String((signIn.data.error as { message?: unknown } | undefined)?.message ?? '');
      if (signIn.status === 400 && BAD_CREDENTIALS.test(message)) return null;
      throw new Error(`Firebase sign-in failed (${signIn.status} ${message})`);
    }
    const idToken = signIn.data.idToken;
    if (typeof idToken !== 'string') throw new Error('Firebase sign-in returned no ID token');
    const lookup = await this.post('accounts:lookup', { idToken });
    const user = (lookup.data.users as Record<string, unknown>[] | undefined)?.[0];
    if (!lookup.ok || !user || typeof user.localId !== 'string') throw new Error(`Firebase account lookup failed (${lookup.status})`);
    return {
      uid: user.localId,
      email: normalizeEmail(typeof user.email === 'string' ? user.email : email),
      emailVerified: user.emailVerified === true,
      displayName: typeof user.displayName === 'string' ? user.displayName : undefined,
      disabled: user.disabled === true,
    };
  }

  lookupByEmail(): Promise<FirebaseAccount | null> {
    return Promise.reject(new FirebaseLookupUnsupported());
  }
}

const hashPassword = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => scryptCallback(password, salt, 32, { N: 1024, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))));

/** Local fake for the dev runner and the tests. Passwords are kept as scrypt hashes, never in plain text. */
export class InMemoryFirebaseAuth implements FirebaseAuthVerifier {
  private readonly accounts = new Map<string, { account: FirebaseAccount; salt: Buffer; hash: Buffer }>();

  async add(account: Omit<FirebaseAccount, 'disabled' | 'emailVerified'> & { password: string; emailVerified?: boolean; disabled?: boolean }): Promise<void> {
    const salt = randomBytes(16);
    const email = normalizeEmail(account.email);
    this.accounts.set(email, {
      account: { uid: account.uid, email, emailVerified: account.emailVerified ?? true, displayName: account.displayName, disabled: account.disabled ?? false },
      salt,
      hash: await hashPassword(account.password, salt),
    });
  }

  async verifyPassword(email: string, password: string): Promise<FirebaseAccount | null> {
    const entry = this.accounts.get(normalizeEmail(email));
    if (!entry) {
      await hashPassword(password, randomBytes(16));
      return null;
    }
    return timingSafeEqual(await hashPassword(password, entry.salt), entry.hash) ? entry.account : null;
  }

  async lookupByEmail(email: string): Promise<FirebaseAccount | null> {
    return this.accounts.get(normalizeEmail(email))?.account ?? null;
  }
}

// Volunteer sessions (ADR-001 4.4, DDB sections 1 and 5.6, SEC-04/05/08):
// - issue: PIN exchange behind three failure buckets (PINIPT 5 / PINIP 10 / PIN 20 per 15 min). The PIN bucket also
//   locks the tournament role for 15 min and raises an organizer alert. Wrong PIN, unknown tournament and disabled
//   role are the same 401 problem and take the same time. A scorekeeper who presents the tournament's signed court
//   QR code counts in PINQR (10 per 15 min) instead of PIN and is not stopped by the role lock, so someone hammering the public form
//   cannot lock out the scorekeepers standing at the courts.
// - verify: signature, expiry, kiosk/role consistency, the VSESS item (sign-out) and the current pinRevision
//   (rotation and revocation). Lookups are cached per warm container and invalidated by this container's writes.
// - refresh: a new 2 h token for the same session, never past refreshableUntil (issue + 12 h).
import type { VolunteerSessionClaims, VolunteerTokenVerifier } from '../auth/verifiers';
import { keys } from '../data/keys';
import type { Repositories } from '../data/repositories';
import type { VolunteerRole, VolunteerSecretRecord, VolunteerSessionRecord } from '../data/repositories/volunteer';
import { isConditionalCheckFailed, type Table } from '../data/table';
import { ApiError } from '../http/problem';
import type { Clock, IdSource } from '../ids';
import type { AppLogger } from '../logging';
import type { MembershipCache } from '../middleware/membership-cache';
import type { SecretProvider } from '../secrets';
import type { PinHasher } from './pin';
import { REFRESH_WINDOW_MS, TOKEN_TTL_MS, signVolunteerToken, verifyVolunteerTokenSignature, type VolunteerMode } from './token';

export const PIN_FAILURE_WINDOW_SECONDS = 900;
export const PIN_LOCK_SECONDS = 900;

/**
 * Failure buckets, DDB section 5.6 / spec issueVolunteerSession notes (R14). The tournament bucket is per pinRevision,
 * so setting a new PIN (which bumps the revision) starts a fresh count and really does unlock the role.
 */
export const PIN_BUCKETS = [
  { bucket: 'PINIPT', limit: 5, subject: (ip: string, t: string, role: string): string => `${ip}:t:${t}:${role}` },
  { bucket: 'PINIP', limit: 10, subject: (ip: string): string => ip },
  { bucket: 'PIN', limit: 20, subject: (_ip: string, t: string, role: string, revision: number): string => `t:${t}:${role}:r${revision}` },
] as const;

/** The tournament bucket for exchanges that carry a valid court QR code (`IssueInput.onSite`); it replaces PIN. */
export const PIN_ON_SITE_BUCKET = {
  bucket: 'PINQR',
  limit: 10,
  subject: (_ip: string, t: string, role: string, revision: number): string => `t:${t}:${role}:r${revision}`,
} as const;

export interface IssueInput {
  readonly tournamentId: string;
  readonly role: VolunteerRole;
  readonly pin: string;
  readonly mode: VolunteerMode;
  readonly deviceLabel?: string;
  /** Hashed source IP (never the raw address). */
  readonly ipHash: string;
  /** The request carried a valid, unexpired court QR code of this tournament (scorekeeper only). */
  readonly onSite?: boolean;
}

export interface IssuedSession {
  readonly token: string;
  readonly session: VolunteerSessionRecord;
  readonly expiresAtMs: number;
}

export interface VolunteerSessionDeps {
  readonly table: Table;
  readonly repos: Repositories;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly secrets: SecretProvider;
  readonly pins: PinHasher;
  readonly cache: MembershipCache;
  readonly logger: AppLogger;
}

export const volunteerCacheKeys = {
  secret: (t: string, role: string): string => `vsec:${t}:${role}`,
  session: (t: string, sid: string): string => `vsess:${t}:${sid}`,
};

const invalidPin = (): ApiError =>
  new ApiError(401, 'INVALID_PIN', { detail: 'The tournament, role or PIN is not valid.', headers: { 'www-authenticate': 'Bearer' } });

const pinLocked = (retryAfterSeconds: number): ApiError =>
  new ApiError(429, 'PIN_LOCKED', {
    detail: 'Too many failed PIN attempts. Try again later or ask an organizer.',
    headers: { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSeconds))) },
  });

export class VolunteerSessions implements VolunteerTokenVerifier {
  constructor(private readonly deps: VolunteerSessionDeps) {}

  /** The signing key and any previous keys (whitespace-separated in the secret), current first. */
  private async signingKeys(): Promise<string[]> {
    const raw = await this.deps.secrets.get('volunteerSessionKey');
    const parsed = raw.split(/\s+/).filter((k) => k.length >= 32);
    if (parsed.length === 0) throw new Error('volunteerSessionKey has no usable key');
    return parsed;
  }

  private cachedSecret(tournamentId: string, role: VolunteerRole): Promise<VolunteerSecretRecord | null> {
    return this.deps.cache.get(volunteerCacheKeys.secret(tournamentId, role), () => this.deps.repos.volunteer.getSecret(tournamentId, role, { consistent: true }));
  }

  private cachedSession(tournamentId: string, sessionId: string): Promise<VolunteerSessionRecord | null> {
    return this.deps.cache.get(volunteerCacheKeys.session(tournamentId, sessionId), () =>
      this.deps.repos.volunteer.getSession(tournamentId, sessionId, { consistent: true }),
    );
  }

  /** Called after any write that changes a secret or ends a session in this container. */
  invalidate(tournamentId: string, role?: VolunteerRole, sessionId?: string): void {
    if (role) this.deps.cache.invalidate(volunteerCacheKeys.secret(tournamentId, role));
    if (sessionId) this.deps.cache.invalidate(volunteerCacheKeys.session(tournamentId, sessionId));
  }

  async verify(token: string): Promise<VolunteerSessionClaims> {
    const now = this.deps.clock.now().getTime();
    const claims = verifyVolunteerTokenSignature(token, await this.signingKeys(), now);
    const [secret, session] = await Promise.all([this.cachedSecret(claims.tournamentId, claims.role), this.cachedSession(claims.tournamentId, claims.sessionId)]);
    if (!secret || !secret.enabled) throw new Error('role disabled');
    if (secret.pinRevision !== claims.pinRevision) throw new Error('pinRevision changed');
    if (!session) throw new Error('session ended');
    if (session.role !== claims.role || session.mode !== claims.mode || session.pinRevision !== claims.pinRevision) throw new Error('session mismatch');
    if (claims.expiresAtMs > session.refreshableUntilMs) throw new Error('token outlives its session');
    return {
      tournamentId: claims.tournamentId,
      role: claims.role,
      mode: claims.mode,
      sessionId: claims.sessionId,
      pinRevision: claims.pinRevision,
      expiresAtMs: claims.expiresAtMs,
    };
  }

  private windowStart(nowSeconds: number): number {
    return Math.floor(nowSeconds / PIN_FAILURE_WINDOW_SECONDS) * PIN_FAILURE_WINDOW_SECONDS;
  }

  private bucketKeys(input: IssueInput, windowStart: number, pinRevision: number) {
    // The tournament bucket is always last: PIN, or PINQR for an exchange that carries the court QR code.
    const buckets = input.onSite ? [...PIN_BUCKETS.filter((b) => b.bucket !== 'PIN'), PIN_ON_SITE_BUCKET] : PIN_BUCKETS;
    return buckets.map((b) => ({ ...b, key: keys.rateCounter(b.bucket, b.subject(input.ipHash, input.tournamentId, input.role, pinRevision), windowStart) }));
  }

  async issue(input: IssueInput): Promise<IssuedSession> {
    const nowDate = this.deps.clock.now();
    const nowMs = nowDate.getTime();
    const nowSeconds = Math.floor(nowMs / 1000);
    const windowStart = this.windowStart(nowSeconds);
    const windowEnd = windowStart + PIN_FAILURE_WINDOW_SECONDS;

    // 1. Lockout checks before any PIN comparison: a locked role rejects even the right PIN. Each request reserves one
    //    attempt in every bucket with a conditional increment first (A-03), so a parallel burst cannot run more PIN
    //    comparisons than the limits; a request that is not a wrong PIN gives its reservation back.
    const secret = await this.deps.repos.volunteer.getSecret(input.tournamentId, input.role, { consistent: true });
    const buckets = this.bucketKeys(input, windowStart, secret?.pinRevision ?? 0);
    const tournamentFailures = await this.reserveAttempt(buckets, windowEnd);
    if (tournamentFailures === null) throw pinLocked(windowEnd - nowSeconds);
    if (!input.onSite && secret?.lockedUntil && Date.parse(secret.lockedUntil) > nowMs) {
      await this.releaseAttempt(buckets);
      throw pinLocked((Date.parse(secret.lockedUntil) - nowMs) / 1000);
    }

    // 2. Constant-shape verification: unknown tournament, disabled role and wrong PIN cost the same and look the same.
    let ok: boolean;
    try {
      ok = secret?.enabled && secret.pinHash ? await this.deps.pins.verify(input.pin, secret.pinHash) : await this.deps.pins.verifyDummy(input.pin);
    } catch (err) {
      await this.releaseAttempt(buckets);
      throw err;
    }
    if (!ok || !secret) {
      await this.recordFailure(input, tournamentFailures, buckets[buckets.length - 1].limit, nowDate, secret);
      throw invalidPin();
    }
    await this.releaseAttempt(buckets);

    // 3. Session item (id + revision only) and the signed token, which is returned once and never stored (SEC-04).
    const sessionId = this.deps.ids.next();
    const session: VolunteerSessionRecord = {
      tournamentId: input.tournamentId,
      sessionId,
      role: input.role,
      mode: input.mode,
      pinRevision: secret.pinRevision,
      issuedAt: nowDate.toISOString(),
      refreshableUntilMs: nowMs + REFRESH_WINDOW_MS,
      deviceLabel: input.deviceLabel,
    };
    await this.deps.repos.volunteer.putSession(session);
    const expiresAtMs = nowMs + TOKEN_TTL_MS;
    const [key] = await this.signingKeys();
    const token = signVolunteerToken(
      { tournamentId: input.tournamentId, role: input.role, mode: input.mode, sessionId, pinRevision: secret.pinRevision, issuedAtMs: nowMs, expiresAtMs },
      key,
    );
    return { token, session, expiresAtMs };
  }

  /**
   * Reserves one attempt in every bucket (`n < limit`, then `n + 1`). Returns the tournament bucket's count including
   * this attempt, or null when any bucket is full; the buckets reserved before that are given back.
   */
  private async reserveAttempt(buckets: ReturnType<VolunteerSessions['bucketKeys']>, windowEnd: number): Promise<number | null> {
    const results = await Promise.allSettled(
      buckets.map((b) =>
        this.deps.table.update({
          Key: { ...b.key },
          UpdateExpression: 'ADD #n :one SET #exp = :exp, #type = :type',
          ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit',
          ExpressionAttributeNames: { '#n': 'n', '#exp': 'expiresAt', '#type': 'type' },
          ExpressionAttributeValues: { ':one': 1, ':exp': windowEnd + 3600, ':limit': b.limit, ':type': 'RateCounter' },
          ReturnValues: 'UPDATED_NEW',
        }),
      ),
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected.length > 0) {
      await this.releaseAttempt(buckets.filter((_b, i) => results[i].status === 'fulfilled'));
      const unexpected = rejected.find((r) => !isConditionalCheckFailed(r.reason));
      if (unexpected) throw unexpected.reason;
      return null;
    }
    const reservedTournament = results[buckets.length - 1];
    return reservedTournament.status === 'fulfilled' ? ((reservedTournament.value?.n as number | undefined) ?? 0) : 0;
  }

  /** Gives back a reservation made by reserveAttempt (the attempt was not a wrong PIN). */
  private async releaseAttempt(buckets: ReturnType<VolunteerSessions['bucketKeys']>): Promise<void> {
    await Promise.all(
      buckets.map((b) =>
        this.deps.table.update({
          Key: { ...b.key },
          UpdateExpression: 'ADD #n :minus',
          ConditionExpression: 'attribute_exists(#n)',
          ExpressionAttributeNames: { '#n': 'n' },
          ExpressionAttributeValues: { ':minus': -1 },
        }),
      ),
    );
  }

  /** `limit` is the limit of the tournament bucket this attempt counted in (PIN, or PINQR with the court QR code). */
  private async recordFailure(input: IssueInput, failures: number, limit: number, now: Date, secret: VolunteerSecretRecord | null): Promise<void> {
    this.deps.logger.warn('volunteer PIN rejected', { tournamentId: input.tournamentId, role: input.role, tournamentFailures: failures });
    if (failures < limit || !secret) return;

    // The tournament role's bucket is full: lock it for 15 min and alert the organizers (once per lock).
    const nowIso = now.toISOString();
    const until = new Date(now.getTime() + PIN_LOCK_SECONDS * 1000).toISOString();
    const alertId = this.deps.ids.next();
    const locked = await this.deps.repos.volunteer.lock(
      input.tournamentId,
      input.role,
      until,
      {
        ...keys.alert(input.tournamentId, nowIso, alertId),
        type: 'Alert',
        id: alertId,
        tournamentId: input.tournamentId,
        severity: 'critical',
        category: 'system',
        title: `Volunteer ${input.role} PIN locked`,
        message: `${failures} failed PIN attempts in 15 minutes. The ${input.role} PIN is locked until ${until}. Set a new PIN to unlock it now.`,
        details: { role: input.role, failures, lockedUntil: until },
        status: 'active',
        createdAt: nowIso,
      },
      {
        id: this.deps.ids.next(),
        tournamentId: input.tournamentId,
        actorId: 'system',
        actorRole: 'system',
        action: 'volunteer_pin_lockout',
        entityType: 'volunteer_access',
        entityId: input.role,
        description: `Locked the ${input.role} PIN after ${failures} failed attempts`,
        metadata: { role: input.role, failures, lockedUntil: until },
        now: nowIso,
      },
    );
    if (locked) {
      this.invalidate(input.tournamentId, input.role);
      this.deps.logger.warn('volunteer PIN locked', { tournamentId: input.tournamentId, role: input.role, lockedUntil: until });
    }
  }

  /** A fresh 2 h token for the caller's session; never past refreshableUntil. */
  async refresh(claims: VolunteerSessionClaims): Promise<IssuedSession> {
    const now = this.deps.clock.now();
    const nowMs = now.getTime();
    const session = await this.deps.repos.volunteer.getSession(claims.tournamentId, claims.sessionId, { consistent: true });
    if (!session) throw new ApiError(401, 'SESSION_ENDED', { detail: 'The volunteer session has ended.', headers: { 'www-authenticate': 'Bearer' } });
    if (nowMs >= session.refreshableUntilMs) {
      throw new ApiError(422, 'SESSION_NOT_REFRESHABLE', { detail: 'The session can no longer be refreshed; enter the PIN again.' });
    }
    const expiresAtMs = Math.min(nowMs + TOKEN_TTL_MS, session.refreshableUntilMs);
    const [key] = await this.signingKeys();
    const token = signVolunteerToken(
      {
        tournamentId: session.tournamentId,
        role: session.role,
        mode: session.mode,
        sessionId: session.sessionId,
        pinRevision: session.pinRevision,
        issuedAtMs: Date.parse(session.issuedAt),
        expiresAtMs,
      },
      key,
    );
    await this.deps.repos.volunteer.touchSession(session.tournamentId, session.sessionId, now.toISOString());
    return { token, session, expiresAtMs };
  }

  /** Signs the caller out. False when the session was already gone. */
  async end(claims: VolunteerSessionClaims): Promise<boolean> {
    const ended = await this.deps.repos.volunteer.deleteSession(claims.tournamentId, claims.sessionId);
    this.invalidate(claims.tournamentId, undefined, claims.sessionId);
    return ended;
  }
}

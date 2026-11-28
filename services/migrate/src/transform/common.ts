// Shared transform state and value helpers. Every source document gets exactly one outcome (mapped, merged,
// archived, rebuilt, rejected or ignored), so the validator can prove that nothing was dropped silently.
import { ID_PATTERN, type Item, type ScryptCost } from '@courtmastr/services-api';
import type { SourceData, SourceDoc, SourceValue } from '../snapshot';

export interface TransformOptions {
  /** The run's reference time (ISO): fallback timestamps, notification TTLs, "last 30 days" counters. */
  readonly runAt: string;
  /** The legacy VOLUNTEER_PIN_SECRET (AES-256-GCM key material) that decrypts `volunteerAccess.*.encryptedPin`. */
  readonly pinSecret?: string;
  /** The new SSM pepper the API hashes PINs with (HMAC-SHA256(pepper, pin) under scrypt). */
  readonly pinPepper?: string;
  readonly scryptCost?: ScryptCost;
  /** CloudFront asset origin that migrated branding URLs point at (`<assetBaseUrl>/<s3 key>`). */
  readonly assetBaseUrl: string;
  /** Day boundary of legacy check-ins (America/Chicago was hard-coded before O17). */
  readonly defaultTimezone: string;
  /** O6: the owner-approved platform admins (Firebase uids). Unset means "not approved yet" (dry run). */
  readonly approvedAdmins?: readonly string[];
  /**
   * Age in days (against runAt) after which a pending score event that never completed and carries a processingError
   * is a dead event: rejected as stale_pending_score_event (not blocking) instead of blocking the freeze. Default 7.
   */
  readonly staleScoreEventDays?: number;
}

export type Outcome = 'mapped' | 'merged' | 'archived' | 'rebuilt' | 'rejected' | 'ignored';

export interface Reject {
  readonly path: string;
  readonly entity: string;
  readonly reason: string;
  readonly detail?: string;
}

export interface Finding {
  readonly code: string;
  readonly path?: string;
  readonly detail: string;
}

/** Reasons that make a run unfit for import (DDB 10.2 step 4); everything else is reported but not blocking. */
export const BLOCKING_REJECTS = new Set(['invalid_id', 'invalid_slug', 'slug_collision', 'email_collision', 'duplicate_key', 'merged_players_paired']);

export const MIGRATION_ACTOR = 'migration';

export class TransformState {
  readonly items = new Map<string, Item>();
  readonly outcomes = new Map<string, Outcome>();
  readonly rejects: Reject[] = [];
  readonly warnings: Finding[] = [];
  readonly sections: Record<string, unknown> = {};

  constructor(readonly options: TransformOptions) {}

  /** Adds an item; a second item with the same key is a blocking duplicate (deterministic keys must not collide). */
  add(item: Item, sourcePath: string): void {
    const key = `${String(item.PK)}|${String(item.SK)}`;
    if (this.items.has(key)) {
      this.reject(sourcePath, String(item.type), 'duplicate_key', key);
      return;
    }
    this.items.set(key, item);
  }

  has(pk: string, sk: string): boolean {
    return this.items.has(`${pk}|${sk}`);
  }

  get(pk: string, sk: string): Item | undefined {
    return this.items.get(`${pk}|${sk}`);
  }

  mark(path: string, outcome: Outcome): void {
    // A rejection sticks: a later "mapped" for a part of the same document must not hide it.
    if (this.outcomes.get(path) === 'rejected') return;
    this.outcomes.set(path, outcome);
  }

  reject(path: string, entity: string, reason: string, detail?: string): void {
    this.rejects.push({ path, entity, reason, ...(detail ? { detail } : {}) });
    this.outcomes.set(path, 'rejected');
  }

  warn(code: string, detail: string, path?: string): void {
    this.warnings.push({ code, detail, ...(path ? { path } : {}) });
  }

  section<T>(name: string, init: () => T): T {
    if (!(name in this.sections)) this.sections[name] = init();
    return this.sections[name] as T;
  }
}

export const isValidId = (value: unknown): value is string => typeof value === 'string' && ID_PATTERN.test(value);

/** A value for a report: an id as it is, anything else (a display name is PII) only as a placeholder. */
export const shownId = (value: unknown): string => (isValidId(value) ? value : '(not an id)');

/** Any Firestore-ish time value -> ISO-8601 UTC with milliseconds; undefined when absent or unreadable. */
export const iso = (value: unknown): string | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch milliseconds (Date.now()) or seconds.
    return new Date(value > 1e11 ? value : value * 1000).toISOString();
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    const seconds = v.seconds ?? v._seconds;
    const nanos = v.nanoseconds ?? v._nanoseconds ?? 0;
    if (typeof seconds === 'number') return new Date(seconds * 1000 + Math.floor(Number(nanos) / 1e6)).toISOString();
  }
  return undefined;
};

export const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);
export const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
export const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
/** Bracket-style numeric or string ids as strings (DDB 10.1: foreign keys become strings). */
export const idString = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' && value !== '' ? value : undefined;
export const record = (value: unknown): Record<string, SourceValue> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, SourceValue>) : undefined;

/** Drops undefined values (DynamoDB items carry no undefined; null stays where the API uses it). */
export const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** createdAt of a document: its own field, then the Firestore createTime, then the run time. */
export const createdAtOf = (doc: SourceDoc, state: TransformState): string => iso(doc.data?.createdAt) ?? iso(doc.createTime) ?? state.options.runAt;
export const updatedAtOf = (doc: SourceDoc, createdAt: string): string => iso(doc.data?.updatedAt) ?? iso(doc.updateTime) ?? createdAt;

export const dataOf = (doc: SourceDoc): SourceData => doc.data ?? {};

/** Deep copy with every timestamp-looking value left as-is (they are ISO already) and `$ref`/`$bytes` flattened. */
export const plain = (value: SourceValue): unknown => {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    if ('$ref' in value && typeof value.$ref === 'string') return value.$ref;
    if ('$bytes' in value && typeof value.$bytes === 'string') return value.$bytes;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
};

/** A table key for logs and reports: the email inside an EMAIL# claim key is masked. */
export const maskKey = (key: string): string => key.replace(/EMAIL#([^|]+)/g, (_, e: string) => `EMAIL#${maskEmail(e) ?? ''}`);

/** Masks an email for reports that may be shared (`a***@example.com`). */
export const maskEmail = (email: string | undefined): string | undefined => {
  if (!email) return undefined;
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
};

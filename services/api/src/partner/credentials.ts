// Partner API keys (INT-01): facility software calls the API as a system with `Authorization: Bearer cmk_...`.
//   token   cmk_<credentialId>.<secret>      secret = 32 random bytes, base64url (43 characters)
//   stored  SHA-256(secret) only, on the PartnerCredentialSecret item (PCRED#<credentialId> / SECRET)
// The plain secret exists only in the create and rotate responses. Verification is one consistent GetItem and a
// constant-time comparison of the hashes; nothing is cached, so a revoked or rotated-out secret answers 401 on the
// next request in every container. A `.` separator with one dot keeps the token from ever looking like a JWT (two
// dots) or a volunteer token (`cmv1~`), so it never reaches another verifier.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ID_PATTERN, keys } from '../data/keys';
import type { Item, Table } from '../data/table';
import { transaction, type Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import type { Clock, IdSource } from '../ids';

export const PARTNER_TOKEN_PREFIX = 'cmk_';
const SECRET_BYTES = 32;
const TOKEN_PATTERN = /^cmk_([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{43,128})$/;
const MAX_TOKEN_LENGTH = 256;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Active credentials one organization may hold. */
export const MAX_ACTIVE_PARTNER_CREDENTIALS = 20;
/** A revoked credential's metadata is kept this long for the audit trail, then removed by the table TTL. */
export const REVOKED_RETENTION_SECONDS = 400 * 24 * 3600;

/** Ordered read < sync < manage (ARCH-02). `sync` is the partner default; `manage` is organizer-equivalent. */
export type PartnerScope = 'read' | 'sync' | 'manage';
export type PartnerCredentialStatus = 'active' | 'revoked';

/** The listable metadata of a credential. It never carries the secret or its hash. */
export interface PartnerCredentialRecord {
  readonly id: string;
  readonly orgId: string;
  readonly name: string;
  readonly scope: PartnerScope;
  readonly status: PartnerCredentialStatus;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt?: string;
  readonly revokedAt?: string;
  readonly revokedBy?: string;
  readonly ver: number;
}

export interface PartnerClaims {
  readonly credentialId: string;
  readonly orgId: string;
  readonly scope: PartnerScope;
}

export interface PartnerKeyVerifier {
  /** Resolves the claims of a valid partner key; rejects (any error) otherwise. */
  verify(token: string): Promise<PartnerClaims>;
}

export class InvalidPartnerKey extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InvalidPartnerKey';
  }
}

/** True for strings shaped like a partner key (cheap pre-check, no I/O). */
export const looksLikePartnerKey = (token: string): boolean => token.startsWith(PARTNER_TOKEN_PREFIX);

export const parsePartnerKey = (token: string): { credentialId: string; secret: string } | null => {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const match = TOKEN_PATTERN.exec(token);
  return match ? { credentialId: match[1], secret: match[2] } : null;
};

export const hashPartnerSecret = (secret: string): string => createHash('sha256').update(secret, 'utf8').digest('hex');

export const formatPartnerKey = (credentialId: string, secret: string): string => `${PARTNER_TOKEN_PREFIX}${credentialId}.${secret}`;

const newSecret = (): string => randomBytes(SECRET_BYTES).toString('base64url');

/** Constant-time comparison of SHA-256(secret) with the stored hash. */
const secretMatches = (secret: string, storedHash: string): boolean => {
  const given = Buffer.from(hashPartnerSecret(secret), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return given.length === stored.length && timingSafeEqual(given, stored);
};

/** Compared against when the credential does not exist, so an unknown id costs the same as a wrong secret. */
const NO_SUCH_HASH = hashPartnerSecret('no-such-partner-credential');

const isScope = (value: unknown): value is PartnerScope => value === 'read' || value === 'sync' || value === 'manage';

/** A stored scope; a credential issued before ARCH-02 with scope `write` keeps its organizer-equivalent grant. */
export const storedScope = (value: unknown): PartnerScope | null => (value === 'write' ? 'manage' : isScope(value) ? value : null);

const toRecord = (item: Item): PartnerCredentialRecord => ({
  id: item.id as string,
  orgId: item.orgId as string,
  name: item.name as string,
  scope: storedScope(item.scope) ?? 'read',
  status: item.status === 'revoked' ? 'revoked' : 'active',
  createdBy: item.createdBy as string,
  createdAt: item.createdAt as string,
  updatedAt: item.updatedAt as string,
  ...(typeof item.rotatedAt === 'string' ? { rotatedAt: item.rotatedAt } : {}),
  ...(typeof item.revokedAt === 'string' ? { revokedAt: item.revokedAt } : {}),
  ...(typeof item.revokedBy === 'string' ? { revokedBy: item.revokedBy } : {}),
  ver: (item.ver as number | undefined) ?? 1,
});

const credentialNotFound = (): Error => errors.notFound('PARTNER_CREDENTIAL_NOT_FOUND', 'Partner credential not found.');
const credentialRevoked = (): Error => errors.conflict('PARTNER_CREDENTIAL_REVOKED', 'The partner credential is revoked.');

type Decorate = (tx: Transaction) => void;

export interface IssuedPartnerCredential {
  readonly credential: PartnerCredentialRecord;
  /** The full key, `cmk_<credentialId>.<secret>`. Returned once; it cannot be recovered later. */
  readonly token: string;
}

export class PartnerCredentials implements PartnerKeyVerifier {
  constructor(private readonly options: { readonly table: Table; readonly clock: Clock; readonly ids: IdSource }) {}

  async verify(token: string): Promise<PartnerClaims> {
    const parsed = parsePartnerKey(token);
    if (!parsed) throw new InvalidPartnerKey('malformed key');
    const item = await this.options.table.get(keys.partnerSecret(parsed.credentialId), { consistent: true });
    const storedHash = item && typeof item.secretHash === 'string' && HASH_PATTERN.test(item.secretHash) ? item.secretHash : null;
    const matches = secretMatches(parsed.secret, storedHash ?? NO_SUCH_HASH);
    if (!item || !storedHash) throw new InvalidPartnerKey('unknown or revoked credential');
    if (!matches) throw new InvalidPartnerKey('wrong secret');
    const { orgId } = item;
    const scope = storedScope(item.scope);
    if (typeof orgId !== 'string' || !ID_PATTERN.test(orgId) || scope === null) throw new InvalidPartnerKey('corrupt credential');
    return { credentialId: parsed.credentialId, orgId, scope };
  }

  /** Every credential of the org (active and recently revoked), newest first. Reads metadata items only. */
  async list(orgId: string): Promise<PartnerCredentialRecord[]> {
    const items = await this.options.table.queryAll({
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': keys.partnerCredentialPartition(orgId) },
      ConsistentRead: true,
    });
    return items.map(toRecord).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async get(orgId: string, credentialId: string): Promise<PartnerCredentialRecord | null> {
    const item = await this.options.table.get(keys.partnerCredential(orgId, credentialId), { consistent: true });
    return item ? toRecord(item) : null;
  }

  /** Metadata and secret hash in one transaction; `decorate` adds the audit entry. */
  async create(input: { orgId: string; name: string; scope: PartnerScope; createdBy: string }, decorate: (tx: Transaction, credential: PartnerCredentialRecord) => void): Promise<IssuedPartnerCredential> {
    const active = (await this.list(input.orgId)).filter((c) => c.status === 'active').length;
    if (active >= MAX_ACTIVE_PARTNER_CREDENTIALS) {
      throw errors.conflict('TOO_MANY_PARTNER_CREDENTIALS', `An organization has at most ${MAX_ACTIVE_PARTNER_CREDENTIALS} active partner credentials.`);
    }
    const now = this.options.clock.now().toISOString();
    const id = this.options.ids.next();
    const secret = newSecret();
    const credential: PartnerCredentialRecord = { id, orgId: input.orgId, name: input.name, scope: input.scope, status: 'active', createdBy: input.createdBy, createdAt: now, updatedAt: now, ver: 1 };
    const tx = transaction(this.options.table)
      .conditionCheck(keys.org(input.orgId), { condition: 'attribute_exists(PK)' }, () => errors.notFound('ORG_NOT_FOUND', 'Organization not found.'))
      .put({ ...keys.partnerCredential(input.orgId, id), type: 'PartnerCredential', ...credential }, { condition: 'attribute_not_exists(PK)' })
      .put(this.secretItem(credential, secret, now), { condition: 'attribute_not_exists(PK)' });
    decorate(tx, credential);
    await tx.commit();
    return { credential, token: formatPartnerKey(id, secret) };
  }

  /** Replaces the secret: the old one stops working with this commit. A revoked credential cannot be rotated. */
  async rotate(orgId: string, credentialId: string, decorate: (tx: Transaction, credential: PartnerCredentialRecord) => void): Promise<IssuedPartnerCredential> {
    const current = await this.get(orgId, credentialId);
    if (!current) throw credentialNotFound();
    if (current.status !== 'active') throw credentialRevoked();
    const now = this.options.clock.now().toISOString();
    const secret = newSecret();
    const credential: PartnerCredentialRecord = { ...current, rotatedAt: now, updatedAt: now, ver: current.ver + 1 };
    const tx = transaction(this.options.table)
      .update(
        keys.partnerCredential(orgId, credentialId),
        'SET rotatedAt = :now, updatedAt = :now, ver = :next',
        { condition: '#status = :active AND ver = :ver', names: { '#status': 'status' }, values: { ':now': now, ':next': credential.ver, ':active': 'active', ':ver': current.ver } },
        () => errors.conflict('PARTNER_CREDENTIAL_CHANGED', 'The partner credential changed concurrently; reload and retry.'),
      )
      // The secret item exists exactly while the credential is active; a concurrent revoke wins.
      .put(this.secretItem(credential, secret, now), { condition: 'attribute_exists(PK)' }, credentialRevoked);
    decorate(tx, credential);
    await tx.commit();
    return { credential, token: formatPartnerKey(credentialId, secret) };
  }

  /** Deletes the secret hash and marks the metadata revoked. Returns null when it was already revoked (idempotent). */
  async revoke(orgId: string, credentialId: string, revokedBy: string, decorate: Decorate): Promise<PartnerCredentialRecord | null> {
    const current = await this.get(orgId, credentialId);
    if (!current) throw credentialNotFound();
    if (current.status !== 'active') return null;
    const nowDate = this.options.clock.now();
    const now = nowDate.toISOString();
    const expiresAt = Math.floor(nowDate.getTime() / 1000) + REVOKED_RETENTION_SECONDS;
    const tx = transaction(this.options.table)
      .update(
        keys.partnerCredential(orgId, credentialId),
        'SET #status = :revoked, revokedAt = :now, revokedBy = :by, updatedAt = :now, ver = :next, expiresAt = :exp',
        { condition: '#status = :active', names: { '#status': 'status' }, values: { ':revoked': 'revoked', ':active': 'active', ':now': now, ':by': revokedBy, ':next': current.ver + 1, ':exp': expiresAt } },
        () => errors.conflict('PARTNER_CREDENTIAL_CHANGED', 'The partner credential changed concurrently; reload and retry.'),
      )
      .delete(keys.partnerSecret(credentialId));
    decorate(tx);
    await tx.commit();
    return { ...current, status: 'revoked', revokedAt: now, revokedBy, updatedAt: now, ver: current.ver + 1 };
  }

  private secretItem(credential: PartnerCredentialRecord, secret: string, now: string): Item {
    return {
      ...keys.partnerSecret(credential.id),
      type: 'PartnerCredentialSecret',
      id: credential.id,
      orgId: credential.orgId,
      scope: credential.scope,
      secretHash: hashPartnerSecret(secret),
      updatedAt: now,
    };
  }
}

/** Rejects every partner key (401): for tests that wire no table-backed verifier. */
export const rejectingPartnerVerifier: PartnerKeyVerifier = {
  verify: () => Promise.reject(new InvalidPartnerKey('partner keys are not available')),
};

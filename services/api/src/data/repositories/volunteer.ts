// Volunteer access items in the tournament partition (DDB section 1):
//   TOURN#t / PRIVATE#VOL#<role>   VolunteerSecret  {enabled, pinHash, pinRevision, pinSetAt, lockedUntil, updatedBy}
//   TOURN#t / VSESS#<sessionId>    VolunteerSession {role, mode, pinRevision, issuedAt, refreshableUntil, deviceLabel}
// PRIVATE# and VSESS# items are read only by the volunteer handlers and the token verifier; no serializer copies
// pinHash anywhere, and the session token itself is never written (SEC-04, SEC-05).
import { errors } from '../../http/problem';
import { keys, type VolunteerRoleKey } from '../keys';
import type { Item, Table } from '../table';
import { transaction, type Transaction } from '../transaction';
import { auditItem, type AuditInput } from './tournaments';

export type VolunteerRole = VolunteerRoleKey;
export const VOLUNTEER_ROLES: readonly VolunteerRole[] = ['checkin', 'scorekeeper'];

export interface VolunteerSecretRecord {
  readonly tournamentId: string;
  readonly role: VolunteerRole;
  readonly enabled: boolean;
  readonly pinHash?: string;
  readonly pinRevision: number;
  readonly pinSetAt?: string;
  readonly updatedBy?: string;
  readonly updatedAt?: string;
  readonly lockedUntil?: string;
}

export interface VolunteerSessionRecord {
  readonly tournamentId: string;
  readonly sessionId: string;
  readonly role: VolunteerRole;
  readonly mode: 'staff' | 'kiosk';
  readonly pinRevision: number;
  readonly issuedAt: string;
  readonly refreshableUntilMs: number;
  readonly deviceLabel?: string;
  readonly lastRefreshedAt?: string;
}

const toSecret = (item: Item): VolunteerSecretRecord => ({
  tournamentId: item.tournamentId as string,
  role: item.role as VolunteerRole,
  enabled: item.enabled === true,
  pinHash: item.pinHash as string | undefined,
  pinRevision: (item.pinRevision as number | undefined) ?? 0,
  pinSetAt: item.pinSetAt as string | undefined,
  updatedBy: item.updatedBy as string | undefined,
  updatedAt: item.updatedAt as string | undefined,
  lockedUntil: item.lockedUntil as string | undefined,
});

const toSession = (item: Item): VolunteerSessionRecord => ({
  tournamentId: item.tournamentId as string,
  sessionId: item.sessionId as string,
  role: item.role as VolunteerRole,
  mode: item.mode as 'staff' | 'kiosk',
  pinRevision: item.pinRevision as number,
  issuedAt: item.issuedAt as string,
  refreshableUntilMs: item.refreshableUntilMs as number,
  deviceLabel: item.deviceLabel as string | undefined,
  lastRefreshedAt: item.lastRefreshedAt as string | undefined,
});

/** VSESS items outlive every refresh by 10 minutes, then TTL removes them (DDB section 1). */
const SESSION_TTL_GRACE_SECONDS = 600;

type Decorate = (tx: Transaction) => void;

export interface PinChange {
  readonly tournamentId: string;
  readonly role: VolunteerRole;
  readonly enabled: boolean;
  /** A new hash (set or generate). Undefined keeps the current PIN. */
  readonly pinHash?: string;
  /** Bump pinRevision, revoking every session of this role. */
  readonly bumpRevision: boolean;
  readonly actorId: string;
  readonly now: string;
}

export class VolunteerRepository {
  constructor(private readonly table: Table) {}

  async getSecret(tournamentId: string, role: VolunteerRole, options: { consistent?: boolean } = {}): Promise<VolunteerSecretRecord | null> {
    const item = await this.table.get(keys.volunteerSecret(tournamentId, role), options);
    return item ? toSecret(item) : null;
  }

  async getSecrets(tournamentId: string, options: { consistent?: boolean } = {}): Promise<Partial<Record<VolunteerRole, VolunteerSecretRecord>>> {
    const items = await this.table.batchGet(
      VOLUNTEER_ROLES.map((role) => keys.volunteerSecret(tournamentId, role)),
      options,
    );
    const out: Partial<Record<VolunteerRole, VolunteerSecretRecord>> = {};
    for (const item of items) out[item.role as VolunteerRole] = toSecret(item);
    return out;
  }

  /**
   * Sets, generates, enables or disables a PIN. One transaction: the tournament exists, the secret item changes
   * (enabling without any stored PIN fails with 422 PIN_REQUIRED) and the audit entry is written.
   */
  async changePin(change: PinChange, audit: AuditInput, decorate?: Decorate): Promise<VolunteerSecretRecord> {
    const names: Record<string, string> = {
      '#type': 'type',
      '#t': 'tournamentId',
      '#role': 'role',
      '#enabled': 'enabled',
      '#rev': 'pinRevision',
      '#by': 'updatedBy',
      '#at': 'updatedAt',
      '#ver': 'ver',
    };
    const values: Record<string, unknown> = {
      ':type': 'VolunteerSecret',
      ':t': change.tournamentId,
      ':role': change.role,
      ':enabled': change.enabled,
      ':rev': change.bumpRevision ? 1 : 0,
      ':by': change.actorId,
      ':at': change.now,
      ':one': 1,
    };
    const sets = ['#type = :type', '#t = :t', '#role = :role', '#enabled = :enabled', '#by = :by', '#at = :at'];
    const removes: string[] = [];
    if (change.pinHash) {
      names['#hash'] = 'pinHash';
      names['#setAt'] = 'pinSetAt';
      values[':hash'] = change.pinHash;
      sets.push('#hash = :hash', '#setAt = :at');
    }
    if (change.pinHash) {
      // A new PIN makes earlier guesses worthless, so it clears a lockout.
      names['#locked'] = 'lockedUntil';
      removes.push('#locked');
    }
    const expression = `SET ${sets.join(', ')} ADD #rev :rev, #ver :one${removes.length ? ` REMOVE ${removes.join(', ')}` : ''}`;
    const needsStoredPin = change.enabled && !change.pinHash;
    if (needsStoredPin) names['#hash'] = 'pinHash';

    const tx = transaction(this.table)
      .conditionCheck(keys.tournament(change.tournamentId), { condition: 'attribute_exists(PK)' }, () =>
        errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.'),
      )
      .update(
        keys.volunteerSecret(change.tournamentId, change.role),
        expression,
        { condition: needsStoredPin ? 'attribute_exists(#hash)' : undefined, names, values },
        () => errors.unprocessable('PIN_REQUIRED', 'No PIN is set for this role; pass pin or generate=true to enable it.'),
      )
      .put(auditItem(audit));
    decorate?.(tx);
    await tx.commit();
    const updated = await this.getSecret(change.tournamentId, change.role, { consistent: true });
    if (!updated) throw new Error('volunteer secret vanished after write');
    return updated;
  }

  /** Bumps pinRevision without changing the PIN: every session of the role stops verifying at once. */
  async revokeSessions(input: { tournamentId: string; role: VolunteerRole; actorId: string; now: string }, audit: AuditInput): Promise<VolunteerSecretRecord> {
    await transaction(this.table)
      .conditionCheck(keys.tournament(input.tournamentId), { condition: 'attribute_exists(PK)' }, () =>
        errors.notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found.'),
      )
      .update(
        keys.volunteerSecret(input.tournamentId, input.role),
        'SET #type = :type, #t = :t, #role = :role, #enabled = if_not_exists(#enabled, :false), #by = :by, #at = :at ADD #rev :one, #ver :one',
        {
          names: {
            '#type': 'type',
            '#t': 'tournamentId',
            '#role': 'role',
            '#enabled': 'enabled',
            '#by': 'updatedBy',
            '#at': 'updatedAt',
            '#rev': 'pinRevision',
            '#ver': 'ver',
          },
          values: { ':type': 'VolunteerSecret', ':t': input.tournamentId, ':role': input.role, ':false': false, ':by': input.actorId, ':at': input.now, ':one': 1 },
        },
      )
      .put(auditItem(audit))
      .commit();
    const updated = await this.getSecret(input.tournamentId, input.role, { consistent: true });
    if (!updated) throw new Error('volunteer secret vanished after write');
    return updated;
  }

  /** Locks the role after the PIN bucket overflows (only if the secret exists; a missing role has nothing to lock). */
  async lock(tournamentId: string, role: VolunteerRole, until: string, alert: Item, audit: AuditInput): Promise<boolean> {
    try {
      await transaction(this.table)
        .update(keys.volunteerSecret(tournamentId, role), 'SET #locked = :until', {
          condition: 'attribute_exists(PK) AND (attribute_not_exists(#locked) OR #locked < :until)',
          names: { '#locked': 'lockedUntil' },
          values: { ':until': until },
        })
        .put(alert)
        .put(auditItem(audit))
        .commit();
      return true;
    } catch (err) {
      if ((err as Error).name === 'TransactionConflictError') return false;
      throw err;
    }
  }

  async putSession(session: VolunteerSessionRecord): Promise<void> {
    await this.table.put({
      Item: {
        ...keys.volunteerSession(session.tournamentId, session.sessionId),
        type: 'VolunteerSession',
        tournamentId: session.tournamentId,
        sessionId: session.sessionId,
        role: session.role,
        mode: session.mode,
        pinRevision: session.pinRevision,
        issuedAt: session.issuedAt,
        refreshableUntilMs: session.refreshableUntilMs,
        ...(session.deviceLabel ? { deviceLabel: session.deviceLabel } : {}),
        createdAt: session.issuedAt,
        updatedAt: session.issuedAt,
        expiresAt: Math.ceil(session.refreshableUntilMs / 1000) + SESSION_TTL_GRACE_SECONDS,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    });
  }

  async getSession(tournamentId: string, sessionId: string, options: { consistent?: boolean } = {}): Promise<VolunteerSessionRecord | null> {
    const item = await this.table.get(keys.volunteerSession(tournamentId, sessionId), options);
    return item ? toSession(item) : null;
  }

  async touchSession(tournamentId: string, sessionId: string, now: string): Promise<void> {
    await this.table.update({
      Key: { ...keys.volunteerSession(tournamentId, sessionId) },
      UpdateExpression: 'SET lastRefreshedAt = :now, updatedAt = :now',
      ConditionExpression: 'attribute_exists(PK)',
      ExpressionAttributeValues: { ':now': now },
    });
  }

  /** Ends one session. False when it was already gone. */
  async deleteSession(tournamentId: string, sessionId: string): Promise<boolean> {
    try {
      await this.table.delete({ Key: { ...keys.volunteerSession(tournamentId, sessionId) }, ConditionExpression: 'attribute_exists(PK)' });
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }
}

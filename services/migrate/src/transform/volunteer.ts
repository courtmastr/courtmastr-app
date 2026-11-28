// Volunteer PINs (DDB 10.1 `volunteerAccess`, O8, O21, SEC-05). Each legacy `volunteerAccess.<role>.encryptedPin` is
// decrypted with the legacy VOLUNTEER_PIN_SECRET and re-hashed for the API (scrypt over HMAC-SHA256(pepper, pin)).
// The ciphertext and maskedPin are dropped, and pinRevision is bumped so every legacy volunteer token dies.
// PINs the new 6-8 digit rule cannot hold (4-5 digits, O21) import disabled and are reported, so the organizer sets
// a new one before the next event.
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { hashPinWithSalt, isWeakPin, keys, PIN_PATTERN, type Item, type VolunteerRole } from '@courtmastr/services-api';
import { num, record, str, type TransformState } from './common';

export type PinOutcome = 'hashed' | 'disabled_short_pin' | 'disabled_no_secret' | 'disabled_undecryptable' | 'disabled_invalid_pin' | 'no_pin';

export interface PinReportEntry {
  readonly tournamentId: string;
  readonly role: VolunteerRole;
  readonly outcome: PinOutcome;
  readonly legacyEnabled: boolean;
  readonly enabled: boolean;
  readonly pinRevision: number;
  /** A 6-8 digit PIN the API would refuse today (one repeated digit or a straight run); imported, flagged. */
  readonly weak?: boolean;
}

export const pinReport = (state: TransformState): PinReportEntry[] => state.section<PinReportEntry[]>('volunteerPins', () => []);

/**
 * Decrypts a legacy `encryptedPin` (functions/src/volunteerAccessCore.ts decryptPin, copied here because functions/
 * is a separate CommonJS package): AES-256-GCM, key = SHA-256(secret), payload `iv.tag.ciphertext` in base64url.
 */
export const decryptLegacyPin = (ciphertext: string, secret: string): string => {
  const parts = ciphertext.split('.');
  if (parts.length !== 3) throw new Error('Invalid encrypted PIN payload');
  const [iv, tag, payload] = parts.map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
};

/** Deterministic salt: the same run inputs give the same item (DDB 10.2 step 10: reruns write identical keys and values). */
const saltFor = (pepper: string, tournamentId: string, role: VolunteerRole, revision: number): Buffer =>
  createHmac('sha256', pepper).update(`courtmastr-etl-pin-salt|${tournamentId}|${role}|${revision}`).digest().subarray(0, 16);

const ROLES: readonly VolunteerRole[] = ['checkin', 'scorekeeper'];

export const transformVolunteerAccess = (tournamentId: string, access: unknown, updatedAt: string, state: TransformState): Item[] => {
  const entries = record(access);
  if (!entries) return [];
  const items: Item[] = [];
  for (const role of ROLES) {
    const entry = record(entries[role]);
    if (!entry) continue;
    const legacyEnabled = entry.enabled === true;
    const pinRevision = Math.max(0, Math.trunc(num(entry.pinRevision) ?? 0)) + 1;
    const encrypted = str(entry.encryptedPin);
    let outcome: PinOutcome;
    let pinHash: string | undefined;
    let weak = false;
    if (!encrypted) outcome = 'no_pin';
    else if (!state.options.pinSecret || !state.options.pinPepper) outcome = 'disabled_no_secret';
    else {
      let pin: string | null = null;
      try {
        pin = decryptLegacyPin(encrypted, state.options.pinSecret);
      } catch {
        pin = null;
      }
      if (pin === null) outcome = 'disabled_undecryptable';
      else if (/^\d{4,5}$/.test(pin)) outcome = 'disabled_short_pin';
      else if (!PIN_PATTERN.test(pin)) outcome = 'disabled_invalid_pin';
      else {
        outcome = 'hashed';
        weak = isWeakPin(pin);
        pinHash = hashPinWithSalt(pin, state.options.pinPepper, saltFor(state.options.pinPepper, tournamentId, role, pinRevision), state.options.scryptCost);
      }
    }
    const enabled = legacyEnabled && outcome === 'hashed';
    items.push({
      ...keys.volunteerSecret(tournamentId, role),
      type: 'VolunteerSecret',
      tournamentId,
      role,
      enabled,
      ...(pinHash ? { pinHash, pinSetAt: updatedAt } : {}),
      pinRevision,
      updatedBy: str(entry.updatedBy) ?? 'migration',
      updatedAt,
      ver: 1,
    });
    pinReport(state).push({ tournamentId, role, outcome, legacyEnabled, enabled, pinRevision, ...(weak ? { weak } : {}) });
  }
  return items;
};

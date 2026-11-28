// Validators (DDB 10.2 step 4): checks over the transformed items that must hold before anything is written. A
// blocking finding fails the dry run (exit code 2); warnings are printed in the report and need a human decision.
import { bracketKeys, keys, type Item } from '@courtmastr/services-api';
import type { SourceDoc } from './snapshot';
import { BLOCKING_REJECTS, isValidId, maskKey, shownId } from './transform/common';
import type { TransformResult } from './transform';

export interface ValidationFinding {
  readonly check: string;
  readonly blocking: boolean;
  readonly count: number;
  /** Up to ten examples: keys or paths, never attribute values (no PII in reports). */
  readonly examples: readonly string[];
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly findings: readonly ValidationFinding[];
}

/** DynamoDB's hard item limit is 400 KB; the importer stays under it with headroom for the marshalled form. */
export const MAX_ITEM_BYTES = 380 * 1024;

const PII_ATTRIBUTES = ['email', 'emailNormalized', 'phone', 'contactEmail', 'contactPhone'];
/** Item types allowed to hold PII attributes (DDB 2.4: PII lives on contact items and claims only). */
const PII_TYPES = new Set(['UserContact', 'GlobalPlayerContact', 'TournamentPlayerContact', 'EmailClaim', 'Org']);
const LEGACY_SECRET_ATTRIBUTES = ['encryptedPin', 'maskedPin', 'pin'];
/** Firebase Storage URLs (download, GCS and gs:// forms): Firebase goes away after the rollback window. */
const FIREBASE_STORAGE_URL = /firebasestorage\.|storage\.googleapis\.com|gs:\/\//;

const itemKey = (item: Item): string => `${String(item.PK)}|${String(item.SK)}`;

class Collector {
  private readonly found = new Map<string, { blocking: boolean; count: number; examples: string[] }>();

  hit(check: string, blocking: boolean, example: string): void {
    const entry = this.found.get(check) ?? { blocking, count: 0, examples: [] };
    entry.count += 1;
    if (entry.examples.length < 10) entry.examples.push(maskKey(example));
    this.found.set(check, entry);
  }

  result(): ValidationResult {
    const findings = [...this.found.entries()].map(([check, f]) => ({ check, ...f })).sort((a, b) => a.check.localeCompare(b.check));
    return { ok: findings.every((f) => !f.blocking), findings };
  }
}

export const itemBytes = (item: Item): number => Buffer.byteLength(JSON.stringify(item), 'utf8');

export const validate = (result: TransformResult, docs: readonly SourceDoc[]): ValidationResult => {
  const out = new Collector();
  const byKey = new Map<string, Item>();
  for (const item of result.items) {
    const key = itemKey(item);
    if (byKey.has(key)) out.hit('duplicate_key', true, key);
    byKey.set(key, item);
  }
  const has = (k: { PK: string; SK: string }): boolean => byKey.has(`${k.PK}|${k.SK}`);
  // A legacy participant can hold a display name instead of a registration id; that is a missing registration, not a crash.
  const hasRegistration = (t: string, r: string): boolean => isValidId(r) && has(keys.registration(t, r));

  // Every source document has exactly one outcome: nothing is dropped silently.
  for (const doc of docs) if (!result.outcomes.has(doc.path)) out.hit('document_without_outcome', true, doc.path);

  for (const reject of result.rejects) {
    if (BLOCKING_REJECTS.has(reject.reason)) out.hit(`reject_${reject.reason}`, true, reject.path);
    if (reject.reason === 'pending_score_event') out.hit('pending_score_events_not_drained', true, reject.path);
  }

  for (const item of result.items) {
    const key = itemKey(item);
    if (typeof item.PK !== 'string' || typeof item.SK !== 'string' || item.PK === '' || item.SK === '') out.hit('missing_key', true, key);
    if (typeof item.type !== 'string') out.hit('missing_type', true, key);
    if (itemBytes(item) > MAX_ITEM_BYTES) out.hit('item_too_large', true, key);
    if (!PII_TYPES.has(String(item.type))) for (const a of PII_ATTRIBUTES) if (a in item) out.hit('pii_on_non_contact_item', true, `${key} (${a})`);
    for (const a of LEGACY_SECRET_ATTRIBUTES) if (a in item) out.hit('legacy_pin_material', true, `${key} (${a})`);
    if (item.type === 'User' && 'role' in item) out.hit('role_on_user', true, key);
    if (FIREBASE_STORAGE_URL.test(JSON.stringify(item))) out.hit('firebase_storage_url_in_item', true, key);
    if (item.type === 'VolunteerSecret' && item.enabled === true && typeof item.pinHash !== 'string') out.hit('enabled_volunteer_without_hash', true, key);

    const t = typeof item.tournamentId === 'string' ? item.tournamentId : undefined;
    if (!t) continue;
    if (item.type === 'MatchState') {
      const scope = String(item.scope);
      if (!has(bracketKeys.record(t, scope, 'match', String(item.bracketMatchId)))) out.hit('match_state_without_bracket_match', true, key);
      for (const p of [item.participant1Id, item.participant2Id, item.winnerId]) {
        if (typeof p === 'string' && p !== '' && !hasRegistration(t, p)) out.hit('match_participant_without_registration', true, `${key} -> ${shownId(p)}`);
      }
    } else if (item.type === 'BracketRecord' && item.table === 'participant') {
      const data = item.data as { name?: unknown } | undefined;
      const name = typeof data?.name === 'string' ? data.name : undefined;
      // AGENTS.md section 6: participant.name is the registration id.
      if (name && !hasRegistration(t, name)) out.hit('bracket_participant_without_registration', false, `${key} -> ${shownId(name)}`);
    } else if (item.type === 'RegLink') {
      if (typeof item.playerId === 'string' && !has(keys.player(t, item.playerId))) out.hit('reglink_without_player', true, key);
    } else if (item.type === 'Registration') {
      if (typeof item.categoryId === 'string' && !has(keys.category(t, item.categoryId))) out.hit('registration_without_category', true, key);
      if (item.status === 'checked_in') out.hit('registration_status_checked_in', true, key);
    }
  }
  if (!byKey.has(`${keys.platformCounters.PK}|${keys.platformCounters.SK}`)) out.hit('platform_counters_missing', true, 'PLATFORM|COUNTERS');
  return out.result();
};

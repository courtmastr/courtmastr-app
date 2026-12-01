// Validators (DDB 10.2 step 4): checks over the transformed items that must hold before anything is written. A
// blocking finding fails the dry run (exit code 2); warnings are printed in the report and need a human decision.
import { decodeLedgerSlot, formatCheckInDateKey } from '@courtmastr/domain';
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
  peopleChecks(result.items, byKey, out);
  calendarChecks(result, out);
  attendanceAgainstSource(result, docs, out);
  return out.result();
};

/**
 * Spec 07 7a: report-only checks on people, bibs, attendance and revisions. They never block: a hit needs a human
 * decision. The slot checks are in calendarChecks.
 */
const peopleChecks = (items: readonly Item[], byKey: ReadonlyMap<string, Item>, out: Collector): void => {
  const tp = (t: string, id: string): string => `${t}|${id}`;
  const rosterPeople = new Map<string, Set<string>>();
  const personOfPlayer = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'TournamentPlayer' || typeof item.tournamentId !== 'string') continue;
    const person = typeof item.globalPlayerId === 'string' ? item.globalPlayerId : String(item.id);
    personOfPlayer.set(tp(item.tournamentId, String(item.id)), person);
    const set = rosterPeople.get(item.tournamentId) ?? new Set<string>();
    set.add(person);
    rosterPeople.set(item.tournamentId, set);
  }
  const personsOfReg = new Map<string, string[]>();
  for (const item of items) {
    if (item.type !== 'RegLink' || typeof item.tournamentId !== 'string') continue;
    const person = personOfPlayer.get(tp(item.tournamentId, String(item.playerId)));
    if (!person) continue;
    const key = tp(item.tournamentId, String(item.registrationId));
    personsOfReg.set(key, [...(personsOfReg.get(key) ?? []), person]);
  }

  const courtOf = new Map<string, { court: string; key: string }>();
  const bibsOf = new Map<string, number>();
  for (const item of items) {
    const t = typeof item.tournamentId === 'string' ? item.tournamentId : undefined;
    if (!t) continue;
    const key = itemKey(item);
    if (item.type === 'MatchState') {
      if (item.status === 'in_progress' && typeof item.courtId === 'string') {
        for (const reg of [item.participant1Id, item.participant2Id]) {
          for (const person of typeof reg === 'string' ? (personsOfReg.get(tp(t, reg)) ?? []) : []) {
            const seen = courtOf.get(tp(t, person));
            if (seen && seen.court !== item.courtId) out.hit('person_on_two_courts', false, `${seen.key} + ${key}`);
            else courtOf.set(tp(t, person), { court: item.courtId, key });
          }
        }
      }
      // A played final (completed or walkover, not a bye) holds revision 1 after import (decision 3).
      if ((item.status === 'completed' || item.status === 'walkover') && item.bye !== true) {
        const k = keys.resultRevision(t, String(item.apiMatchId), Number(item.resultRevision ?? 1));
        const revision = byKey.get(`${k.PK}|${k.SK}`);
        if (!revision) out.hit('final_match_without_revision', false, key);
        else if ((revision.winnerId ?? null) !== (item.winnerId ?? null)) out.hit('revision_winner_mismatch', false, key);
      }
    } else if (item.type === 'Bib') {
      const n = (bibsOf.get(tp(t, String(item.personId))) ?? 0) + 1;
      bibsOf.set(tp(t, String(item.personId)), n);
      if (n === 2) out.hit('person_with_two_bibs', false, key);
    } else if (item.type === 'Attendance') {
      if (!rosterPeople.get(t)?.has(String(item.personId))) out.hit('attendance_person_not_on_roster', false, key);
    }
  }
};

/**
 * Spec 07 7a (decisions 4 and 5): a slot of a migrated tournament whose match is not imported is reported; a rule break
 * on the run day or later (sections.calendar, from transform/ledger.ts) blocks, because the calendar would refuse the
 * next edit of that day. Breaks on earlier days are only counted in the report.
 */
const calendarChecks = (result: TransformResult, out: Collector): void => {
  const matches = new Set<string>();
  for (const item of result.items) if (item.type === 'MatchState') matches.add(`${String(item.tournamentId)}|${String(item.apiMatchId)}`);
  for (const item of result.items) {
    if (item.type !== 'Ledger') continue;
    for (const [matchId, value] of Object.entries((item.slots as Record<string, string> | undefined) ?? {})) {
      const owner = decodeLedgerSlot(value).owner;
      const tournamentId = owner?.startsWith('t:') ? owner.slice(2) : null;
      if (tournamentId && !matches.has(`${tournamentId}|${matchId}`)) out.hit('ledger_slot_without_match', false, `${itemKey(item)} -> ${shownId(matchId)}`);
    }
  }
  const calendar = result.sections.calendar as { reconcile?: { plannedIn: number; slots: number; skipped: number }; breaks?: { future?: { matchId: string; code: string }[] } } | undefined;
  for (const b of calendar?.breaks?.future ?? []) {
    // A future time with no court lands unplanned (planner ruling): report it as a match to re-plan, never block on it.
    if (b.code === 'COURT_UNSET') out.hit('calendar_replan', false, shownId(b.matchId));
    else out.hit('calendar_future_break', true, `${shownId(b.matchId)} (${b.code})`);
  }
  // Every planned match is a slot or a reported skip: a gap means a plan was dropped without a line in the report.
  const r = calendar?.reconcile;
  if (r && r.plannedIn !== r.slots + r.skipped) out.hit('calendar_plans_unaccounted', true, `planned ${r.plannedIn} != slots ${r.slots} + skipped ${r.skipped}`);
};

const REGISTRATION_DOC = /^tournaments\/([^/]+)\/registrations\/([^/]+)$/;
const rec = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/**
 * Spec 07 7a (planner ruling): past-day attendance has no API read path, so it is checked on the item set. Every
 * ATT#<day>#<person> item must equal the legacy check-ins of that person's registrations on that day (present when any
 * entry had them present), and every legacy check-in must have its item. Report-only.
 */
const attendanceAgainstSource = (result: TransformResult, docs: readonly SourceDoc[], out: Collector): void => {
  const aliases = result.sections.rosterAliases instanceof Map ? (result.sections.rosterAliases as Map<string, { survivorRowId: string }>) : new Map<string, { survivorRowId: string }>();
  const zoneOf = new Map<string, string>();
  const personOf = new Map<string, string>();
  const actual = new Map<string, { present: boolean; key: string }>();
  for (const item of result.items) {
    if (item.type === 'Tournament' && typeof item.timezone === 'string') zoneOf.set(String(item.id), item.timezone);
    else if (item.type === 'TournamentPlayer' && typeof item.globalPlayerId === 'string') personOf.set(`${String(item.tournamentId)}|${String(item.id)}`, item.globalPlayerId);
    else if (item.type === 'Attendance') actual.set(`${String(item.tournamentId)}|${String(item.dateKey)}|${String(item.personId)}`, { present: item.disposition === 'present', key: itemKey(item) });
  }
  const expected = new Map<string, boolean>();
  for (const doc of docs) {
    const m = REGISTRATION_DOC.exec(doc.path);
    if (!m || !doc.data || !result.outcomes.has(doc.path) || result.rejects.some((r) => r.path === doc.path)) continue;
    const t = m[1];
    const data = doc.data;
    const days: { day: string; presence?: Record<string, unknown> }[] = [];
    const daily = rec(data.dailyCheckIns);
    if (daily) {
      for (const [day, v] of Object.entries(daily)) if (/^\d{4}-\d{2}-\d{2}$/.test(day) && rec(v)) days.push({ day, presence: rec(rec(v)?.presence) });
    } else if ((data.status === 'checked_in' || data.isCheckedIn === true) && typeof data.checkedInAt === 'string' && !Number.isNaN(Date.parse(data.checkedInAt))) {
      days.push({ day: formatCheckInDateKey(new Date(data.checkedInAt), zoneOf.get(t) ?? 'America/Chicago'), presence: rec(data.participantPresence) });
    }
    for (const { day, presence } of days) {
      for (const source of [data.playerId, data.partnerPlayerId]) {
        if (typeof source !== 'string' || source === '') continue;
        const row = aliases.get(`${t}/${source}`)?.survivorRowId ?? source;
        const key = `${t}|${day}|${personOf.get(`${t}|${row}`) ?? row}`;
        const present = presence ? presence[source] === true || presence[row] === true : true;
        expected.set(key, (expected.get(key) ?? false) || present);
      }
    }
  }
  for (const [key, present] of expected) {
    const a = actual.get(key);
    if (!a) out.hit('attendance_missing_for_legacy_check_in', false, key);
    else if (a.present !== present) out.hit('attendance_differs_from_legacy', false, a.key);
  }
  for (const [key, a] of actual) if (!expected.has(key)) out.hit('attendance_without_legacy_check_in', false, a.key);
};


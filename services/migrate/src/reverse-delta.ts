// Reverse delta for the 72 h rollback (O10, DDB 10.3): every item changed after cutover becomes a Firestore write
// in the legacy shape, so Firebase can take traffic again without losing what happened on AWS. Only the
// operational state an event day changes is carried back: tournaments, categories, registrations (and their
// check-ins), tournament players, courts, match state, and the bracket records of a scope that changed. A
// registration or player created on AWS after the cutover (a walk-in) is written in full. Each write has an updateMask,
// so legacy fields the API never owned stay untouched.
//
// Check-ins come from the per-person Attendance items (slice 2a, spec 07 decision 11): a changed attendance day is
// written back as dailyCheckIns.<day> on every registration of that person, with the presence of all its players.
//
// Limits (documented in the runbook): deletions cannot be seen in an item set and are not replayed; items created
// on AWS that have no legacy counterpart (revisions past 1, the ledger, sessions, claims, displays, notifications,
// uploads) are not carried back and are counted under `skipped`.
import { parseScope, type Item } from '@courtmastr/services-api';
import { encodeFields } from './firestore/values';
import type { RestWrite } from './firestore/rest';

export interface DeltaWrite {
  readonly path: string;
  readonly data: Record<string, unknown>;
  /** Field paths for the updateMask; undefined replaces the whole document (bracket records). */
  readonly mask?: readonly string[];
  readonly source: string;
}

export interface DeltaPlan {
  readonly cutoverAt: string;
  readonly writes: readonly DeltaWrite[];
  readonly skipped: Record<string, number>;
}

/** Firestore field path segment: simple names stay bare, anything else is backtick-quoted. */
export const fieldSegment = (name: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``);

const pick = (item: Item, fields: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f] = item[f] === undefined ? null : item[f];
  return out;
};

const scopeRoot = (t: string, scope: string): string => {
  const { categoryId, levelId } = parseScope(scope);
  if (!categoryId || categoryId === '_') return `tournaments/${t}`;
  return levelId ? `tournaments/${t}/categories/${categoryId}/levels/${levelId}` : `tournaments/${t}/categories/${categoryId}`;
};

const TOURNAMENT_FIELDS = ['name', 'description', 'status', 'state', 'startDate', 'endDate', 'location', 'settings', 'slug', 'archived', 'updatedAt'];
const CATEGORY_FIELDS = ['name', 'status', 'format', 'checkInOpen', 'checkInOpensAt', 'checkInClosesAt', 'seedingEnabled', 'updatedAt'];
const REGISTRATION_FIELDS = ['status', 'seed', 'bibNumber', 'paymentStatus', 'paymentNote', 'approvedAt', 'approvedBy', 'updatedAt'];
/** Fields a document created on AWS after the cutover needs on top of the update fields (a walk-in). */
const REGISTRATION_CREATE_FIELDS = ['categoryId', 'participantType', 'playerId', 'partnerPlayerId', 'teamName', 'registeredBy', 'registeredAt', 'createdAt'];
const PLAYER_FIELDS = ['firstName', 'lastName', 'skillLevel', 'userId', 'globalPlayerId', 'updatedAt'];
const MATCH_FIELDS = ['status', 'winnerId', 'scores', 'courtId', 'participant1Id', 'participant2Id', 'startedAt', 'completedAt', 'calledAt', 'plannedStartAt', 'plannedEndAt', 'queuedAt', 'walkoverReason', 'corrected', 'correctionCount', 'updatedAt'];

const changedAt = (item: Item): string | undefined => (typeof item.updatedAt === 'string' ? item.updatedAt : typeof item.createdAt === 'string' ? item.createdAt : undefined);

export const buildReverseDelta = (items: readonly Item[], cutoverAt: string): DeltaPlan => {
  const cut = Date.parse(cutoverAt);
  if (Number.isNaN(cut)) throw new Error(`invalid cutover time ${cutoverAt}`);
  const writes: DeltaWrite[] = [];
  const skipped: Record<string, number> = {};
  const changedScopes = new Set<string>();
  const refs = new Map<string, string>();
  // MatchRef: TOURN#<t>#BRKT / MREF#<apiMatchId> -> bracketMatchId (the court's legacy currentMatchId).
  // Registrations whose players are all present on some day: the legacy status fast path is 'checked_in'.
  const checkedIn = new Set<string>();
  // Attendance is per person and day; a registration's check-in is the presence of its players (RegLink).
  const playersOf = new Map<string, string[]>();
  const regsOf = new Map<string, string[]>();
  const attendance = new Map<string, Item>();
  // TournamentPlayerContact items carry no timestamps; they go back with their player.
  const contacts = new Map<string, Item>();
  for (const item of items) {
    if (item.type === 'MatchRef') refs.set(`${String(item.PK).replace(/^TOURN#/, '').replace(/#BRKT$/, '')}|${String(item.SK).replace(/^MREF#/, '')}`, String(item.bracketMatchId));
    else if (item.type === 'RegLink') {
      const reg = `${String(item.tournamentId)}|${String(item.registrationId)}`;
      const player = `${String(item.tournamentId)}|${String(item.playerId)}`;
      playersOf.set(reg, [...(playersOf.get(reg) ?? []), String(item.playerId)]);
      regsOf.set(player, [...(regsOf.get(player) ?? []), String(item.registrationId)]);
    } else if (item.type === 'Attendance') attendance.set(`${String(item.tournamentId)}|${String(item.dateKey)}|${String(item.playerId)}`, item);
    else if (item.type === 'TournamentPlayerContact') contacts.set(`${String(item.PK)}|${String(item.SK).replace(/^PII#PLAYER#/, '')}`, item);
  }
  const presenceOn = (t: string, day: string, registrationId: string): Record<string, boolean> =>
    Object.fromEntries((playersOf.get(`${t}|${registrationId}`) ?? []).map((p) => [p, attendance.get(`${t}|${day}|${p}`)?.disposition === 'present']));
  for (const a of attendance.values()) {
    const t = String(a.tournamentId);
    for (const r of regsOf.get(`${t}|${String(a.playerId)}`) ?? []) if (Object.values(presenceOn(t, String(a.dateKey), r)).every(Boolean)) checkedIn.add(`${t}|${r}`);
  }
  const attendanceDays = new Set<string>();
  const isNew = (item: Item): boolean => typeof item.createdAt === 'string' && Date.parse(item.createdAt) > cut;

  for (const item of items) {
    const at = changedAt(item);
    if (!at || Date.parse(at) <= cut) continue;
    const t = String(item.tournamentId ?? '');
    const source = `${String(item.PK)}|${String(item.SK)}`;
    switch (item.type) {
      case 'Tournament':
        writes.push({ path: `tournaments/${String(item.id)}`, data: pick(item, TOURNAMENT_FIELDS), mask: TOURNAMENT_FIELDS, source });
        break;
      case 'Category':
        writes.push({ path: `tournaments/${t}/categories/${String(item.id)}`, data: pick(item, CATEGORY_FIELDS), mask: CATEGORY_FIELDS, source });
        break;
      case 'Registration': {
        const fields = isNew(item) ? [...REGISTRATION_FIELDS, ...REGISTRATION_CREATE_FIELDS] : REGISTRATION_FIELDS;
        const data = pick(item, fields);
        if (data.status === 'approved' && checkedIn.has(`${t}|${String(item.id)}`)) data.status = 'checked_in';
        writes.push({ path: `tournaments/${t}/registrations/${String(item.id)}`, data, mask: fields, source });
        break;
      }
      case 'TournamentPlayer': {
        const contact = contacts.get(`${String(item.PK)}|${String(item.id)}`);
        const fields = [...PLAYER_FIELDS, 'email', 'phone', ...(isNew(item) ? ['createdAt'] : [])];
        const data = { ...pick(item, fields), email: contact?.email ?? null, phone: contact?.phone ?? null };
        writes.push({ path: `tournaments/${t}/players/${String(item.id)}`, data, mask: fields, source });
        break;
      }
      case 'Attendance': {
        // One write per registration and day, whichever of its players changed.
        const day = String(item.dateKey);
        for (const r of regsOf.get(`${t}|${String(item.playerId)}`) ?? []) {
          if (attendanceDays.has(`${t}|${day}|${r}`)) continue;
          attendanceDays.add(`${t}|${day}|${r}`);
          const presence = presenceOn(t, day, r);
          const all = Object.values(presence).every(Boolean);
          const entry = { checkedInAt: item.updatedAt ?? null, presence, source: item.source ?? 'admin' };
          writes.push({
            path: `tournaments/${t}/registrations/${r}`,
            // The legacy SPA reads dailyCheckIns.<day> and the status fast path.
            data: { dailyCheckIns: { [day]: entry }, isCheckedIn: all, ...(all ? { status: 'checked_in', checkedInAt: item.updatedAt ?? null } : {}) },
            mask: [`dailyCheckIns.${fieldSegment(day)}`, 'isCheckedIn', ...(all ? ['status', 'checkedInAt'] : [])],
            source,
          });
        }
        break;
      }
      case 'Court': {
        // Slice 3: a court lives under its venue and stores no tournament. Transition 3a venues share the tournament's id.
        const tc = String(item.tournamentId ?? item.venueId ?? '');
        const current = item.currentMatch as { matchId?: string; bracketMatchId?: string } | undefined;
        const currentMatchId = current ? (current.bracketMatchId ?? refs.get(`${tc}|${String(current.matchId)}`) ?? null) : null;
        writes.push({
          path: `tournaments/${tc}/courts/${String(item.id)}`,
          data: { name: item.name ?? null, number: item.number ?? null, status: item.status ?? 'available', currentMatchId, maintenanceReason: item.maintenanceReason ?? null, updatedAt: item.updatedAt ?? null },
          mask: ['name', 'number', 'status', 'currentMatchId', 'maintenanceReason', 'updatedAt'],
          source,
        });
        break;
      }
      case 'MatchState':
        writes.push({ path: `${scopeRoot(t, String(item.scope))}/match_scores/${String(item.bracketMatchId)}`, data: pick(item, MATCH_FIELDS), mask: MATCH_FIELDS, source });
        break;
      case 'BracketScope':
        changedScopes.add(`${t}|${String(item.scope)}`);
        break;
      default:
        skipped[String(item.type)] = (skipped[String(item.type)] ?? 0) + 1;
    }
  }
  // A changed scope (regenerated pools, an elimination stage) rewrites all of its bracket records in full.
  for (const item of items) {
    if (item.type !== 'BracketRecord') continue;
    const scope = String(item.scope);
    const t = String(item.PK).replace(/^TOURN#/, '').replace(/#BRKT$/, '');
    if (!changedScopes.has(`${t}|${scope}`)) continue;
    const data = item.data as Record<string, unknown>;
    writes.push({ path: `${scopeRoot(t, scope)}/${String(item.table)}/${String(data.id)}`, data, source: `${String(item.PK)}|${String(item.SK)}` });
  }
  writes.sort((a, b) => a.path.localeCompare(b.path));
  return { cutoverAt, writes, skipped };
};

/** Delta writes -> Firestore REST commit writes, in chunks of at most 500 (one commit each). */
export const toCommitBatches = (writes: readonly DeltaWrite[], fullName: (path: string) => string, size = 500): RestWrite[][] => {
  const batches: RestWrite[][] = [];
  for (let i = 0; i < writes.length; i += size) {
    batches.push(
      writes.slice(i, i + size).map((w) => ({
        update: { name: fullName(w.path), fields: encodeFields(w.data) },
        ...(w.mask ? { updateMask: { fieldPaths: [...w.mask] } } : {}),
      })),
    );
  }
  return batches;
};

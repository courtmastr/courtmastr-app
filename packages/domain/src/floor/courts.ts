// Live court control as state transitions (competition core, slice 1): assign, call to court (on deck), undo and
// replace a call, start, complete with release and on-deck promotion, and reset. Each command decides on an
// in-memory state and returns the next state plus the conditions its write must carry. The slice 2 handlers turn
// those conditions into DynamoDB ConditionExpressions (court item, match item, one claim item per person), so a
// rule never depends on a read made before the write. Person and court overlap and rest go through
// validatePlacement, the same rule as planning; rest is measured from the actual finish.
import { isPresent, recordAttendance, type AttendanceBook, type AttendanceDisposition } from './attendance';
import {
  applyOverride,
  findWindowConflict,
  validatePlacement,
  type CourtWindow,
  type Placement,
  type PlacementConflictCode,
  type PlacementOverride,
} from '../planning/placement';

export type FloorMatchStatus = 'ready' | 'called' | 'on_court' | 'in_progress' | 'done';

/** A tournament match or a league fixture: the floor does not care which. */
export interface FloorMatch {
  id: string;
  personIds: string[];
  status: FloorMatchStatus;
  courtId?: string;
  /** The rest or attendance override recorded when the match was called or assigned; promotion carries it. */
  override?: { reason: string; lifted: FloorConflict[] };
}

/** Playing now and called next are separate fields. */
export interface FloorCourt {
  id: string;
  current?: string;
  onDeck?: string;
}

/** The person claim item: the match they are called to or playing, and when they last finished. */
export interface PersonLive {
  matchId?: string;
  lastFinishedAt?: number;
  lastMatchId?: string;
}

export interface FloorState {
  courts: Record<string, FloorCourt>;
  matches: Record<string, FloorMatch>;
  persons: Record<string, PersonLive>;
  attendance: AttendanceBook;
  /** The venue-day court windows (read from the ledger item). When given with a competition, it must hold the court. */
  windows?: readonly CourtWindow[];
  /** The ledger's `windowsVersion` read with `windows`. */
  windowsVersion?: number;
}

export interface FloorRules {
  restMinutes: number;
  competitionId?: string;
}

/** What must still be true when the write lands. `undefined` fields are not checked; `null` means absent. */
export type FloorCondition =
  | { item: 'court'; courtId: string; current?: string | null; onDeck?: string | null }
  | { item: 'match'; matchId: string; status: FloorMatchStatus; courtId?: string | null; personIds?: readonly string[] }
  | { item: 'person'; personId: string; matchId: string | null; finishedBy?: number }
  | { item: 'attendance'; personId: string; present?: true; version?: number | null }
  /** The windows the decision read are unchanged (the ledger's `windowsVer = :read`). */
  | { item: 'window'; version: number };

export type FloorConflictCode = PlacementConflictCode | 'NOT_PRESENT' | 'ON_DECK_TAKEN' | 'WRONG_STATE' | 'PERSON_ON_COURT';

export interface FloorConflict {
  code: FloorConflictCode;
  conflictingMatchId: string | null;
  courtId: string | null;
  personId: string | null;
  nextFreeAt: number | null;
  holder?: string;
  overridable: boolean;
}

export type FloorResult =
  | { ok: true; state: FloorState; conditions: FloorCondition[]; overridden: FloorConflict[] }
  | { ok: false; conflicts: FloorConflict[] };

const conflict = (code: FloorConflictCode, extra: Partial<FloorConflict> = {}): FloorConflict => ({
  code,
  conflictingMatchId: null,
  courtId: null,
  personId: null,
  nextFreeAt: null,
  overridable: false,
  ...extra,
});

const refuse = (code: FloorConflictCode, extra: Partial<FloorConflict> = {}): FloorResult => ({ ok: false, conflicts: [conflict(code, extra)] });

/** Live commitments of every other match as placements: busy from now on, and each person's last finish for rest. */
function livePlacements(state: FloorState, matchId: string, now: number): Placement[] {
  const busy: Placement[] = Object.values(state.matches)
    .filter((m) => m.id !== matchId && (m.status === 'called' || m.status === 'on_court' || m.status === 'in_progress'))
    .map((m) => ({ matchId: m.id, courtId: m.status === 'called' ? null : (m.courtId ?? null), personIds: m.personIds, start: now, end: Infinity }));
  // A court holding a match the state does not know (another competition at a shared venue) is busy too.
  const held: Placement[] = Object.values(state.courts).flatMap((c) =>
    c.current !== undefined && c.current !== matchId && state.matches[c.current] === undefined ? [{ matchId: c.current, courtId: c.id, personIds: [], start: now, end: Infinity }] : [],
  );
  const rested: Placement[] = Object.entries(state.persons).flatMap(([personId, p]) =>
    p.lastFinishedAt === undefined
      ? []
      : [{ matchId: p.lastMatchId ?? `finished:${personId}`, courtId: null, personIds: [personId], start: p.lastFinishedAt - 1, end: p.lastFinishedAt }],
  );
  return [...busy, ...held, ...rested];
}

/** A live placement has no planned end: probe the first minute against everything that is busy from now on. */
function liveConflicts(state: FloorState, match: FloorMatch, courtId: string | null, now: number, restMinutes: number): FloorConflict[] {
  const decision = validatePlacement(
    // Not skipped by id: a match reset from done and placed again still owes its people the rest after that finish.
    { matchId: `live:${match.id}`, courtId, personIds: match.personIds, start: now, end: now + 1 },
    livePlacements(state, match.id, now),
    { restMinutes },
  );
  return decision.ok ? [] : decision.conflicts;
}

const windowsApply = (state: FloorState, rules: FloorRules): rules is FloorRules & { competitionId: string } =>
  state.windows !== undefined && rules.competitionId !== undefined;

const courtHeld = (state: FloorState, rules: FloorRules, courtId: string, now: number): FloorConflict[] => {
  if (!windowsApply(state, rules)) return [];
  const found = findWindowConflict({ matchId: '', courtId, personIds: [], start: now, end: now + 1 }, state.windows ?? [], rules.competitionId);
  return found ? [found] : [];
};

/**
 * The blockers shared by assign and call: the competition holds the court, every person is free and rested, and
 * every person is present. `courtId` is null for a call (the court may be playing).
 */
function blockers(state: FloorState, match: FloorMatch, court: FloorCourt, courtId: string | null, now: number, rules: FloorRules): FloorConflict[] {
  const found: FloorConflict[] = [...courtHeld(state, rules, court.id, now), ...liveConflicts(state, match, courtId, now, rules.restMinutes)];
  if (court.onDeck && court.onDeck !== match.id) found.push(conflict('ON_DECK_TAKEN', { conflictingMatchId: court.onDeck, courtId: court.id }));
  for (const personId of match.personIds) {
    if (!isPresent(state.attendance[personId])) found.push(conflict('NOT_PRESENT', { personId, overridable: true }));
  }
  return found;
}

/** Per person: the claim (free, and rested unless rest was overridden) and attendance (present, or when overridden the version read); the window. */
function placeConditions(state: FloorState, match: FloorMatch, claimed: string | null, now: number, rules: FloorRules, overridden: FloorConflict[]): FloorCondition[] {
  const restLifted = new Set(overridden.filter((c) => c.code === 'PLAYER_REST').map((c) => c.personId));
  const presenceLifted = new Set(overridden.filter((c) => c.code === 'NOT_PRESENT').map((c) => c.personId));
  return [
    ...match.personIds.map((personId): FloorCondition => ({
      item: 'person',
      personId,
      matchId: claimed,
      ...(restLifted.has(personId) ? {} : { finishedBy: now - rules.restMinutes }),
    })),
    // An attendance override rests on the record read, so the recorded override stays true when it lands.
    ...match.personIds.map((personId): FloorCondition =>
      presenceLifted.has(personId)
        ? { item: 'attendance', personId, version: state.attendance[personId]?.version ?? null }
        : { item: 'attendance', personId, present: true },
    ),
    ...(windowsApply(state, rules) ? [{ item: 'window' as const, version: state.windowsVersion ?? 0 }] : []),
  ];
}

const recorded = (overridden: FloorConflict[], override?: PlacementOverride): Pick<FloorMatch, 'override'> =>
  overridden.length > 0 && override ? { override: { reason: override.reason, lifted: overridden } } : {};

const setPersons = (state: FloorState, personIds: readonly string[], patch: (p: PersonLive) => PersonLive): Record<string, PersonLive> => {
  const persons = { ...state.persons };
  for (const id of personIds) persons[id] = patch(persons[id] ?? {});
  return persons;
};

/** Put a ready match on a free court, or walk the on-deck match on. Rest and attendance may be overridden. */
export function assignToCourt(
  state: FloorState,
  cmd: { matchId: string; courtId: string; now: number },
  rules: FloorRules,
  override?: PlacementOverride,
): FloorResult {
  const match = state.matches[cmd.matchId];
  const court = state.courts[cmd.courtId];
  if (!match || !court) return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId, courtId: cmd.courtId });
  const promotion = match.status === 'called' && match.courtId === court.id && court.onDeck === match.id;
  if (match.status !== 'ready' && !promotion) return refuse('WRONG_STATE', { conflictingMatchId: match.id, courtId: match.courtId ?? null });

  // A called match walking onto its own court is the promotion: the override recorded on the call still holds.
  const effective = override ?? (promotion && match.override ? { reason: match.override.reason } : undefined);
  const decision = applyOverride(blockers(state, match, court, court.id, cmd.now, rules), effective);
  if (!decision.ok) return decision;
  const conditions: FloorCondition[] = [
    { item: 'court', courtId: court.id, current: null, onDeck: promotion ? match.id : null },
    { item: 'match', matchId: match.id, status: match.status, courtId: promotion ? court.id : null, personIds: match.personIds },
    ...placeConditions(state, match, promotion ? match.id : null, cmd.now, rules, decision.overridden),
  ];
  const next: FloorState = {
    ...state,
    courts: { ...state.courts, [court.id]: { id: court.id, current: match.id } },
    matches: { ...state.matches, [match.id]: { ...match, status: 'on_court', courtId: court.id, ...recorded(decision.overridden, effective) } },
    persons: setPersons(state, match.personIds, (p) => ({ ...p, matchId: match.id })),
  };
  return { ok: true, state: next, conditions, overridden: decision.overridden };
}

/**
 * Start play with no court (a scorer starts a waiting match where it stands). Its people are claimed like a placement,
 * with the same person blockers (busy, rest, attendance; rest and attendance may be overridden); the claim names no
 * court. Completion releases them.
 */
export function startWithoutCourt(state: FloorState, cmd: { matchId: string; now: number }, rules: FloorRules, override?: PlacementOverride): FloorResult {
  const match = state.matches[cmd.matchId];
  if (!match || match.status !== 'ready') return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId });
  const found = liveConflicts(state, match, null, cmd.now, rules.restMinutes);
  for (const personId of match.personIds) {
    if (!isPresent(state.attendance[personId])) found.push(conflict('NOT_PRESENT', { personId, overridable: true }));
  }
  const decision = applyOverride(found, override);
  if (!decision.ok) return decision;
  return {
    ok: true,
    overridden: decision.overridden,
    conditions: [
      { item: 'match', matchId: match.id, status: 'ready', courtId: null, personIds: match.personIds },
      ...placeConditions(state, match, null, cmd.now, rules, decision.overridden).filter((c) => c.item !== 'window'),
    ],
    state: {
      ...state,
      matches: { ...state.matches, [match.id]: { ...match, status: 'in_progress', ...recorded(decision.overridden, override) } },
      persons: setPersons(state, match.personIds, (p) => ({ ...p, matchId: match.id })),
    },
  };
}

/**
 * Free the court of a match in play (the court is needed, the match goes on later or elsewhere). The people stay
 * claimed until the match completes; the on-deck call stays.
 */
export function vacateCourt(state: FloorState, cmd: { matchId: string }): FloorResult {
  const match = state.matches[cmd.matchId];
  const court = match?.courtId ? state.courts[match.courtId] : undefined;
  if (!match || match.status !== 'in_progress' || !court || court.current !== match.id) return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId });
  const { courtId: _court, ...rest } = match;
  return {
    ok: true,
    overridden: [],
    conditions: [
      { item: 'court', courtId: court.id, current: match.id },
      { item: 'match', matchId: match.id, status: 'in_progress', courtId: court.id, personIds: match.personIds },
      ...match.personIds.map((personId): FloorCondition => ({ item: 'person', personId, matchId: match.id })),
    ],
    state: {
      ...state,
      courts: { ...state.courts, [court.id]: { id: court.id, ...(court.onDeck ? { onDeck: court.onDeck } : {}) } },
      matches: { ...state.matches, [match.id]: rest },
    },
  };
}

/**
 * Call a ready match to a court as next up. The court may be playing; its on-deck field must be empty. The blockers
 * are the assign blockers, checked now; a rest or attendance override needs a reason and is recorded on the match, so
 * the promotion on completion carries it and checks nothing new.
 */
export function callToCourt(
  state: FloorState,
  cmd: { matchId: string; courtId: string; now: number },
  rules: FloorRules,
  override?: PlacementOverride,
): FloorResult {
  const match = state.matches[cmd.matchId];
  const court = state.courts[cmd.courtId];
  if (!match || !court || match.status !== 'ready') return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId, courtId: cmd.courtId });
  const decision = applyOverride(blockers(state, match, court, null, cmd.now, rules), override);
  if (!decision.ok) return decision;
  return {
    ok: true,
    overridden: decision.overridden,
    conditions: [
      { item: 'court', courtId: court.id, onDeck: null },
      { item: 'match', matchId: match.id, status: 'ready', courtId: null, personIds: match.personIds },
      ...placeConditions(state, match, null, cmd.now, rules, decision.overridden),
    ],
    state: {
      ...state,
      courts: { ...state.courts, [court.id]: { ...court, onDeck: match.id } },
      matches: { ...state.matches, [match.id]: { ...match, status: 'called', courtId: court.id, ...recorded(decision.overridden, override) } },
      persons: setPersons(state, match.personIds, (p) => ({ ...p, matchId: match.id })),
    },
  };
}

/**
 * The single release path: frees the court field that names the match and every person on it. Complete stamps the
 * finish and promotes the on-deck match; undo and reset just free.
 */
function release(
  state: FloorState,
  match: FloorMatch,
  outcome: { status: 'ready' | 'done'; finishedAt?: number; promote: boolean },
): { state: FloorState; conditions: FloorCondition[] } {
  const court = match.courtId ? state.courts[match.courtId] : undefined;
  const conditions: FloorCondition[] = [
    { item: 'match', matchId: match.id, status: match.status, courtId: match.courtId ?? null, personIds: match.personIds },
    ...match.personIds.map((personId): FloorCondition => ({ item: 'person', personId, matchId: match.id })),
  ];
  const courts = { ...state.courts };
  const matches: Record<string, FloorMatch> = { ...state.matches, [match.id]: { id: match.id, personIds: match.personIds, status: outcome.status } };
  if (court) {
    if (court.onDeck === match.id) {
      conditions.unshift({ item: 'court', courtId: court.id, onDeck: match.id });
      courts[court.id] = { id: court.id, ...(court.current ? { current: court.current } : {}) };
    } else if (outcome.promote && court.onDeck) {
      const deck = state.matches[court.onDeck];
      conditions.unshift({ item: 'court', courtId: court.id, current: match.id, onDeck: court.onDeck }, { item: 'match', matchId: deck.id, status: 'called', courtId: court.id, personIds: deck.personIds });
      courts[court.id] = { id: court.id, current: deck.id };
      matches[deck.id] = { ...deck, status: 'on_court' };
    } else {
      // Completing must see the on-deck field empty too, or a match called meanwhile would miss its promotion.
      conditions.unshift({ item: 'court', courtId: court.id, current: match.id, ...(outcome.promote ? { onDeck: null } : {}) });
      courts[court.id] = { id: court.id, ...(court.onDeck ? { onDeck: court.onDeck } : {}) };
    }
  }
  const persons = setPersons(state, match.personIds, (p): PersonLive => {
    if (outcome.finishedAt !== undefined) return { lastFinishedAt: outcome.finishedAt, lastMatchId: match.id };
    if (p.lastFinishedAt === undefined) return {};
    return { lastFinishedAt: p.lastFinishedAt, ...(p.lastMatchId ? { lastMatchId: p.lastMatchId } : {}) };
  });
  return { state: { ...state, courts, matches, persons }, conditions };
}

export function undoCall(state: FloorState, cmd: { matchId: string; courtId: string }): FloorResult {
  const match = state.matches[cmd.matchId];
  const court = state.courts[cmd.courtId];
  if (!match || !court || match.status !== 'called' || court.onDeck !== match.id) return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId, courtId: cmd.courtId });
  return { ok: true, overridden: [], ...release(state, match, { status: 'ready', promote: false }) };
}

/**
 * Replace the on-deck match in one write. Preconditions are those of the state read first, so a person in both
 * matches is touched once (one write per record).
 */
export function replaceCall(state: FloorState, cmd: { matchId: string; courtId: string; now: number }, rules: FloorRules): FloorResult {
  const onDeck = state.courts[cmd.courtId]?.onDeck;
  if (!onDeck) return refuse('WRONG_STATE', { courtId: cmd.courtId });
  const undone = undoCall(state, { matchId: onDeck, courtId: cmd.courtId });
  if (!undone.ok) return undone;
  const called = callToCourt(undone.state, cmd, rules);
  if (!called.ok) return called;
  return { ok: true, overridden: [], state: called.state, conditions: firstPerItem([...undone.conditions, ...called.conditions]) };
}

const itemKey = (c: FloorCondition): string =>
  c.item === 'window' ? 'window' : c.item === 'court' ? `court#${c.courtId}` : c.item === 'match' ? `match#${c.matchId}` : `${c.item}#${c.personId}`;

/** Keep the first condition per item: it describes the state that was read. */
const firstPerItem = (conditions: FloorCondition[]): FloorCondition[] => {
  const seen = new Set<string>();
  return conditions.filter((c) => !seen.has(itemKey(c)) && Boolean(seen.add(itemKey(c))));
};

/** The scorer starts play on the match that is on the court. */
export function startMatch(state: FloorState, cmd: { matchId: string; courtId: string }): FloorResult {
  const match = state.matches[cmd.matchId];
  const court = state.courts[cmd.courtId];
  if (!match || !court || match.status !== 'on_court' || court.current !== match.id) return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId, courtId: cmd.courtId });
  return {
    ok: true,
    overridden: [],
    conditions: [
      { item: 'court', courtId: court.id, current: match.id },
      { item: 'match', matchId: match.id, status: 'on_court', courtId: court.id, personIds: match.personIds },
    ],
    state: { ...state, matches: { ...state.matches, [match.id]: { ...match, status: 'in_progress' } } },
  };
}

/** Finish a match: release its court and people, stamp their finish, and walk the on-deck match on. */
export function completeMatch(state: FloorState, cmd: { matchId: string; now: number }): FloorResult {
  const match = state.matches[cmd.matchId];
  // Played with no court (started where it stood, or its court was vacated): only its people are released.
  if (match && match.status === 'in_progress' && !match.courtId) return { ok: true, overridden: [], ...release(state, match, { status: 'done', finishedAt: cmd.now, promote: false }) };
  const court = match?.courtId ? state.courts[match.courtId] : undefined;
  if (!match || !court || (match.status !== 'on_court' && match.status !== 'in_progress') || court.current !== match.id) {
    return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId });
  }
  return { ok: true, overridden: [], ...release(state, match, { status: 'done', finishedAt: cmd.now, promote: true }) };
}

/** Back to ready (a correction resets a downstream match): frees its court field and people, stamps nothing. */
export function resetMatch(state: FloorState, cmd: { matchId: string }): FloorResult {
  const match = state.matches[cmd.matchId];
  if (!match || match.status === 'ready') return refuse('WRONG_STATE', { conflictingMatchId: cmd.matchId });
  if (match.status === 'done') return { ok: true, overridden: [], state: { ...state, matches: { ...state.matches, [match.id]: { ...match, status: 'ready' } } }, conditions: [{ item: 'match', matchId: match.id, status: 'done', personIds: match.personIds }] };
  return { ok: true, overridden: [], ...release(state, match, { status: 'ready', promote: false }) };
}

/**
 * Change a person's attendance at the desk. Leaving `present` while the person is called or on court is refused
 * ("undo the call first"); it never withdraws the call. Conditions: the attendance version read and, when leaving
 * present, that the person holds no claim.
 */
export function setAttendance(state: FloorState, cmd: { personId: string; disposition: AttendanceDisposition }): FloorResult {
  const claim = state.persons[cmd.personId]?.matchId;
  if (cmd.disposition !== 'present' && claim) return refuse('PERSON_ON_COURT', { personId: cmd.personId, conflictingMatchId: claim });
  const written = recordAttendance(state.attendance, cmd.personId, cmd.disposition);
  // Already so: nothing to write, but the answer rests on the version read (a ConditionCheck, so a stale read retries).
  // Leaving present (already so) still rests on the person holding no claim, the condition a fresh read would refuse on.
  if (!written.condition) {
    return {
      ok: true,
      overridden: [],
      state,
      conditions: [
        { item: 'attendance', personId: cmd.personId, version: state.attendance[cmd.personId]?.version ?? null },
        ...(cmd.disposition === 'present' ? [] : [{ item: 'person' as const, personId: cmd.personId, matchId: null }]),
      ],
    };
  }
  return {
    ok: true,
    overridden: [],
    state: { ...state, attendance: written.book },
    conditions: [
      { item: 'attendance', personId: cmd.personId, version: written.condition.version },
      ...(cmd.disposition === 'present' ? [] : [{ item: 'person' as const, personId: cmd.personId, matchId: null }]),
    ],
  };
}

/** The conditions that no longer hold on `state` (what DynamoDB would reject). */
export function failedConditions(state: FloorState, conditions: readonly FloorCondition[]): FloorCondition[] {
  return conditions.filter((c) => {
    switch (c.item) {
      case 'court': {
        const court = state.courts[c.courtId];
        return !court || (c.current !== undefined && (court.current ?? null) !== c.current) || (c.onDeck !== undefined && (court.onDeck ?? null) !== c.onDeck);
      }
      case 'match': {
        const match = state.matches[c.matchId];
        return (
          !match ||
          match.status !== c.status ||
          (c.courtId !== undefined && (match.courtId ?? null) !== c.courtId) ||
          (c.personIds !== undefined && [...match.personIds].sort().join() !== [...c.personIds].sort().join())
        );
      }
      case 'person': {
        const p = state.persons[c.personId] ?? {};
        return (p.matchId ?? null) !== c.matchId || (c.finishedBy !== undefined && p.lastFinishedAt !== undefined && p.lastFinishedAt > c.finishedBy);
      }
      case 'attendance':
        return (c.present === true && !isPresent(state.attendance[c.personId])) || (c.version !== undefined && (state.attendance[c.personId]?.version ?? null) !== c.version);
      case 'window':
        return (state.windowsVersion ?? 0) !== c.version;
    }
  });
}

/**
 * Courts, matches and claims agree: each court field names a match in that state on that court, each called or
 * playing match is named by its court, and each person is in at most one place, matching their claim.
 */
export function floorInvariantViolations(state: FloorState): string[] {
  const v: string[] = [];
  const want = new Map<string, string>();
  for (const court of Object.values(state.courts)) {
    for (const [field, statuses] of [['current', ['on_court', 'in_progress']], ['onDeck', ['called']]] as const) {
      const id = court[field];
      if (!id) continue;
      const m = state.matches[id];
      if (!m || !(statuses as readonly string[]).includes(m.status) || m.courtId !== court.id) v.push(`${court.id}.${field}=${id} but match is ${m?.status}@${m?.courtId}`);
    }
    if (court.current && court.current === court.onDeck) v.push(`${court.id} holds one match twice`);
  }
  for (const m of Object.values(state.matches)) {
    const court = m.courtId ? state.courts[m.courtId] : undefined;
    // A match in play may have no court (started where it stood, or its court vacated); with one, the court holds it.
    if ((m.status === 'on_court' || (m.status === 'in_progress' && m.courtId)) && court?.current !== m.id) v.push(`${m.id} ${m.status} but its court does not hold it`);
    if (m.status === 'called' && court?.onDeck !== m.id) v.push(`${m.id} called but its court is not calling it`);
    if ((m.status === 'ready' || m.status === 'done') && m.courtId) v.push(`${m.id} ${m.status} still has a court`);
    if (m.status === 'called' || m.status === 'on_court' || m.status === 'in_progress') {
      for (const p of m.personIds) {
        if (want.has(p)) v.push(`PERSON ${p} is in ${want.get(p)} and ${m.id}`);
        want.set(p, m.id);
      }
    }
  }
  for (const [personId, p] of Object.entries(state.persons)) {
    if ((p.matchId ?? undefined) !== want.get(personId)) v.push(`claim ${personId}: have ${p.matchId}, want ${want.get(personId)}`);
  }
  return v;
}

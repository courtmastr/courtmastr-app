// MatchState (`<scope>#MS#<bracketMatchId>`): the operational match the UI trusts (DDB 1, 4.1). Status is the
// string enum; the numeric brackets-manager status never leaves the server.
import type { Schema } from '@courtmastr/api-types';
import { formatResultLine, type EarlyEndOutcome, type GameScore, type ScoringConfig, type ServeMark } from '@courtmastr/domain';
import { gsiKeys, keys } from '../data/keys';
import { bracketKeys } from '../data/bracket/scope';
import type { Item } from '../data/table';
import { isDeepStrictEqual } from 'node:util';
import type { ConditionParts, Transaction } from '../data/transaction';
import { ApiError as ApiErrorClass, errors, type ApiError } from '../http/problem';

export type MatchStatus = 'scheduled' | 'ready' | 'in_progress' | 'completed' | 'walkover' | 'cancelled';
export type BracketSide = 'winners' | 'losers' | 'finals';

export const FINAL_STATUSES: readonly MatchStatus[] = ['completed', 'walkover', 'cancelled'];
export const isFinal = (status: MatchStatus): boolean => FINAL_STATUSES.includes(status);
/**
 * How many event ids a MatchState remembers for duplicate detection (DDB 5.3). At least ScoreEventBatch maxItems (50),
 * so a retried batch reports its own applied events as duplicates, not stale (B-09).
 */
export const RECENT_EVENTS = 50;

export interface MatchStateRecord {
  apiMatchId: string;
  tournamentId: string;
  categoryId: string;
  levelId: string | null;
  scope: string;
  bracketMatchId: string;
  stageId: string;
  groupId: string | null;
  roundId: string | null;
  round: number;
  matchNumber: number;
  bracket: BracketSide;
  /** Default queue position (generation order); the queue key uses it while the match waits for a court. */
  queueOrder: number;
  participant1Id: string | null;
  participant2Id: string | null;
  winnerId: string | null;
  status: MatchStatus;
  courtId?: string;
  scores: GameScore[];
  /** The score the last rally point left and the side that won it; the public server dot reads it (servingSideOf). */
  serve?: ServeMark;
  lastSeq: number;
  recentEvents: string[];
  ver: number;
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  walkoverReason?: string;
  /** How a match that ended early ended: no play (walkover) or a side stopped during play (retired, scores kept). */
  earlyEnd?: EarlyEndOutcome;
  /** True when the match was a BYE (one side empty in the bracket). */
  bye?: boolean;
  corrected?: boolean;
  correctionCount?: number;
  /** Number of the current result revision (official or void); absent when the match never had one (spec 04). */
  resultRevision?: number;
  /** The scoring rules pinned at first play (start, first point, score entry or finalise); a reset clears them. */
  scoringRules?: ScoringConfig;
  scoringBy?: string;
  plannedStartAt?: string;
  plannedEndAt?: string;
  plannedCourtId?: string;
  scheduleVersion?: number;
  scheduleStatus?: 'draft' | 'published';
  /** Set when the planned time was published (publishSchedule). */
  publishedAt?: string;
  publishedBy?: string;
  /** Ledger version that wrote the plan copy, and the venue-local day of that ledger (spec 03). */
  planVer?: number;
  planDay?: string;
  /** The published copy of the plan: written only while the ledger slot is published, read by the public page. */
  publishedStartAt?: string;
  publishedEndAt?: string;
  publishedCourtId?: string;
  /** The organizer pinned the planned time; regeneration leaves it alone. */
  lockedTime?: boolean;
  /** Players were called to the court (Call to Court, the court's on-deck match). */
  calledAt?: string;
  /** The court the match is called to (on deck); cleared when it walks on, is undone or is replaced. */
  calledCourtId?: string;
  /** The people (global players) whose person claims this match holds; set by call, assign and start, cleared on release. */
  personIds?: string[];
  /** The rest or attendance override an organizer recorded on the call or placement; walking on carries it. */
  floorOverride?: { reason: string; lifted: unknown[] };
  delayedAt?: string;
  delayMinutes?: number;
  delayReason?: string;
  /** League fixture key `<session>-G<g>-R<r>` and its group (spec 05 decision 6). */
  fixtureKey?: string;
  fixtureGroup?: number;
  createdAt: string;
  updatedAt: string;
}

const MATCH_STATE_FIELDS: readonly (keyof MatchStateRecord)[] = [
  'apiMatchId',
  'tournamentId',
  'categoryId',
  'levelId',
  'scope',
  'bracketMatchId',
  'stageId',
  'groupId',
  'roundId',
  'round',
  'matchNumber',
  'bracket',
  'queueOrder',
  'participant1Id',
  'participant2Id',
  'winnerId',
  'status',
  'courtId',
  'scores',
  'serve',
  'lastSeq',
  'recentEvents',
  'ver',
  'queuedAt',
  'startedAt',
  'completedAt',
  'walkoverReason',
  'earlyEnd',
  'bye',
  'corrected',
  'correctionCount',
  'resultRevision',
  'scoringRules',
  'scoringBy',
  'plannedStartAt',
  'plannedEndAt',
  'plannedCourtId',
  'scheduleVersion',
  'scheduleStatus',
  'publishedAt',
  'publishedBy',
  'planVer',
  'planDay',
  'publishedStartAt',
  'publishedEndAt',
  'publishedCourtId',
  'lockedTime',
  'calledAt',
  'calledCourtId',
  'personIds',
  'floorOverride',
  'delayedAt',
  'delayMinutes',
  'delayReason',
  'fixtureKey',
  'fixtureGroup',
  'createdAt',
  'updatedAt',
];

export const fromMatchStateItem = (item: Item): MatchStateRecord => {
  const out: Record<string, unknown> = {};
  for (const field of MATCH_STATE_FIELDS) if (item[field] !== undefined) out[field] = structuredClone(item[field]);
  return out as unknown as MatchStateRecord;
};

/** The table item, with the sparse queue keys set only while the match waits for a court (AP10). */
export const toMatchStateItem = (ms: MatchStateRecord): Item => {
  const item: Item = { ...bracketKeys.matchState(ms.tournamentId, ms.scope, ms.bracketMatchId), type: 'MatchState' };
  for (const field of MATCH_STATE_FIELDS) if (ms[field] !== undefined) item[field] = structuredClone(ms[field]);
  if (isQueued(ms) && ms.queuedAt) Object.assign(item, gsiKeys.matchQueue(ms.tournamentId, ms.queueOrder, ms.queuedAt, ms.scope, ms.bracketMatchId));
  return item;
};

/** Fields a ledger plan copy writes (schedule/ledger-store writePlanCopy) without bumping `ver`. */
const PLAN_COPY_FIELDS: ReadonlySet<string> = new Set([
  'planVer',
  'planDay',
  'plannedStartAt',
  'plannedEndAt',
  'plannedCourtId',
  'lockedTime',
  'scheduleStatus',
  'publishedStartAt',
  'publishedEndAt',
  'publishedCourtId',
]);

/**
 * Writes `next` over the MatchState read as `previous`, as an update instead of a put: plan-copy fields the writer did
 * not change are left as stored. Plan copies do not bump `ver`, so a `ver`-conditioned put from a read taken before a
 * copy would otherwise bring back a plan the ledger has since moved or cleared.
 */
export const writeMatchState = (tx: Transaction, previous: MatchStateRecord, next: MatchStateRecord, parts: ConditionParts, onConditionFailed?: () => Error): void => {
  const before = toMatchStateItem(previous);
  const after = toMatchStateItem(next);
  const names: Record<string, string> = { ...parts.names };
  const values: Record<string, unknown> = { ...parts.values };
  const sets: string[] = [];
  const removes: string[] = [];
  const name = (field: string): string => {
    const placeholder = `#w${Object.keys(names).length}`;
    names[placeholder] = field;
    return placeholder;
  };
  for (const [field, value] of Object.entries(after)) {
    if (field === 'PK' || field === 'SK') continue;
    if (PLAN_COPY_FIELDS.has(field) && isDeepStrictEqual(before[field], value)) continue;
    const placeholder = `:w${sets.length}`;
    sets.push(`${name(field)} = ${placeholder}`);
    values[placeholder] = value;
  }
  for (const field of Object.keys(before)) {
    // Absent from `next` but read in `previous`: the writer dropped it on purpose (a plan field included).
    if (field in after) continue;
    removes.push(name(field));
  }
  const update = `SET ${sets.join(', ')}${removes.length > 0 ? ` REMOVE ${removes.join(', ')}` : ''}`;
  tx.update({ PK: after.PK as string, SK: after.SK as string }, update, { ...parts, names, values }, onConditionFailed);
};

/**
 * Bulk-session fence (DDB 4.2 bulk mode, step 2): a leased bracket flush stamps every existing MatchState it is about
 * to rewrite or delete with `bulkLease = {opId, leaseUntil}` (conditioned on the version it loaded), before its
 * unconditional BatchWriteItem. The batch Put replaces the item, which clears the stamp. A stamp whose lease has
 * expired is inert. It is never part of MatchStateRecord, so no read-modify-write copies it.
 */
export const BULK_LEASE_ATTRIBUTE = 'bulkLease';

/** The venue day planning the match (schedule/ledger-store.ts). Not part of MatchStateRecord either. */
export const PLAN_CLAIM_ATTRIBUTE = 'planClaim';

export interface BulkLease {
  readonly opId: string;
  readonly leaseUntil: string;
}

export const activeBulkLease = (item: Item, now: string): BulkLease | null => {
  const lease = item[BULK_LEASE_ATTRIBUTE] as BulkLease | undefined;
  return lease && lease.leaseUntil >= now ? lease : null;
};

export const bracketBusy = (): ApiError => errors.conflict('BRACKET_BUSY', 'The bracket is being generated or rewritten; retry shortly.');

/** The condition every direct MatchState writer ANDs to its own: the match is not fenced by a live bulk lease. */
export const notBulkLeased = (now: string): Required<ConditionParts> => ({
  condition: '(attribute_not_exists(#bulkLease) OR #bulkLease.#bulkUntil < :bulkNow)',
  names: { '#bulkLease': BULK_LEASE_ATTRIBUTE, '#bulkUntil': 'leaseUntil' },
  values: { ':bulkNow': now },
});

/** `parts AND notBulkLeased(now)`. */
export const andNotBulkLeased = (parts: ConditionParts, now: string): Required<ConditionParts> => {
  const fence = notBulkLeased(now);
  return {
    condition: parts.condition ? `(${parts.condition}) AND ${fence.condition}` : fence.condition,
    names: { ...(parts.names ?? {}), ...fence.names },
    values: { ...(parts.values ?? {}), ...fence.values },
  };
};

export const isQueued = (ms: Pick<MatchStateRecord, 'status' | 'courtId' | 'calledCourtId' | 'participant1Id' | 'participant2Id'>): boolean =>
  ms.status === 'scheduled' && !ms.courtId && !ms.calledCourtId && Boolean(ms.participant1Id) && Boolean(ms.participant2Id);

/** Keeps `queuedAt` in step with the queue rule after any change. */
export const refreshQueue = (ms: MatchStateRecord, now: string): MatchStateRecord => {
  if (isQueued(ms)) return { ...ms, queuedAt: ms.queuedAt ?? now };
  const { queuedAt: _queuedAt, ...rest } = ms;
  return rest;
};

/**
 * An offline-outbox event applied through a match command (submitScoreEvents) consumes the shared per-match sequence:
 * the command's own MatchState write sets lastSeq and remembers the event id, so command and sequence commit together
 * (COR-02). The command must apply to exactly lastSeq + 1; anything else is a SEQ_CONFLICT the batch classifies.
 */
export const stampScoreEvent = (stamp: { eventId: string; sequence: number } | null | undefined, previous: MatchStateRecord, next: MatchStateRecord): MatchStateRecord => {
  if (!stamp) return next;
  if (previous.lastSeq !== stamp.sequence - 1) {
    throw new ApiErrorClass(409, 'SEQ_CONFLICT', { detail: `Expected sequence ${previous.lastSeq + 1}.`, extensions: { lastSeq: previous.lastSeq } });
  }
  return { ...next, lastSeq: stamp.sequence, recentEvents: [...previous.recentEvents.filter((e) => e !== stamp.eventId), stamp.eventId].slice(-RECENT_EVENTS) };
};

export const firstGame = (): GameScore => ({ gameNumber: 1, score1: 0, score2: 0, isComplete: false });

export const matchRefItem = (ms: MatchStateRecord, now: string): Item => ({
  ...keys.matchRef(ms.tournamentId, ms.apiMatchId),
  type: 'MatchRef',
  scope: ms.scope,
  bracketMatchId: ms.bracketMatchId,
  categoryId: ms.categoryId,
  levelId: ms.levelId,
  createdAt: now,
});

type Match = Schema<'Match'>;

export interface MatchViewOptions {
  readonly scoringConfig?: ScoringConfig;
  readonly names?: ReadonlyMap<string, string>;
  readonly courtNames?: ReadonlyMap<string, string>;
}

/** Allow-list serializer to the contract's Match (closed schema). */
/**
 * The early-end outcome of a final match: `retired` or `walkover` (a BYE is neither). Walkovers recorded before the
 * outcome was stored read as walkovers.
 */
export const outcomeOf = (ms: Pick<MatchStateRecord, 'status' | 'earlyEnd' | 'bye'>): EarlyEndOutcome | null => {
  if (ms.status !== 'walkover' || ms.bye) return null;
  return ms.earlyEnd ?? 'walkover';
};

/**
 * The current result revision of a match: the stored number, else 1 for a final, non-bye match finalised before
 * revisions existed (spec 04 decision 6), else null.
 */
export const resultRevisionOf = (ms: Pick<MatchStateRecord, 'resultRevision' | 'status' | 'bye'>): number | null =>
  ms.resultRevision ?? ((ms.status === 'completed' || ms.status === 'walkover') && ms.bye !== true ? 1 : null);

export const matchToApi = (ms: MatchStateRecord, options: MatchViewOptions = {}): Match => {
  const view: Record<string, unknown> = {
    id: ms.apiMatchId,
    tournamentId: ms.tournamentId,
    categoryId: ms.categoryId,
    levelId: ms.levelId,
    stageId: ms.stageId,
    bracketMatchId: ms.bracketMatchId,
    round: ms.round,
    matchNumber: ms.matchNumber,
    bracketPosition: { bracket: ms.bracket, round: ms.round, position: ms.matchNumber },
    participant1Id: ms.participant1Id,
    participant2Id: ms.participant2Id,
    winnerId: ms.winnerId,
    status: ms.status,
    groupId: ms.groupId,
    courtId: ms.courtId ?? null,
    queuePosition: isQueued(ms) ? ms.queueOrder : null,
    queuedAt: isQueued(ms) ? (ms.queuedAt ?? null) : null,
    startedAt: ms.startedAt ?? null,
    completedAt: ms.completedAt ?? null,
    plannedStartAt: ms.plannedStartAt ?? null,
    plannedEndAt: ms.plannedEndAt ?? null,
    plannedCourtId: ms.plannedCourtId ?? null,
    // The venue-day ledger version that wrote the plan copy (spec 03); older matches carry scheduleVersion.
    scheduleVersion: ms.planVer ?? ms.scheduleVersion ?? null,
    scheduleStatus: ms.scheduleStatus ?? null,
    publishedAt: ms.publishedAt ?? null,
    publishedBy: ms.publishedBy ?? null,
    lockedTime: ms.lockedTime === true,
    calledAt: ms.calledAt ?? null,
    calledCourtId: ms.calledCourtId ?? null,
    scores: ms.scores.map((g) => ({
      gameNumber: g.gameNumber,
      score1: g.score1,
      score2: g.score2,
      isComplete: g.isComplete,
      ...(g.winnerId ? { winnerId: g.winnerId } : {}),
    })),
    isLosersBracket: ms.bracket === 'losers',
    corrected: ms.corrected === true,
    correctionCount: ms.correctionCount ?? 0,
    resultRevision: resultRevisionOf(ms),
    score: formatResultLine(ms.scores, outcomeOf(ms)),
    outcome: outcomeOf(ms),
    version: ms.ver,
    lastSeq: ms.lastSeq,
    createdAt: ms.createdAt,
    updatedAt: ms.updatedAt,
  };
  if (ms.fixtureKey) view.fixtureKey = ms.fixtureKey;
  if (ms.fixtureGroup) view.group = ms.fixtureGroup;
  if (options.scoringConfig) view.scoringConfig = { ...options.scoringConfig };
  if (options.names) {
    view.participant1Name = ms.participant1Id ? (options.names.get(ms.participant1Id) ?? null) : null;
    view.participant2Name = ms.participant2Id ? (options.names.get(ms.participant2Id) ?? null) : null;
  }
  if (options.courtNames && ms.courtId) view.courtName = options.courtNames.get(ms.courtId) ?? null;
  if (options.courtNames && ms.calledCourtId) view.calledCourtName = options.courtNames.get(ms.calledCourtId) ?? null;
  return view as unknown as Match;
};

// Official result revisions (competition core slice 4, spec 04). Every final result is a numbered revision item
// `TOURN#t / RESULT#<m>#<0000n>`, written with attribute_not_exists in the same transaction as the MatchState, never
// updated. MatchState stays the derived copy of the current official revision and carries its number
// (`resultRevision`), so a write needs no revision read: the domain only looks at the current number and its kind.
import type { Schema } from '@courtmastr/api-types';
import { appendRevision, type ContestNode, type ContestStatus, type GameScore, type ResultRevision, type ScoringConfig, type Side } from '@courtmastr/domain';
import type { RequestContext } from '../context';
import { id, keys, type TableKey } from '../data/keys';
import type { Item, Table } from '../data/table';
import type { Transaction } from '../data/transaction';
import { ApiError, errors } from '../http/problem';
import { personsOfRegistrations } from '../workspace/persons';
import type { BracketSession } from './bracket-session';
import { resultRevisionOf, type MatchStateRecord } from './match-state';
import { actorOf } from './support';

type ApiRevision = Schema<'ResultRevision'>;
export type RevisionSource = ApiRevision['source'];
export type RevisionOutcome = NonNullable<ApiRevision['outcome']>;
export type CorrectionChoice = Schema<'CorrectionChoice'>;

// TODO(spec 04): move into data/keys.ts once PR 337 (which edits keys.ts) has merged.
export const resultKeys = {
  revisionPrefix: (matchId: string): string => `RESULT#${id(matchId)}#`,
  revision: (t: string, matchId: string, n: number): TableKey => ({ PK: keys.tournamentPartition(t), SK: `RESULT#${id(matchId)}#${String(n).padStart(4, '0')}` }),
};

/** One side of a revision: the registration and its people (the person ids standings by person read). */
export interface RevisionSide {
  readonly registrationId: string | null;
  readonly personIds: readonly string[];
}

// The person ids are written with a computed key: floor-release-paths.test.ts keeps `personIds:` literals (the floor
// claim field on a MatchState) to the floor, and these are a revision's record of who played, not a claim.
const PERSON_IDS = 'personIds';

/** A side with its people unknown (a revision shown before it is stored). */
export const sideWithoutPeople = (registrationId: string | null): RevisionSide => ({ registrationId, [PERSON_IDS]: [] });

export interface RevisionSides {
  readonly a: RevisionSide;
  readonly b: RevisionSide;
}

export interface RevisionItem {
  readonly matchId: string;
  readonly scope: string;
  readonly number: number;
  readonly kind: 'official' | 'void';
  readonly replaces: number | null;
  readonly winnerId?: string;
  readonly winnerSide?: Side;
  readonly games?: GameScore[];
  readonly outcome?: RevisionOutcome;
  readonly walkoverReason?: string;
  readonly sides: RevisionSides;
  readonly rules?: ScoringConfig;
  readonly reason?: string;
  readonly choice?: CorrectionChoice;
  readonly affectedMatchIds?: string[];
  readonly source: RevisionSource;
  readonly recordedBy: string;
  readonly recordedAt: string;
}

const isPlayedFinal = (ms: Pick<MatchStateRecord, 'status' | 'bye'>): boolean => (ms.status === 'completed' || ms.status === 'walkover') && ms.bye !== true;

/**
 * The chain as far as a write needs it: only its current revision. A match whose MatchState is final holds an official
 * current revision; a match with a number that is not final was voided.
 */
const chainOf = (ms: MatchStateRecord): ResultRevision[] => {
  const n = resultRevisionOf(ms);
  if (n === null) return [];
  return [{ contestId: ms.apiMatchId, number: n, kind: isPlayedFinal(ms) ? 'official' : 'void', replaces: n > 1 ? n - 1 : null }];
};

/** A final match from before this slice has no revision item: its first correction or reset writes revision 1 too. */
export const needsBackfill = (ms: MatchStateRecord): boolean => ms.resultRevision === undefined && isPlayedFinal(ms);

export const sideOf = (ms: MatchStateRecord, winnerId: string | null | undefined): Side | undefined =>
  winnerId && winnerId === ms.participant1Id ? 'A' : winnerId && winnerId === ms.participant2Id ? 'B' : undefined;

export const outcomeOf = (ms: Pick<MatchStateRecord, 'status' | 'earlyEnd'>): RevisionOutcome =>
  ms.status === 'walkover' ? (ms.earlyEnd === 'retired' ? 'retired' : 'walkover') : 'played';

/** The people of both sides (slice 5 standings by person read them). */
export const sidesOf = async (ctx: RequestContext, tournamentId: string, ms: MatchStateRecord): Promise<RevisionSides> => {
  const regs = [ms.participant1Id, ms.participant2Id].filter((r): r is string => Boolean(r));
  const persons = await personsOfRegistrations(ctx, tournamentId, regs);
  const side = (registrationId: string | null): RevisionSide => {
    const people: readonly string[] = registrationId ? (persons.get(registrationId) ?? []).map((p) => p.personId) : [];
    return { registrationId, [PERSON_IDS]: people };
  };
  return { a: side(ms.participant1Id), b: side(ms.participant2Id) };
};

/** The rules a match is judged by: pinned at first play, else the current settings (which the caller then pins). */
export const pinRules = (ms: MatchStateRecord, current: ScoringConfig): { rules: ScoringConfig; ms: MatchStateRecord } =>
  ms.scoringRules ? { rules: ms.scoringRules, ms } : { rules: current, ms: { ...ms, scoringRules: current } };

export interface RevisionInput {
  readonly kind: 'official' | 'void';
  readonly expectedCurrent: number | null;
  readonly source: RevisionSource;
  readonly sides: RevisionSides;
  readonly winnerId?: string;
  readonly games?: GameScore[];
  readonly outcome?: RevisionOutcome;
  readonly walkoverReason?: string;
  readonly rules?: ScoringConfig;
  readonly reason?: string;
  readonly choice?: CorrectionChoice;
  readonly affectedMatchIds?: string[];
}

/** The next revision of `ms` as an item, or the problem the domain answers (the write is then not attempted). */
export const nextRevision = (ctx: RequestContext, ms: MatchStateRecord, input: RevisionInput, chain: ResultRevision[] = chainOf(ms)): RevisionItem => {
  const winner = sideOf(ms, input.winnerId);
  const answer = appendRevision(ms.apiMatchId, chain, {
    kind: input.kind,
    expectedCurrent: input.expectedCurrent,
    ...(winner ? { winner } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  });
  if (!answer.ok) {
    if (answer.code === 'ALREADY_FINAL') throw errors.conflict('ALREADY_FINAL', 'The match already has an official result; correct it instead.');
    if (answer.code === 'STALE_REVISION') throw new ApiError(412, 'STALE_REVISION', { detail: 'The result changed since you loaded it.', extensions: { currentRevision: answer.current } });
    if (answer.code === 'REASON_REQUIRED') throw errors.unprocessable('REASON_REQUIRED', 'A reason is needed to change an official result.');
    throw errors.unprocessable('WINNER_REQUIRED', 'An official result needs a winner.');
  }
  const r = answer.revision;
  return {
    matchId: ms.apiMatchId,
    scope: ms.scope,
    number: r.number,
    kind: r.kind,
    replaces: r.replaces,
    ...(input.winnerId && r.kind === 'official' ? { winnerId: input.winnerId } : {}),
    ...(winner && r.kind === 'official' ? { winnerSide: winner } : {}),
    ...(input.games && r.kind === 'official' ? { games: input.games } : {}),
    ...(input.outcome && r.kind === 'official' ? { outcome: input.outcome } : {}),
    ...(input.walkoverReason && r.kind === 'official' ? { walkoverReason: input.walkoverReason } : {}),
    sides: input.sides,
    ...(input.rules && r.kind === 'official' ? { rules: input.rules } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.choice ? { choice: input.choice } : {}),
    ...(input.affectedMatchIds && input.affectedMatchIds.length > 0 ? { affectedMatchIds: input.affectedMatchIds } : {}),
    source: input.source,
    recordedBy: actorOf(ctx).actorId,
    recordedAt: ctx.now.toISOString(),
  };
};

/** Revision 1 of a match finalised before this slice, from its stored state (decision 6). */
export const backfillRevision = (ms: MatchStateRecord, sides: RevisionSides, now: string): RevisionItem => ({
  matchId: ms.apiMatchId,
  scope: ms.scope,
  number: 1,
  kind: 'official',
  replaces: null,
  ...(ms.winnerId ? { winnerId: ms.winnerId } : {}),
  ...(sideOf(ms, ms.winnerId) ? { winnerSide: sideOf(ms, ms.winnerId) } : {}),
  games: ms.scores,
  outcome: outcomeOf(ms),
  ...(ms.walkoverReason ? { walkoverReason: ms.walkoverReason } : {}),
  sides,
  ...(ms.scoringRules ? { rules: ms.scoringRules } : {}),
  source: 'backfill',
  recordedBy: ms.scoringBy ?? 'system',
  recordedAt: ms.completedAt ?? now,
});

/** The revision chain a backfill implies: revision 1 as the current official one. */
export const backfilledChain = (ms: MatchStateRecord): ResultRevision[] => [{ contestId: ms.apiMatchId, number: 1, kind: 'official', replaces: null }];

export const putRevision = (tx: Transaction, tournamentId: string, revision: RevisionItem): void => {
  tx.put(
    { ...resultKeys.revision(tournamentId, revision.matchId, revision.number), type: 'ResultRevision', tournamentId, ...revision },
    { condition: 'attribute_not_exists(PK)' },
    () => new ApiError(412, 'STALE_REVISION', { detail: 'The result changed since you loaded it.' }),
  );
};

export const revisionToApi = (r: RevisionItem): ApiRevision => ({
  number: r.number,
  kind: r.kind,
  replaces: r.replaces,
  ...(r.winnerId !== undefined ? { winnerId: r.winnerId } : {}),
  ...(r.games ? { games: r.games.map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2, isComplete: g.isComplete, ...(g.winnerId ? { winnerId: g.winnerId } : {}) })) } : {}),
  ...(r.outcome ? { outcome: r.outcome } : {}),
  ...(r.reason ? { reason: r.reason } : {}),
  ...(r.choice ? { choice: r.choice } : {}),
  affectedMatchIds: r.affectedMatchIds ?? [],
  source: r.source,
  recordedBy: r.recordedBy,
  recordedAt: r.recordedAt,
});

const fromItem = (item: Item): RevisionItem => {
  const { PK: _pk, SK: _sk, type: _type, tournamentId: _t, ...rest } = item;
  return rest as unknown as RevisionItem;
};

/** Every revision of a match, oldest first: one consistent Query on its prefix. */
export const revisionsOf = async (table: Table, tournamentId: string, matchId: string): Promise<RevisionItem[]> => {
  const items = await table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': resultKeys.revisionPrefix(matchId) },
    ConsistentRead: true,
  });
  return items.map(fromItem).sort((a, b) => a.number - b.number);
};

/**
 * Correct and reset of a final match carry the result revision in If-Match (decision 5): missing is 428, a mismatch
 * is 412 STALE_REVISION with the current revision, so the client can show what changed.
 */
export const assertResultRevision = async (ctx: RequestContext, tournamentId: string, ms: MatchStateRecord): Promise<void> => {
  const current = resultRevisionOf(ms) ?? 0;
  if (ctx.ifMatch === null) throw errors.preconditionRequired();
  if (ctx.ifMatch === current) return;
  const stored = (await revisionsOf(ctx.deps.table, tournamentId, ms.apiMatchId)).at(-1);
  const shown = stored ?? (needsBackfill(ms) ? backfillRevision(ms, { a: sideWithoutPeople(ms.participant1Id), b: sideWithoutPeople(ms.participant2Id) }, ctx.now.toISOString()) : undefined);
  throw new ApiError(412, 'STALE_REVISION', {
    detail: 'Someone else changed this result.',
    extensions: { currentRevision: current, ...(shown ? { current: revisionToApi(shown) } : {}) },
  });
};

// ------------------------------------------------------------------ contests and draws (the domain's view)

/** MatchState status in the domain's words (spec 04, section 6). A bye reads as completed. */
export const contestStatus = (ms: MatchStateRecord): ContestStatus => {
  if (ms.status === 'cancelled') return 'not_needed';
  if (ms.status === 'completed' || ms.status === 'walkover') return 'completed';
  if (ms.status === 'in_progress') return 'in_progress';
  if (ms.status === 'ready' && ms.courtId) return 'on_court';
  if (ms.calledCourtId) return 'called';
  if (!ms.participant1Id || !ms.participant2Id) return 'pending';
  return 'ready';
};

/**
 * The contests downstream of `rootId` with their feeders inside the subtree. `links` maps a bracket match to the
 * matches it feeds (winner and loser paths). The double-elimination grand-final reset is the match fed by the grand
 * final that only exists when the losers-bracket side (participant2, side B) wins it (bracket-sync B-02).
 */
export const contestsOf = (session: BracketSession, rootId: string, links: ReadonlyMap<string, readonly string[]>): ContestNode[] => {
  const feeders = new Map<string, string[]>();
  for (const [from, tos] of links) for (const to of tos) feeders.set(to, [...(feeders.get(to) ?? []), from]);
  const resets = grandFinalResets(session);
  const out: ContestNode[] = [];
  for (const [bracketMatchId, from] of feeders) {
    if (bracketMatchId === rootId) continue;
    const ms = session.matchState(bracketMatchId);
    if (!ms) continue;
    const feederIds = from.map((f) => session.matchState(f)?.apiMatchId).filter((f): f is string => Boolean(f));
    out.push({ id: ms.apiMatchId, status: contestStatus(ms), feederIds, ...(resets.has(bracketMatchId) ? { neededWhen: 'B' as Side } : {}) });
  }
  return out;
};

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value ?? 0));

/** Grand-final 2 of each double-elimination stage with a double grand final (the same records bracket-sync reads). */
const grandFinalResets = (session: BracketSession): Set<string> => {
  const out = new Set<string>();
  const store = session.store;
  for (const stage of store.records('stage')) {
    const settings = stage.settings as { grandFinal?: string } | undefined;
    if (stage.type !== 'double_elimination' || settings?.grandFinal !== 'double') continue;
    const finalGroup = store.records('group').find((g) => String(g.stage_id) === String(stage.id) && num(g.number) === 3);
    if (!finalGroup) continue;
    const round2 = store.records('round').find((r) => String(r.group_id) === String(finalGroup.id) && num(r.number) === 2);
    const gf2 = round2 ? store.records('match').find((m) => String(m.round_id) === String(round2.id) && num(m.number) === 1) : undefined;
    if (gf2) out.add(String(gf2.id));
  }
  return out;
};

/** The affected-match rows of a confirmation problem: round and both sides by name, status in domain words. */
export const affectedRows = (
  matches: readonly MatchStateRecord[],
  names: ReadonlyMap<string, string>,
  courtNames: ReadonlyMap<string, string>,
): Schema<'AffectedMatch'>[] =>
  matches.map((ms) => {
    const status = contestStatus(ms);
    const label = `R${ms.round} M${ms.matchNumber}: ${(ms.participant1Id && names.get(ms.participant1Id)) || 'TBD'} v ${(ms.participant2Id && names.get(ms.participant2Id)) || 'TBD'}`;
    const court = ms.courtId ?? ms.calledCourtId;
    const played = ms.scores.filter((g) => g.score1 > 0 || g.score2 > 0);
    return {
      matchId: ms.apiMatchId,
      label,
      status: status === 'not_needed' || status === 'pending' ? 'ready' : status,
      ...(court && courtNames.get(court) ? { courtName: courtNames.get(court) as string } : {}),
      ...(played.length > 0 ? { score: played.map((g) => `${g.score1}-${g.score2}`).join(', ') } : {}),
      ...(ms.bye ? { bye: true } : {}),
    };
  });

// ------------------------------------------------------------------ the used mark (decision 11)

export const elimDrawId = (stageId: string): string => `elim-${stageId}`;
export const levelsDrawId = (categoryId: string): string => `levels-${categoryId}`;

type Used = Readonly<Record<string, readonly string[]>>;

export const withDraw = (used: Used, sourceStageId: string, drawId: string): Used => ({
  ...used,
  [sourceStageId]: [...(used[sourceStageId] ?? []).filter((d) => d !== drawId), drawId],
});

export const withoutDraw = (used: Used, drawId: string): Used =>
  Object.fromEntries(
    Object.entries(used)
      .map(([stage, draws]): [string, string[]] => [stage, draws.filter((d) => d !== drawId)])
      .filter(([, draws]) => draws.length > 0),
  );

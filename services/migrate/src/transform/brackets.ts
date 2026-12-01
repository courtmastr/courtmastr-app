// Bracket roots -> the TOURN#t#BRKT partition (DDB 4.1, 10.1):
//   {B}/stage|group|round|match|match_game|participant/{id} -> BracketRecord items of scope S#<c|_>#<l|_>
//   one BracketScope header per scope (state ready, nextId per table above every migrated id)
//   one MatchState + immutable MatchRef per bracket match, with the deterministic apiMatchId (ids.migratedMatchId)
//   {B}/match_scores/{m}/corrections/{id} -> Correction items
// The legacy tournament-root match_scores written by generateSchedule are merged into the category scope when a
// category bracket match with the same id and categoryId exists (O14); otherwise they are archived and flagged (Q6).
// The participant of a bracket slot is `participant.name`, the registration id (AGENTS.md section 6).
import {
  BRACKET_TABLES,
  bracketKeys,
  bracketSideFor,
  canonicalRecord,
  isQueued,
  keys,
  matchRefItem,
  migratedMatchId,
  orderMatchRecords,
  persistedRecord,
  backfillRevision,
  needsBackfill,
  toMatchStateItem,
  type BracketRecord,
  type BracketTable,
  type Item,
  type MatchStateRecord,
  type MatchStatus,
} from '@courtmastr/services-api';
import type { ScoringConfig } from '@courtmastr/domain';
import type { SourceData, SourceDoc } from '../snapshot';
import { createdAtOf, dataOf, defined, isValidId, iso, num, plain, record, shownId, str, type TransformState } from './common';
import type { BracketSource, TournamentSource } from './source-index';

const MATCH_STATUSES = new Set<MatchStatus>(['scheduled', 'ready', 'in_progress', 'completed', 'walkover', 'cancelled']);
const FINAL = new Set<MatchStatus>(['completed', 'walkover', 'cancelled']);
const LEGACY_SCOPE = 'S#_#_';

export interface LegacyRootReport {
  merged: { tournamentId: string; matchId: string; categoryId: string; filledFields: string[]; conflictingFields: string[] }[];
  archived: { tournamentId: string; matchId: string; reason: string }[];
  rootBrackets: { tournamentId: string; records: number }[];
}

export const legacyRootReport = (state: TransformState): LegacyRootReport =>
  state.section<LegacyRootReport>('legacyRoots', () => ({ merged: [], archived: [], rootBrackets: [] }));

/** What the rest of the tournament transform needs from the brackets: MatchStates by scope, for courts. */
export interface BracketOutput {
  readonly matchStates: MatchStateRecord[];
}

const scopeTokenOf = (b: Pick<BracketSource, 'categoryId' | 'levelId'>): string => `S#${b.categoryId ?? '_'}#${b.levelId ?? '_'}`;

const recordOf = (doc: SourceDoc): BracketRecord => {
  const data = dataOf(doc);
  const id = data.id ?? doc.path.slice(doc.path.lastIndexOf('/') + 1);
  return canonicalRecord({ ...(plain(data) as Record<string, unknown>), id });
};

interface Opponent {
  id?: number | string | null;
  result?: string;
}

const opponent = (m: BracketRecord, side: 'opponent1' | 'opponent2'): Opponent | null => {
  const v = m[side];
  return v && typeof v === 'object' ? (v as Opponent) : null;
};

const gameScores = (value: unknown): MatchStateRecord['scores'] | undefined => {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((g, i) => {
      const r = record(g) ?? {};
      return defined({
        gameNumber: num(r.gameNumber) ?? i + 1,
        score1: num(r.score1) ?? 0,
        score2: num(r.score2) ?? 0,
        isComplete: r.isComplete === true,
        winnerId: str(r.winnerId),
      });
    })
    .sort((a, b) => a.gameNumber - b.gameNumber);
};

/** Fields of a legacy root match_scores doc that may fill gaps in the category doc (schedule data, generateSchedule). */
const MERGEABLE = ['courtId', 'scheduledTime', 'plannedStartAt', 'plannedEndAt', 'plannedCourtId', 'scheduleVersion', 'scheduleStatus', 'publishedAt', 'publishedBy', 'queuePosition', 'queuedAt', 'status', 'scores', 'winnerId', 'startedAt', 'completedAt'];

/** The result of a match: one unit. Filling a winner or scores into a category doc with its own status would mix two states. */
const RESULT_FIELDS = new Set(['status', 'winnerId', 'scores', 'startedAt', 'completedAt']);

/** Category doc wins; the legacy doc fills only fields the category doc lacks. Differences are reported, not hidden. */
export const mergeLegacyMatchScore = (category: SourceData | null, legacy: SourceData): { data: SourceData; filled: string[]; conflicts: string[] } => {
  const data: SourceData = { ...(category ?? {}) };
  const filled: string[] = [];
  const conflicts: string[] = [];
  const isSet = (v: unknown): boolean => v !== undefined && v !== null;
  // The legacy result fields fill in only when the category doc has no result of its own.
  const categoryHasResult = [...RESULT_FIELDS].some((f) => isSet(data[f]));
  for (const field of MERGEABLE) {
    if (legacy[field] === undefined || legacy[field] === null) continue;
    if (categoryHasResult && RESULT_FIELDS.has(field)) {
      if (JSON.stringify(data[field] ?? null) !== JSON.stringify(legacy[field])) conflicts.push(field);
      continue;
    }
    if (data[field] === undefined || data[field] === null) {
      data[field] = legacy[field];
      filled.push(field);
    } else if (JSON.stringify(data[field]) !== JSON.stringify(legacy[field])) conflicts.push(field);
  }
  return { data, filled, conflicts };
};

interface ScopeContext {
  readonly tournamentId: string;
  readonly scope: string;
  readonly categoryId: string;
  readonly levelId: string | null;
  readonly registrations: ReadonlySet<string>;
  readonly fallbackTime: string;
}

/** MatchState of one bracket match, following syncMatchStates (bracket-sync.ts) plus the legacy operational state. */
export const deriveMatchState = (
  ctx: ScopeContext,
  tables: Record<BracketTable, BracketRecord[]>,
  match: BracketRecord,
  index: number,
  source: SourceData | null,
  state: TransformState,
  sourcePath: string,
): MatchStateRecord => {
  const names = new Map(tables.participant.map((p) => [String(p.id), String(p.name)]));
  const rounds = new Map(tables.round.map((r) => [String(r.id), num(r.number) ?? 0]));
  const bracketMatchId = String(match.id);
  const o1 = opponent(match, 'opponent1');
  const o2 = opponent(match, 'opponent2');
  const fromBracket = (o: Opponent | null): string | null => (o && o.id !== null && o.id !== undefined ? (names.get(String(o.id)) ?? null) : null);
  let p1 = fromBracket(o1);
  let p2 = fromBracket(o2);
  const s = source ?? {};
  const legacyP1 = str(s.participant1Id) ?? null;
  const legacyP2 = str(s.participant2Id) ?? null;
  if ((legacyP1 && p1 && legacyP1 !== p1) || (legacyP2 && p2 && legacyP2 !== p2)) {
    state.warn('participant_mismatch', `match ${bracketMatchId} in ${ctx.scope}: match_scores participants differ from the bracket; the bracket wins`, sourcePath);
  }
  p1 ??= legacyP1;
  p2 ??= legacyP2;
  const isBye = match.opponent1 === null || match.opponent2 === null;
  const createdAt = iso(s.createdAt) ?? ctx.fallbackTime;
  const updatedAt = iso(s.updatedAt) ?? createdAt;

  const winnerFromBracket = o1?.result === 'win' ? p1 : o2?.result === 'win' ? p2 : null;
  let status: MatchStatus = MATCH_STATUSES.has(s.status as MatchStatus) ? (s.status as MatchStatus) : winnerFromBracket ? 'completed' : 'scheduled';
  let winnerId = str(s.winnerId) ?? winnerFromBracket ?? null;
  let scores = gameScores(s.scores) ?? (FINAL.has(status) ? [] : [{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }]);
  let completedAt = iso(s.completedAt);
  let bye: boolean | undefined;
  if (isBye && !FINAL.has(status)) {
    // As syncMatchStates: a BYE is a walkover for the present side, or cancelled when both sides are empty.
    const present = p1 ?? p2;
    status = present ? 'walkover' : 'cancelled';
    winnerId = present ?? null;
    scores = [];
    completedAt ??= createdAt;
    bye = true;
  } else if (isBye) bye = true;
  if (FINAL.has(status) && status !== 'cancelled' && !winnerId) state.warn('final_without_winner', `match ${bracketMatchId} in ${ctx.scope} is ${status} without a winner`, sourcePath);
  for (const p of [p1, p2, winnerId]) {
    if (p && !ctx.registrations.has(p)) state.reject(sourcePath, 'MatchState', 'unknown_registration', `${shownId(p)} in match ${bracketMatchId} (${ctx.scope}) is not a registration of the tournament`);
  }

  const courtId = isValidId(s.courtId) ? s.courtId : undefined;
  const ms: MatchStateRecord = defined({
    apiMatchId: migratedMatchId(ctx.tournamentId, ctx.scope, bracketMatchId),
    tournamentId: ctx.tournamentId,
    categoryId: ctx.categoryId,
    levelId: ctx.levelId,
    scope: ctx.scope,
    bracketMatchId,
    stageId: String(match.stage_id),
    groupId: match.group_id === undefined || match.group_id === null ? null : String(match.group_id),
    roundId: match.round_id === undefined || match.round_id === null ? null : String(match.round_id),
    round: rounds.get(String(match.round_id)) ?? 0,
    matchNumber: num(match.number) ?? 0,
    bracket: bracketSideFor(tables.stage, tables.group, match),
    queueOrder: num(s.queuePosition) ?? index + 1,
    participant1Id: p1,
    participant2Id: p2,
    winnerId,
    status,
    courtId,
    scores,
    lastSeq: 0,
    recentEvents: [],
    ver: 1,
    startedAt: iso(s.startedAt),
    completedAt: FINAL.has(status) ? (completedAt ?? updatedAt) : undefined,
    walkoverReason: str(s.walkoverReason),
    bye,
    corrected: s.corrected === true ? true : undefined,
    correctionCount: num(s.correctionCount),
    scoringBy: str(s.scoringBy),
    plannedStartAt: iso(s.plannedStartAt) ?? iso(s.scheduledTime),
    plannedEndAt: iso(s.plannedEndAt),
    plannedCourtId: isValidId(s.plannedCourtId) ? s.plannedCourtId : undefined,
    scheduleVersion: num(s.scheduleVersion),
    scheduleStatus: s.scheduleStatus === 'draft' || s.scheduleStatus === 'published' ? s.scheduleStatus : undefined,
    publishedAt: iso(s.publishedAt),
    publishedBy: str(s.publishedBy),
    lockedTime: s.lockedTime === true ? true : undefined,
    calledAt: iso(s.calledAt),
    delayedAt: iso(s.delayedAt),
    delayMinutes: num(s.delayMinutes),
    delayReason: str(s.delayReason),
    createdAt,
    updatedAt,
  });
  // The queue rule of the API (refreshQueue): queuedAt exists exactly while the match waits for a court.
  if (isQueued(ms)) ms.queuedAt = iso(s.queuedAt) ?? createdAt;
  else delete ms.queuedAt;
  return ms;
};

const nextIds = (tables: Record<BracketTable, BracketRecord[]>): Record<BracketTable, number> => {
  const out = {} as Record<BracketTable, number>;
  for (const table of BRACKET_TABLES) out[table] = Math.max(-1, ...tables[table].map((r) => (typeof r.id === 'number' ? r.id : -1))) + 1;
  return out;
};

const recordItem = (tournamentId: string, scope: string, table: BracketTable, record: BracketRecord): Item => ({
  ...bracketKeys.record(tournamentId, scope, table, record.id),
  type: 'BracketRecord',
  scope,
  table,
  idType: typeof record.id === 'number' ? 'number' : 'string',
  data: persistedRecord(record),
  ver: 1,
});

/** Loads one scope's bracket tables; a record with an id that cannot be a key part rejects the document. */
const scopeTables = (b: BracketSource, state: TransformState): { tables: Record<BracketTable, BracketRecord[]>; paths: Map<string, string> } => {
  const tables = {} as Record<BracketTable, BracketRecord[]>;
  const paths = new Map<string, string>();
  for (const table of BRACKET_TABLES) {
    tables[table] = [];
    for (const doc of b.tables[table]) {
      if (doc.data === null) {
        state.mark(doc.path, 'ignored');
        continue;
      }
      const rec = recordOf(doc);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(rec.id))) {
        state.reject(doc.path, 'BracketRecord', 'invalid_id', String(rec.id));
        continue;
      }
      tables[table].push(rec);
      paths.set(`${table}#${String(rec.id)}`, doc.path);
    }
  }
  return { tables, paths };
};

/** What revision 1 needs (decision 3): the people of each registration and the scoring rules of a match. */
export interface RevisionContext {
  readonly personsOf: (registrationId: string) => readonly string[];
  readonly rulesOf: (categoryId: string, stageId: string) => ScoringConfig;
}

/**
 * Decision 3: a final, non-bye match gets revision 1 (source 'backfill', the API's own builder) and
 * MatchState.resultRevision = 1, with the rules pinned. Old correction history is not rebuilt.
 */
export const withRevisionOne = (tournamentId: string, ms: MatchStateRecord, rc: RevisionContext, now: string): { ms: MatchStateRecord; revision?: Item } => {
  if (!needsBackfill(ms)) return { ms };
  const pinned: MatchStateRecord = { ...ms, scoringRules: ms.scoringRules ?? rc.rulesOf(ms.categoryId, ms.stageId), resultRevision: 1 };
  const side = (registrationId: string | null) => ({ registrationId, personIds: registrationId ? [...rc.personsOf(registrationId)] : [] });
  const revision = backfillRevision(pinned, { a: side(ms.participant1Id), b: side(ms.participant2Id) }, now);
  return { ms: pinned, revision: { ...keys.resultRevision(tournamentId, revision.matchId, 1), type: 'ResultRevision', tournamentId, ...revision } };
};

/**
 * Decision 6: the category header marks a pool as used by the draw built from it, so a pool correction knows what it
 * would invalidate: `{<poolStageId>: ['elim-<stageId>']}` with an elimination stage, `['levels-<categoryId>']` with
 * level brackets.
 */
export const usedStagesOf = (tables: Record<BracketTable, BracketRecord[]>, categoryId: string, hasLevels: boolean): { usedStages?: Record<string, string[]> } => {
  const pool = tables.stage.find((st) => st.type === 'round_robin');
  if (!pool) return {};
  const elim = tables.stage.find((st) => st.type === 'single_elimination' || st.type === 'double_elimination');
  if (elim) return { usedStages: { [String(pool.id)]: [`elim-${String(elim.id)}`] } };
  if (hasLevels) return { usedStages: { [String(pool.id)]: [`levels-${categoryId}`] } };
  return {};
};

export const transformBrackets = (
  t: TournamentSource,
  registrations: ReadonlySet<string>,
  categories: ReadonlySet<string>,
  fallbackTime: string,
  state: TransformState,
  rc: RevisionContext,
): BracketOutput => {
  const matchStates: MatchStateRecord[] = [];
  const legacy = t.brackets.get('_/_');
  const report = legacyRootReport(state);
  // Category and level scopes first, so legacy root docs can be merged into them.
  const scoped = [...t.brackets.values()].filter((b) => b.categoryId !== null).sort((a, b) => a.path.localeCompare(b.path));
  const legacyById = new Map((legacy?.matchScores ?? []).map((d) => [d.path.slice(d.path.lastIndexOf('/') + 1), d]));
  const mergedLegacy = new Set<string>();
  const levelCategories = new Set(scoped.filter((b) => b.levelId !== null).map((b) => b.categoryId as string));

  for (const b of scoped) {
    const categoryId = b.categoryId as string;
    const scope = scopeTokenOf(b);
    const allDocs = [...Object.values(b.tables).flat(), ...b.matchScores, ...[...b.corrections.values()].flat()];
    if (!categories.has(categoryId) || (b.levelId !== null && !isValidId(b.levelId))) {
      for (const doc of allDocs) state.reject(doc.path, 'BracketRecord', categories.has(categoryId) ? 'invalid_id' : 'orphan', `scope ${scope} has no imported category`);
      continue;
    }
    const { tables, paths } = scopeTables(b, state);
    for (const table of BRACKET_TABLES) {
      for (const rec of tables[table]) {
        const path = paths.get(`${table}#${String(rec.id)}`) as string;
        state.add(recordItem(t.id, scope, table, rec), path);
        state.mark(path, 'mapped');
        if (table === 'participant' && !registrations.has(String(rec.name))) {
          state.reject(path, 'BracketRecord', 'unknown_registration', `participant ${String(rec.id)} names ${shownId(rec.name)}, which is not a registration (AGENTS.md section 6)`);
        }
      }
    }
    if (tables.match.length === 0 && tables.stage.length === 0) {
      for (const doc of b.matchScores) rejectOrphanScore(doc, b, `no bracket match in ${scope}`, state);
      continue;
    }
    const now = iso(fallbackTime) as string;
    state.add(
      {
        ...bracketKeys.meta(t.id, scope),
        type: 'BracketScope',
        tournamentId: t.id,
        scope,
        categoryId,
        levelId: b.levelId,
        ver: 1,
        state: 'ready',
        nextId: nextIds(tables),
        ...(b.levelId === null ? usedStagesOf(tables, categoryId, levelCategories.has(categoryId)) : {}),
        createdAt: now,
        updatedAt: now,
      },
      b.path,
    );
    const scoreDocs = new Map(b.matchScores.map((d) => [d.path.slice(d.path.lastIndexOf('/') + 1), d]));
    const ctx: ScopeContext = { tournamentId: t.id, scope, categoryId, levelId: b.levelId, registrations, fallbackTime };
    orderMatchRecords(tables).forEach((match, index) => {
      const id = String(match.id);
      const scoreDoc = scoreDocs.get(id);
      let data: SourceData | null = scoreDoc?.data ?? null;
      const legacyDoc = b.levelId === null ? legacyById.get(id) : undefined;
      if (legacyDoc?.data && str(legacyDoc.data.categoryId) === categoryId) {
        const merged = mergeLegacyMatchScore(data, legacyDoc.data);
        data = merged.data;
        mergedLegacy.add(id + '|' + categoryId);
        report.merged.push({ tournamentId: t.id, matchId: id, categoryId, filledFields: merged.filled, conflictingFields: merged.conflicts });
        state.mark(legacyDoc.path, 'merged');
      }
      const sourcePath = scoreDoc?.path ?? (paths.get(`match#${id}`) as string);
      const { ms, revision } = withRevisionOne(t.id, deriveMatchState(ctx, tables, match, index, data, state, sourcePath), rc, now);
      state.add(toMatchStateItem(ms), sourcePath);
      if (revision) state.add(revision, sourcePath);
      state.add(matchRefItem(ms, ms.createdAt), sourcePath);
      if (scoreDoc) state.mark(scoreDoc.path, 'mapped');
      matchStates.push(ms);
      for (const c of b.corrections.get(id) ?? []) transformCorrection(t.id, ms, c, state);
      scoreDocs.delete(id);
    });
    for (const orphan of scoreDocs.values()) {
      rejectOrphanScore(orphan, b, `no bracket match ${orphan.path.slice(orphan.path.lastIndexOf('/') + 1)} in ${scope}`, state);
      for (const c of b.corrections.get(orphan.path.slice(orphan.path.lastIndexOf('/') + 1)) ?? []) state.reject(c.path, 'Correction', 'orphan', 'its match was not imported');
    }
  }

  if (legacy) transformLegacyRoot(t, legacy, mergedLegacy, state);
  return { matchStates };
};

/** A match_scores doc that records a result: a winner, a final status or a completed game. */
export const hasMatchResult = (data: SourceData | null): boolean => {
  if (!data) return false;
  if (str(data.winnerId) || data.status === 'completed' || data.status === 'walkover') return true;
  return Array.isArray(data.scores) && data.scores.some((g) => {
    const game = record(g);
    return game?.isComplete === true || Boolean(str(game?.winnerId));
  });
};

/** Orphan match_scores (their bracket was regenerated): empty ones are noise, ones with a result are dropped results. */
const rejectOrphanScore = (doc: SourceDoc, b: BracketSource, detail: string, state: TransformState): void => {
  if (!hasMatchResult(doc.data)) {
    state.reject(doc.path, 'MatchState', 'orphan_match_score_empty', detail);
    return;
  }
  state.reject(doc.path, 'MatchState', 'orphan_match_score_with_result', detail);
  state.warn('match_result_dropped', `${detail}: the legacy result is not imported (the bracket was regenerated)`, doc.path);
  const byScope = state.section<Record<string, number>>('droppedMatchResults', () => ({}));
  byScope[b.path] = (byScope[b.path] ?? 0) + 1;
};

/** Root bracket tables are archived under S#_#_ (no API reads them); unmerged root match_scores are archived too. */
const transformLegacyRoot = (t: TournamentSource, legacy: BracketSource, merged: ReadonlySet<string>, state: TransformState): void => {
  const report = legacyRootReport(state);
  const { tables, paths } = scopeTables(legacy, state);
  let records = 0;
  for (const table of BRACKET_TABLES) {
    for (const rec of tables[table]) {
      const path = paths.get(`${table}#${String(rec.id)}`) as string;
      state.add(recordItem(t.id, LEGACY_SCOPE, table, rec), path);
      state.mark(path, 'archived');
      records += 1;
    }
  }
  if (records > 0) report.rootBrackets.push({ tournamentId: t.id, records });
  for (const doc of legacy.matchScores) {
    const matchId = doc.path.slice(doc.path.lastIndexOf('/') + 1);
    if (merged.has(`${matchId}|${str(doc.data?.categoryId) ?? ''}`)) continue;
    if (!isValidId(matchId)) {
      state.reject(doc.path, 'LegacyMatchScore', 'invalid_id', matchId);
      continue;
    }
    const reason = str(doc.data?.categoryId) ? 'no category bracket match with this id and categoryId' : 'no categoryId on the legacy doc';
    report.archived.push({ tournamentId: t.id, matchId, reason });
    state.add({ ...keys.legacyMatchScore(t.id, matchId), type: 'LegacyMatchScore', tournamentId: t.id, matchId, data: plain(doc.data ?? {}), reason }, doc.path);
    state.mark(doc.path, 'archived');
  }
  for (const docs of legacy.corrections.values()) for (const c of docs) state.reject(c.path, 'Correction', 'orphan', 'corrections of a legacy root match are not imported');
};

const transformCorrection = (tournamentId: string, ms: MatchStateRecord, doc: SourceDoc, state: TransformState): void => {
  const id = doc.path.slice(doc.path.lastIndexOf('/') + 1);
  if (!isValidId(id)) {
    state.reject(doc.path, 'Correction', 'invalid_id', id);
    return;
  }
  const data = dataOf(doc);
  const correctedAt = iso(data.correctedAt) ?? createdAtOf(doc, state);
  const before = record(data.before) ?? { scores: data.previousScores ?? data.originalScores ?? null, winnerId: data.previousWinnerId ?? data.originalWinnerId ?? null };
  const after = record(data.after) ?? { scores: data.newScores ?? null, winnerId: data.newWinnerId ?? null };
  state.add(
    defined({
      ...keys.correction(tournamentId, ms.scope, ms.apiMatchId, correctedAt, id),
      type: 'Correction',
      tournamentId,
      id,
      matchId: ms.apiMatchId,
      before: plain(before),
      after: plain(after),
      reason: str(data.reason) ?? '',
      correctedBy: str(data.correctedBy) ?? 'migration',
      correctedAt,
      affectedMatchIds: [],
    }),
    doc.path,
  );
  state.mark(doc.path, 'mapped');
};


// POST /matches/consistency-check: compares the operational MatchState items with the brackets-manager records and
// the court claims of the tournament (DDB 4.1, 5.2). Drift between MatchState and bracket is reported only (a bracket
// rewrite is the organizer's decision); a court still claimed or called by a final match, or by a match that left it,
// is released when `repair` is set, conditioned on the claim that was read. The repair is also the slice 2a
// transition: live matches get their person claims, today's CHECKIN items become attendance items and registration
// bibs become person bibs. It is idempotent; conflicts are reported, never forced.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { TransactionConflictError } from '../data/transaction';
import type { CourtCurrentMatch, CourtRecord, TournamentRecord } from '../data/repositories';
import { ApiError } from '../http/problem';
import { repairAttendance } from '../workspace/attendance';
import { repairBibs } from '../workspace/bibs';
import { repairVenueUse } from '../workspace/venues';
import { putMatchState } from './courts';
import { clearClaim, Floor, loadClaims } from './floor';
import { personsOfRegistrations } from '../workspace/persons';
import { fromMatchStateItem, isFinal, type MatchStateRecord } from './match-state';
import { commandAudit, loadTournament } from './support';
import { holderOf, venueOf } from '../workspace/venues';

type Issue = Schema<'ConsistencyReport'>['issues'][number];

/** brackets-manager Status: Locked 0, Waiting 1, Ready 2, Running 3, Completed 4, Archived 5. */
const BM_COMPLETED = 4;

interface BracketMatch {
  id: number | string;
  status?: number;
  opponent1?: { id?: number | string | null } | null;
  opponent2?: { id?: number | string | null } | null;
}

const bracketItems = (ctx: RequestContext, tournamentId: string) =>
  ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': 'S#' },
    ConsistentRead: true,
  });

/** A match that holds the floor: called, on a court or in progress (with or without a court). */
const isLive = (ms: MatchStateRecord): boolean => !isFinal(ms.status) && Boolean(ms.courtId || ms.calledCourtId || ms.status === 'in_progress');

/**
 * R5: a tournament is not completed, archived or deleted while a match is called, on court or in progress; its person
 * claims would keep those people busy in every later competition of the org. The message names the matches.
 */
export const assertFloorClear = async (ctx: RequestContext, tournamentId: string): Promise<void> => {
  const live = (await bracketItems(ctx, tournamentId)).filter((i) => i.type === 'MatchState').map(fromMatchStateItem).filter(isLive);
  if (live.length === 0) return;
  const names = live.slice(0, 10).map((ms) => `${ms.round}.${ms.matchNumber}`).join(', ');
  throw new ApiError(409, 'MATCHES_ON_FLOOR', {
    detail: `Matches ${names}${live.length > 10 ? ` and ${live.length - 10} more` : ''} are called, on court or in progress; finish, undo or reset them first.`,
    extensions: { matchIds: live.map((ms) => ms.apiMatchId) },
  });
};

export const checkMatchConsistency = async (ctx: RequestContext, tournamentId: string, repair: boolean): Promise<ApiResponse> => {
  const items = await bracketItems(ctx, tournamentId);
  const states: MatchStateRecord[] = items.filter((i) => i.type === 'MatchState').map(fromMatchStateItem);
  const bracketMatches = new Map<string, BracketMatch>();
  const participantNames = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'BracketRecord') continue;
    const data = item.data as Record<string, unknown>;
    if (item.table === 'match') bracketMatches.set(`${String(item.scope)}|${String(data.id)}`, data as unknown as BracketMatch);
    if (item.table === 'participant') participantNames.set(`${String(item.scope)}|${String(data.id)}`, String(data.name));
  }
  const issues: Issue[] = [];
  for (const ms of states) {
    const bm = bracketMatches.get(`${ms.scope}|${ms.bracketMatchId}`);
    if (!bm) {
      issues.push({ matchId: ms.apiMatchId, code: 'ORPHAN_MATCH_STATE', detail: 'No bracket match record for this match.', fixed: false });
      continue;
    }
    const registration = (o: BracketMatch['opponent1']): string | null => (o && o.id !== null && o.id !== undefined ? (participantNames.get(`${ms.scope}|${String(o.id)}`) ?? null) : null);
    const [b1, b2] = [registration(bm.opponent1), registration(bm.opponent2)];
    if ((b1 && b1 !== ms.participant1Id) || (b2 && b2 !== ms.participant2Id)) {
      issues.push({ matchId: ms.apiMatchId, code: 'PARTICIPANT_DRIFT', detail: `Bracket has ${b1 ?? '-'} vs ${b2 ?? '-'}; the match has ${ms.participant1Id ?? '-'} vs ${ms.participant2Id ?? '-'}.`, fixed: false });
    }
    if ((ms.status === 'completed' || ms.status === 'walkover') && !ms.bye && (bm.status ?? 0) < BM_COMPLETED) {
      issues.push({ matchId: ms.apiMatchId, code: 'RESULT_NOT_IN_BRACKET', detail: 'The match is final but the bracket match is not completed.', fixed: false });
    }
    if ((ms.status === 'completed' || ms.status === 'walkover') && !ms.winnerId && !ms.bye) {
      issues.push({ matchId: ms.apiMatchId, code: 'MISSING_WINNER', detail: 'The match is final without a winner.', fixed: false });
    }
  }

  issues.push(...(await resultIssues(ctx, tournamentId, states)));

  const tournament = await loadTournament(ctx, tournamentId);
  const byId = new Map(states.map((ms) => [ms.apiMatchId, ms]));
  const courts = await ctx.deps.repos.courts.list(await venueOf(ctx, tournament));
  const stale: { courtId: string; field: 'current' | 'onDeck'; issue: Issue }[] = [];
  // At a shared venue another tournament's hold is not ours to judge or repair (spec 03).
  const own = <R extends CourtCurrentMatch>(court: CourtRecord, ref: R | undefined): R | undefined => (ref && (holderOf(ref, court) ?? tournamentId) === tournamentId ? ref : undefined);
  for (const court of courts) {
    const claim = own(court, court.currentMatch);
    if (claim) {
      const ms = byId.get(claim.matchId);
      if (!ms || isFinal(ms.status) || ms.courtId !== court.id) {
        const reason = !ms ? 'an unknown match' : isFinal(ms.status) ? 'a final match' : 'a match that is not on it';
        const issue: Issue = { matchId: claim.matchId, code: 'STALE_COURT_CLAIM', detail: `Court ${court.name} is held by ${reason}.`, fixed: false };
        issues.push(issue);
        stale.push({ courtId: court.id, field: 'current', issue });
      }
    }
    const deck = own(court, court.onDeck);
    if (deck) {
      const ms = byId.get(deck.matchId);
      if (!ms || isFinal(ms.status) || ms.calledCourtId !== court.id) {
        const issue: Issue = { matchId: deck.matchId, code: 'STALE_COURT_CALL', detail: `Court ${court.name} has an on-deck match that is not called to it.`, fixed: false };
        issues.push(issue);
        stale.push({ courtId: court.id, field: 'onDeck', issue });
      }
    }
  }
  const claimed = new Map(courts.filter((c) => c.currentMatch).map((c) => [c.currentMatch?.matchId as string, c.id]));
  const called = new Map(courts.filter((c) => c.onDeck).map((c) => [c.onDeck?.matchId as string, c.id]));
  for (const ms of states) {
    if (ms.courtId && !isFinal(ms.status) && claimed.get(ms.apiMatchId) !== ms.courtId) {
      issues.push({ matchId: ms.apiMatchId, code: 'MISSING_COURT_CLAIM', detail: `The match is on court ${ms.courtId}, but that court does not hold it.`, fixed: false });
    }
    if (ms.calledCourtId && !isFinal(ms.status) && called.get(ms.apiMatchId) !== ms.calledCourtId) {
      issues.push({ matchId: ms.apiMatchId, code: 'MISSING_COURT_CALL', detail: `The match is called to court ${ms.calledCourtId}, but that court does not have it on deck.`, fixed: false });
    }
  }

  const fixedSet = new Set<Issue>();
  if (repair && stale.length > 0) {
    const floor = await Floor.load(ctx, tournament, { matches: [], courtIds: [...new Set(stale.map((r) => r.courtId))] });
    for (const r of stale) floor.releaseStale(r.courtId, r.field);
    const releaseTx = transaction(ctx.deps.table);
    floor.write(releaseTx, new Set());
    await releaseTx.commit();
    for (const r of stale) fixedSet.add(r.issue);
  }
  // Transition (slice 2a): live matches placed before person claims existed get their claims, one match per transaction.
  for (const ms of states.filter(isLive)) {
    const result = await repairPersonClaims(ctx, tournament, ms, repair);
    issues.push(...result);
    for (const issue of result) if (issue.fixed) fixedSet.add(issue);
  }
  issues.push(...(await repairStaleClaims(ctx, tournament, states, repair)));
  issues.push(...(await repairAttendance(ctx, tournament, repair)), ...(await repairBibs(ctx, tournament, repair)), ...(await repairVenueUse(ctx, tournament, repair)));
  for (const issue of issues) if (issue.fixed) fixedSet.add(issue);
  const fixedIssues = [...fixedSet].map((i) => ({ ...i, fixed: true }));
  const tx = transaction(ctx.deps.table);
  const report: Schema<'ConsistencyReport'> = { checked: states.length, fixed: fixedIssues.length, issues: [...issues.filter((i) => !fixedSet.has(i)), ...fixedIssues] };
  const response = json(200, report);
  tx.put(
    commandAudit(ctx, tournamentId, {
      action: repair ? 'matches.consistency_repaired' : 'matches.consistency_checked',
      entityType: 'tournament',
      entityId: tournamentId,
      description: `Consistency check: ${states.length} matches, ${issues.length} issues${repair ? `, ${fixedIssues.length} fixed` : ''}.`,
      metadata: { issues: issues.length, fixed: fixedIssues.length },
    }),
  );
  withIdempotency(ctx, response)(tx);
  await tx.commit();
  return response;
};

/**
 * Spec 04 section 7: MatchState is the derived copy of the current official result revision. A final, non-bye match
 * equals its current revision (winner, games, number); a match whose current revision is a void is not final. A final
 * match with no revision at all predates revisions (read as revision 1, written by the slice 6 migration). Report only.
 */
const resultIssues = async (ctx: RequestContext, tournamentId: string, states: readonly MatchStateRecord[]): Promise<Issue[]> => {
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.tournamentPartition(tournamentId), ':prefix': keys.resultRevisionsPrefix },
    ConsistentRead: true,
  });
  const current = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const top = current.get(String(item.matchId));
    if (!top || (item.number as number) > (top.number as number)) current.set(String(item.matchId), item);
  }
  const issues: Issue[] = [];
  const issue = (ms: MatchStateRecord, detail: string): void => {
    issues.push({ matchId: ms.apiMatchId, code: 'RESULT_REVISION_DRIFT', detail, fixed: false });
  };
  const sameGames = (a: unknown, b: unknown): boolean =>
    JSON.stringify(((a ?? []) as { score1: number; score2: number }[]).map((g) => [g.score1, g.score2])) === JSON.stringify(((b ?? []) as { score1: number; score2: number }[]).map((g) => [g.score1, g.score2]));
  for (const ms of states) {
    if (ms.bye) continue;
    const top = current.get(ms.apiMatchId);
    const final = ms.status === 'completed' || ms.status === 'walkover';
    if (!top) {
      if (ms.resultRevision !== undefined) issue(ms, `The match names result revision ${ms.resultRevision}, but no revision is stored.`);
      continue;
    }
    if (ms.resultRevision !== top.number) issue(ms, `The match names result revision ${ms.resultRevision ?? '-'}; the current one is ${String(top.number)}.`);
    if (top.kind === 'void') {
      if (final) issue(ms, `The current result revision ${String(top.number)} is a void, but the match is final.`);
      continue;
    }
    if (!final) issue(ms, `The current result revision ${String(top.number)} is official, but the match is not final.`);
    else if (top.winnerId !== ms.winnerId || !sameGames(top.games, ms.scores)) issue(ms, `The match result differs from its current result revision ${String(top.number)}.`);
  }
  return issues;
};

/** MISSING_PERSON_CLAIM (created on repair) and PERSON_CLAIM_CONFLICT (report only: the person is live elsewhere). */
const repairPersonClaims = async (ctx: RequestContext, tournament: TournamentRecord, ms: MatchStateRecord, repair: boolean): Promise<Issue[]> => {
  const floor = await Floor.load(ctx, tournament, { matches: [ms], place: [ms.apiMatchId], guardSession: false });
  const people = floor.peopleOf(ms.apiMatchId);
  const missing = people.filter((p) => !(ms.personIds ?? []).includes(p) || floor.state.persons[p]?.matchId !== ms.apiMatchId);
  if (missing.length === 0) return [];
  const conflicts = floor.adopt(ms.apiMatchId, people);
  const issues: Issue[] = conflicts.map((p) => ({
    matchId: ms.apiMatchId,
    code: 'PERSON_CLAIM_CONFLICT',
    detail: `Person ${p} of this live match is called or playing in match ${floor.state.persons[p]?.matchId ?? '?'}; resolve one of the two by hand.`,
    fixed: false,
  }));
  const adoptable = missing.filter((p) => !conflicts.includes(p));
  if (adoptable.length === 0) return issues;
  const issue: Issue = { matchId: ms.apiMatchId, code: 'MISSING_PERSON_CLAIM', detail: `${adoptable.length} person claim(s) missing for this live match.`, fixed: false };
  if (!repair) return [...issues, issue];
  const now = ctx.now.toISOString();
  const tx = transaction(ctx.deps.table);
  floor.write(tx, new Set([ms.apiMatchId]));
  putMatchState(tx, ms, floor.recordOf({ ...ms, updatedAt: now }, now), ctx);
  try {
    await tx.commit();
    return [...issues, { ...issue, fixed: true }];
  } catch (err) {
    if (err instanceof TransactionConflictError || err instanceof ApiError) return [...issues, { ...issue, detail: `${issue.detail} The repair lost a race; run it again.` }];
    throw err;
  }
};

/**
 * STALE_PERSON_CLAIM (R5): a person claim of this tournament whose match is final, missing or no longer lists the
 * person (a completed or archived tournament, a manual edit). Freed on repair, conditioned on the claim that was read.
 */
const repairStaleClaims = async (ctx: RequestContext, tournament: TournamentRecord, states: readonly MatchStateRecord[], repair: boolean): Promise<Issue[]> => {
  const registrations = [...new Set(states.flatMap((ms) => [ms.participant1Id, ms.participant2Id]).filter((r): r is string => Boolean(r)))];
  const byRegistration = await personsOfRegistrations(ctx, tournament.id, registrations);
  const people = [...byRegistration.values()].flat().map((p) => p.personId);
  const claims = await loadClaims(ctx, tournament, people);
  const byId = new Map(states.map((ms) => [ms.apiMatchId, ms]));
  // The people of a match come from its participants: `states` was read before the claim repair rewrote personIds.
  const peopleOf = (ms: MatchStateRecord): string[] => [ms.participant1Id, ms.participant2Id].flatMap((r) => (r ? (byRegistration.get(r) ?? []).map((p) => p.personId) : []));
  const stale = [...claims.values()].filter((c) => {
    if (!c.matchId || c.tournamentId !== tournament.id) return false;
    const ms = byId.get(c.matchId);
    return !ms || isFinal(ms.status) || !peopleOf(ms).includes(c.personId);
  });
  const now = ctx.now.toISOString();
  const issues: Issue[] = [];
  for (const claim of stale) {
    const issue: Issue = { matchId: claim.matchId as string, code: 'STALE_PERSON_CLAIM', detail: `Person ${claim.personId} is held by a match that is final, missing or not theirs.`, fixed: false };
    if (repair) {
      const tx = transaction(ctx.deps.table);
      clearClaim(tx, tournament, claim.personId, claim.matchId as string, now);
      try {
        await tx.commit();
        issue.fixed = true;
      } catch (err) {
        if (!(err instanceof TransactionConflictError)) throw err;
      }
    }
    issues.push(issue);
  }
  return issues;
};

/**
 * R4: the slice 2a transition (legacy check-ins to attendance, registration bibs to person bibs, the check-in setting)
 * runs once per tournament, automatically, the first time its check-in or Match Control data is loaded. Idempotent;
 * a failure is logged and retried on the next load, never breaks the read.
 */
export const ensureFloorTransition = async (ctx: RequestContext, tournament: TournamentRecord): Promise<void> => {
  const marker = keys.transition(tournament.id, '2a');
  if (await ctx.deps.table.get(marker)) return;
  try {
    await repairAttendance(ctx, tournament, true);
    await repairBibs(ctx, tournament, true);
    await ctx.deps.table.put({ Item: { ...marker, type: 'Transition', name: '2a', doneAt: ctx.now.toISOString() } });
  } catch (err) {
    ctx.logger.warn('floor transition failed', { tournamentId: tournament.id, error: err instanceof Error ? err.message : String(err) });
  }
};

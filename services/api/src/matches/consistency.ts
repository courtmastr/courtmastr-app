// POST /matches/consistency-check: compares the operational MatchState items with the brackets-manager records and
// the court claims of the tournament (DDB 4.1, 5.2). Drift between MatchState and bracket is reported only (a bracket
// rewrite is the organizer's decision); a court still claimed by a final match, or by a match that left it, is
// released when `repair` is set, conditioned on the claim that was read.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import { transaction } from '../data/transaction';
import { json, withIdempotency } from '../handler-support';
import type { ApiResponse } from '../http/types';
import { releaseCourtItem } from './courts';
import { fromMatchStateItem, isFinal, type MatchStateRecord } from './match-state';
import { commandAudit, loadTournament } from './support';

type Issue = Schema<'ConsistencyReport'>['issues'][number];

/** brackets-manager Status: Locked 0, Waiting 1, Ready 2, Running 3, Completed 4, Archived 5. */
const BM_COMPLETED = 4;

interface BracketMatch {
  id: number | string;
  status?: number;
  opponent1?: { id?: number | string | null } | null;
  opponent2?: { id?: number | string | null } | null;
}

export const checkMatchConsistency = async (ctx: RequestContext, tournamentId: string, repair: boolean): Promise<ApiResponse> => {
  const now = ctx.now.toISOString();
  await loadTournament(ctx, tournamentId);
  const items = await ctx.deps.table.queryAll({
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
    ExpressionAttributeValues: { ':pk': keys.bracketPartition(tournamentId), ':prefix': 'S#' },
    ConsistentRead: true,
  });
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

  const byId = new Map(states.map((ms) => [ms.apiMatchId, ms]));
  const courts = await ctx.deps.repos.courts.list(tournamentId);
  const releases: { courtId: string; matchId: string; issue: Issue }[] = [];
  for (const court of courts) {
    const claim = court.currentMatch;
    if (!claim) continue;
    const ms = byId.get(claim.matchId);
    if (!ms || isFinal(ms.status) || ms.courtId !== court.id) {
      const reason = !ms ? 'an unknown match' : isFinal(ms.status) ? 'a final match' : 'a match that is not on it';
      const issue: Issue = { matchId: claim.matchId, code: 'STALE_COURT_CLAIM', detail: `Court ${court.name} is held by ${reason}.`, fixed: false };
      issues.push(issue);
      releases.push({ courtId: court.id, matchId: claim.matchId, issue });
    }
  }
  const claimed = new Map(courts.filter((c) => c.currentMatch).map((c) => [c.currentMatch?.matchId as string, c.id]));
  for (const ms of states) {
    if (ms.courtId && !isFinal(ms.status) && claimed.get(ms.apiMatchId) !== ms.courtId) {
      issues.push({ matchId: ms.apiMatchId, code: 'MISSING_COURT_CLAIM', detail: `The match is on court ${ms.courtId}, but that court does not hold it.`, fixed: false });
    }
  }

  const tx = transaction(ctx.deps.table);
  if (repair) for (const r of releases) releaseCourtItem(tx, tournamentId, r.courtId, r.matchId, now);
  const fixedIssues = repair ? releases.map((r) => ({ ...r.issue, fixed: true })) : [];
  const fixedSet = new Set(repair ? releases.map((r) => r.issue) : []);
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

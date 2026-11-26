// Turns the API's Bracket (GET .../bracket) into the shapes the bracket UI and the pool rules read (E8, ARCH-02):
// brackets-viewer's {stages, matches, matchGames, participants} and @courtmastr/domain's stored pool rows. The
// bracket itself is generated and advanced only on the server; these are read-only projections.
import type { Match as ViewerMatch, Participant as ViewerParticipant, Round as ViewerRound, Stage as ViewerStage } from 'brackets-model';
import type { PoolStoredGroup, PoolStoredMatch, PoolStoredRound, PoolStoredScore } from '@courtmastr/domain';
import type { Schema } from '@/services/api';
import type { ViewerData } from './prepareViewerData';

export type ApiBracket = Schema<'Bracket'>;
type ApiMatch = Schema<'Match'>;

const num = (value: string | number | null | undefined): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** brackets-manager numeric status from the API's string status. */
export const bracketStatusOf = (match: Pick<ApiMatch, 'status' | 'participant1Id' | 'participant2Id'>): number => {
  if (match.status === 'completed' || match.status === 'walkover') return 4;
  if (match.status === 'in_progress') return 3;
  const known = Number(Boolean(match.participant1Id)) + Number(Boolean(match.participant2Id));
  if (known === 2) return 2;
  return known === 1 ? 1 : 0;
};

const gamesWon = (match: ApiMatch, side: 1 | 2): number =>
  (match.scores ?? []).filter((g) => g.isComplete && (side === 1 ? g.score1 > g.score2 : g.score2 > g.score1)).length;

/** Participant numeric id by registration id. */
const participantIndex = (bracket: ApiBracket): Map<string, number> =>
  new Map((bracket.participants ?? []).map((p) => [p.registrationId, num(p.id)]));

/** The round record id of a match: the round of its group with the match's round number. */
const roundIdOf = (bracket: ApiBracket, match: ApiMatch): number | undefined => {
  const round = (bracket.rounds ?? []).find((r) => String(r.groupId ?? '') === String(match.groupId ?? '') && num(r.number) === match.round && String(r.stageId) === String(match.stageId ?? r.stageId));
  return round ? num(round.id) : undefined;
};

const groupNumberOf = (bracket: ApiBracket, groupId: string | null | undefined): number =>
  num((bracket.groups ?? []).find((g) => String(g.id) === String(groupId ?? ''))?.number);

/** One stage of the bracket: the preferred stage id when given, else the first. */
export const pickStage = (bracket: ApiBracket, preferredStageId?: string | number | null): Schema<'BracketStage'> | undefined => {
  const stages = bracket.stages ?? [];
  if (preferredStageId !== null && preferredStageId !== undefined) {
    const match = stages.find((s) => String(s.id) === String(preferredStageId));
    if (match) return match;
  }
  return stages[0];
};

const toViewerMatch = (bracket: ApiBracket, match: ApiMatch, participants: Map<string, number>): ViewerMatch => {
  const status = bracketStatusOf(match);
  const opponent = (registrationId: string | null | undefined, side: 1 | 2): ViewerMatch['opponent1'] => {
    if (!registrationId) {
      // A first-round slot with no participant is a BYE (null); later slots are still to be decided (TBD).
      const isBye = match.round === 1 && groupNumberOf(bracket, match.groupId) <= 1 && Boolean(side === 1 ? match.participant2Id : match.participant1Id);
      return isBye ? null : { id: null };
    }
    const id = participants.get(registrationId) ?? null;
    const done = status === 4;
    return {
      id,
      score: done || status === 3 ? gamesWon(match, side) : undefined,
      ...(done && match.winnerId ? { result: match.winnerId === registrationId ? ('win' as const) : ('loss' as const) } : {}),
    };
  };
  return {
    id: num(match.bracketMatchId),
    stage_id: num(match.stageId),
    group_id: num(match.groupId),
    round_id: roundIdOf(bracket, match) ?? 0,
    number: match.matchNumber,
    child_count: 0,
    status,
    opponent1: opponent(match.participant1Id, 1),
    opponent2: opponent(match.participant2Id, 2),
  } as ViewerMatch;
};

/** brackets-viewer data for one stage, with display names resolved by the caller. */
export const toViewerData = (bracket: ApiBracket, stageId: string, nameOf: (registrationId: string) => string): ViewerData => {
  const stage = (bracket.stages ?? []).find((s) => String(s.id) === String(stageId));
  if (!stage) return { stages: [], matches: [], matchGames: [], participants: [], rounds: [] };
  const participants = participantIndex(bracket);
  const stageMatches = bracket.matches.filter((m) => String(m.stageId ?? '') === String(stageId));
  const viewerStage = {
    id: num(stage.id),
    tournament_id: 0,
    name: stage.name ?? '',
    type: stage.type,
    number: stage.number ?? 1,
    settings: {},
  } as unknown as ViewerStage;
  const rounds = (bracket.rounds ?? [])
    .filter((r) => String(r.stageId) === String(stageId))
    .map((r) => ({ id: num(r.id), stage_id: num(r.stageId), group_id: num(r.groupId), number: num(r.number) }) as ViewerRound);
  const viewerParticipants = (bracket.participants ?? []).map(
    (p) => ({ id: num(p.id), tournament_id: 0, name: nameOf(p.registrationId) }) as ViewerParticipant,
  );
  return {
    stages: [viewerStage],
    matches: stageMatches.map((m) => toViewerMatch(bracket, m, participants)),
    matchGames: [],
    participants: viewerParticipants,
    rounds,
  };
};

export interface PoolStoredShapes {
  readonly matches: PoolStoredMatch[];
  readonly rounds: PoolStoredRound[];
  readonly groups: PoolStoredGroup[];
  readonly participantById: Map<number, string>;
  readonly scoresByMatchId: Map<string, PoolStoredScore>;
}

/** The pool (round-robin) stage of a bracket in the stored shapes @courtmastr/domain's pool rules read. */
export const toPoolStoredShapes = (bracket: ApiBracket, poolStageId?: string | number | null): PoolStoredShapes | null => {
  const stage =
    poolStageId !== null && poolStageId !== undefined
      ? (bracket.stages ?? []).find((s) => String(s.id) === String(poolStageId))
      : (bracket.stages ?? []).find((s) => s.type === 'round_robin');
  if (!stage) return null;
  const stageId = String(stage.id);
  const participants = participantIndex(bracket);
  const stageMatches = bracket.matches.filter((m) => String(m.stageId ?? '') === stageId);
  const matches: PoolStoredMatch[] = stageMatches.map((m) => {
    const status = bracketStatusOf(m);
    const side = (registrationId: string | null | undefined): PoolStoredMatch['opponent1'] => {
      if (!registrationId) return null;
      return {
        id: participants.get(registrationId) ?? null,
        ...(status === 4 && m.winnerId ? { result: m.winnerId === registrationId ? ('win' as const) : ('loss' as const) } : {}),
      };
    };
    return {
      id: num(m.bracketMatchId),
      stage_id: num(stageId),
      round_id: roundIdOf(bracket, m),
      group_id: num(m.groupId),
      opponent1: side(m.participant1Id),
      opponent2: side(m.participant2Id),
      status,
    };
  });
  const scoresByMatchId = new Map<string, PoolStoredScore>(
    stageMatches.map((m) => [
      String(num(m.bracketMatchId)),
      {
        id: String(num(m.bracketMatchId)),
        status: m.status,
        winnerId: m.winnerId ?? undefined,
        scores: (m.scores ?? []).map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2, winnerId: g.winnerId, isComplete: g.isComplete })),
      },
    ]),
  );
  return {
    matches,
    rounds: (bracket.rounds ?? []).filter((r) => String(r.stageId) === stageId).map((r) => ({ id: num(r.id), group_id: num(r.groupId) })),
    groups: (bracket.groups ?? []).filter((g) => String(g.stageId) === stageId).map((g) => ({ id: num(g.id), number: g.number })),
    participantById: new Map((bracket.participants ?? []).map((p) => [num(p.id), p.registrationId])),
    scoresByMatchId,
  };
};

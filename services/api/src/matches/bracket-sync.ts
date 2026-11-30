// Keeps MatchState items in step with the brackets-manager records of a scope after any bracket mutation:
// new matches get a MatchState and an immutable MatchRef (ULID api id), participants flow from `participant.name`
// (the registration id, AGENTS.md section 6), BYEs become walkovers, and ready pairs join the court queue (AP10).
import type { IdSource } from '../ids';
import { keys } from '../data/keys';
import type { BracketRecord } from '../data/bracket/uow-storage';
import type { BracketSession } from './bracket-session';
import { firstGame, isFinal, matchRefItem, refreshQueue, type BracketSide, type MatchStateRecord } from './match-state';

interface Opponent {
  id: number | string | null;
  result?: string;
}

const opponentOf = (record: BracketRecord, side: 'opponent1' | 'opponent2'): Opponent | null => {
  const value = record[side];
  return value && typeof value === 'object' ? (value as Opponent) : null;
};

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value ?? 0));

export interface SyncResult {
  /** API ids of existing matches whose participants changed (bracket advancement, COR-04). */
  readonly advancedMatchIds: string[];
  readonly created: MatchStateRecord[];
  readonly deleted: MatchStateRecord[];
  /** Matches cancelled by this sync while they held a court (an unneeded grand-final reset): the caller releases it. */
  readonly releasedCourts: MatchStateRecord[];
}

interface Forfeitable extends Opponent {
  forfeit?: boolean;
}

/** brackets-manager getMatchResult: opponent1 won a completed (or archived) match. */
const opponent1Won = (match: BracketRecord): boolean => {
  const o1 = opponentOf(match, 'opponent1') as Forfeitable | null;
  const o2 = opponentOf(match, 'opponent2') as Forfeitable | null;
  return num(match.status) >= 4 && (o1?.result === 'win' || (o2?.forfeit === true && o1?.forfeit !== true));
};

/**
 * Grand-final resets that will never be played (B-02). With `grandFinal: 'double'` brackets-manager forwards both
 * finalists into grand final 2 whatever the result of grand final 1, but GF2 only decides the stage when the
 * losers-bracket champion (opponent2) wins GF1 (helpers.getGrandFinalDecisiveMatch). When the winners-bracket
 * champion (opponent1) wins GF1, the tournament is over and GF2 is cancelled.
 */
const unneededGrandFinalResets = (session: BracketSession): Set<string> => {
  const out = new Set<string>();
  const store = session.store;
  for (const stage of store.records('stage')) {
    const settings = stage.settings as { grandFinal?: string } | undefined;
    if (stage.type !== 'double_elimination' || settings?.grandFinal !== 'double') continue;
    const finalGroup = store.records('group').find((g) => String(g.stage_id) === String(stage.id) && num(g.number) === 3);
    if (!finalGroup) continue;
    const roundOf = (number: number): BracketRecord | undefined => store.records('round').find((r) => String(r.group_id) === String(finalGroup.id) && num(r.number) === number);
    const matchOf = (round: BracketRecord | undefined): BracketRecord | undefined => (round ? store.records('match').find((m) => String(m.round_id) === String(round.id) && num(m.number) === 1) : undefined);
    const gf1 = matchOf(roundOf(1));
    const gf2 = matchOf(roundOf(2));
    if (gf1 && gf2 && opponent1Won(gf1)) out.add(String(gf2.id));
  }
  return out;
};

/** A grand-final reset this sync cancelled earlier (a real BYE always has an empty side; GF2 never has one). */
const isCancelledReset = (ms: MatchStateRecord): boolean => ms.status === 'cancelled' && ms.bye === true;

/** Registration id of each bracket participant (participant.name). */
export const registrationIdsByParticipant = (session: BracketSession): Map<string, string> =>
  new Map(session.store.records('participant').map((p) => [String(p.id), String(p.name)]));

/** Matches in play order: stage, round, group, match number (pure; shared with the ETL). */
export const orderMatchRecords = (tables: {
  readonly stage: readonly BracketRecord[];
  readonly group: readonly BracketRecord[];
  readonly round: readonly BracketRecord[];
  readonly match: readonly BracketRecord[];
}): BracketRecord[] => {
  const stages = new Map(tables.stage.map((s) => [String(s.id), num(s.number)]));
  const groups = new Map(tables.group.map((g) => [String(g.id), num(g.number)]));
  const rounds = new Map(tables.round.map((r) => [String(r.id), num(r.number)]));
  const key = (m: BracketRecord): number[] => [
    stages.get(String(m.stage_id)) ?? 0,
    rounds.get(String(m.round_id)) ?? 0,
    groups.get(String(m.group_id)) ?? 0,
    num(m.number),
  ];
  return [...tables.match].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return num(a.id) - num(b.id);
  });
};

/** Matches of the scope in play order: stage, group, round, match number. */
export const orderedMatches = (session: BracketSession): BracketRecord[] =>
  orderMatchRecords({
    stage: session.store.records('stage'),
    group: session.store.records('group'),
    round: session.store.records('round'),
    match: session.store.records('match'),
  });

/** The bracket side of a match from its stage type and group number (pure; the ETL derives migrated MatchStates with it). */
export const bracketSideFor = (stages: readonly BracketRecord[], groups: readonly BracketRecord[], match: BracketRecord): BracketSide => {
  const stage = stages.find((s) => String(s.id) === String(match.stage_id));
  const group = groups.find((g) => String(g.id) === String(match.group_id));
  const number = num(group?.number);
  if (stage?.type === 'double_elimination') return number === 1 ? 'winners' : number === 2 ? 'losers' : 'finals';
  if (stage?.type === 'single_elimination' && number === 2) return 'finals';
  return 'winners';
};

const bracketSideOf = (session: BracketSession, match: BracketRecord): BracketSide =>
  bracketSideFor(session.store.records('stage'), session.store.records('group'), match);

export const syncMatchStates = (session: BracketSession, input: { now: string; ids: IdSource }): SyncResult => {
  const { now, ids } = input;
  const names = registrationIdsByParticipant(session);
  const rounds = new Map(session.store.records('round').map((r) => [String(r.id), num(r.number)]));
  const ordered = orderedMatches(session);
  const advanced: string[] = [];
  const created: MatchStateRecord[] = [];
  const seen = new Set<string>();
  const unneeded = unneededGrandFinalResets(session);
  const releasedCourts: MatchStateRecord[] = [];

  ordered.forEach((match, index) => {
    const bracketMatchId = String(match.id);
    seen.add(bracketMatchId);
    const opp1 = opponentOf(match, 'opponent1');
    const opp2 = opponentOf(match, 'opponent2');
    const p1 = opp1 && opp1.id !== null && opp1.id !== undefined ? (names.get(String(opp1.id)) ?? null) : null;
    const p2 = opp2 && opp2.id !== null && opp2.id !== undefined ? (names.get(String(opp2.id)) ?? null) : null;
    const isBye = match.opponent1 === null || match.opponent2 === null;
    const existing = session.matchState(bracketMatchId);

    let ms: MatchStateRecord =
      existing ??
      ({
        apiMatchId: ids.next(),
        tournamentId: session.tournamentId,
        categoryId: session.categoryId,
        levelId: session.levelId,
        scope: session.scope,
        bracketMatchId,
        stageId: String(match.stage_id),
        groupId: match.group_id === undefined || match.group_id === null ? null : String(match.group_id),
        roundId: match.round_id === undefined || match.round_id === null ? null : String(match.round_id),
        round: rounds.get(String(match.round_id)) ?? 0,
        matchNumber: num(match.number),
        bracket: bracketSideOf(session, match),
        queueOrder: index + 1,
        participant1Id: null,
        participant2Id: null,
        winnerId: null,
        status: 'scheduled',
        scores: [firstGame()],
        lastSeq: 0,
        recentEvents: [],
        ver: 0,
        createdAt: now,
        updatedAt: now,
      } satisfies MatchStateRecord);

    const unneededReset = unneeded.has(bracketMatchId);
    if (isFinal(ms.status)) {
      if (!existing || !(isCancelledReset(ms) && !isBye && !unneededReset)) {
        if (!existing) session.setMatchState(ms);
        return;
      }
      // GF1 was corrected or reset so that the grand-final reset is needed again: it becomes a normal match.
      const { bye: _bye, completedAt: _completed, ...open } = ms;
      ms = { ...open, status: 'scheduled', winnerId: null, scores: [firstGame()], updatedAt: now };
    }
    const changed = ms.participant1Id !== p1 || ms.participant2Id !== p2;
    // New people on a placed or called match (a winner flip upstream): its court and claims are released through
    // the floor so they never name the old people (M3). A started match is refused upstream (DOWNSTREAM_STARTED).
    const releasesFloor = changed && existing !== undefined && ms.status !== 'in_progress' && Boolean(ms.courtId || ms.calledCourtId || ms.personIds?.length);
    if (releasesFloor) releasedCourts.push(ms);
    if (changed) ms = { ...ms, participant1Id: p1, participant2Id: p2, updatedAt: now };
    if (isBye) {
      const present = p1 ?? p2;
      ms = present
        ? { ...ms, status: 'walkover', bye: true, winnerId: present, scores: [], completedAt: now, updatedAt: now }
        : { ...ms, status: 'cancelled', bye: true, winnerId: null, scores: [], completedAt: now, updatedAt: now };
    } else if (unneededReset && ms.status !== 'in_progress') {
      // An in-progress reset is never cancelled here: a correction resets it first (DOWNSTREAM_STARTED / cascade).
      if (!releasesFloor && (ms.courtId || ms.calledCourtId || ms.personIds?.length)) releasedCourts.push(ms);
      const { courtId: _court, startedAt: _started, ...rest } = ms;
      ms = { ...rest, status: 'cancelled', bye: true, winnerId: null, scores: [], completedAt: now, updatedAt: now };
    }
    ms = refreshQueue(ms, now);
    if (!existing) {
      created.push(ms);
      session.putExtra(matchRefItem(ms, now));
    } else if (changed) advanced.push(ms.apiMatchId);
    session.setMatchState(ms);
  });

  const deleted: MatchStateRecord[] = [];
  for (const ms of session.matchStates()) {
    if (seen.has(ms.bracketMatchId)) continue;
    deleted.push(ms);
    session.deleteMatchState(ms.bracketMatchId);
    session.deleteExtra(keys.matchRef(ms.tournamentId, ms.apiMatchId));
  }
  return { advancedMatchIds: advanced, created, deleted, releasedCourts };
};

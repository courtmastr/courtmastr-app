// Serving and score-pad cues for rally scoring (BWF Laws 7 to 11, design review Item 4). Pure functions shared by
// the web and mobile score pads: who serves, from which service court, game and match point, and the interval.
// The server keeps no rally order, so a pad keeps its own rally log for the current game and passes it in here.
import { determineWinner } from './matchResult';
import type { GameScore, ScoringConfig } from './types';
import { validateCompletedGameScore } from './validation';

export type RallySide = 'participant1' | 'participant2';
export type ServiceCourt = 'right' | 'left';
/** A player of a side: 0 is the first listed partner, 1 the second (always 0 in singles). */
export type PartnerIndex = 0 | 1;

/**
 * A known serving position: at this score `server` (player `serverPlayer` of that side) serves. For doubles,
 * `receiverRightPlayer` is the receiving side's player standing in the right court at that moment (defaults to 0).
 * Rallies are counted from this anchor.
 */
export interface ServeAnchor {
  readonly score1: number;
  readonly score2: number;
  readonly server: RallySide;
  readonly serverPlayer: PartnerIndex;
  readonly receiverRightPlayer?: PartnerIndex;
}

export interface ServeState {
  readonly servingSide: RallySide;
  /** The partner serving (0 in singles). */
  readonly serverPlayer: PartnerIndex;
  /** Right court when the server's side score is even, left when odd. */
  readonly court: ServiceCourt;
  /** For each side, the player now in its right service court (doubles; 0 in singles). */
  readonly rightCourtPlayer: Readonly<Record<RallySide, PartnerIndex>>;
  readonly score1: number;
  readonly score2: number;
}

const other = (side: RallySide): RallySide => (side === 'participant1' ? 'participant2' : 'participant1');
const flip = (player: PartnerIndex): PartnerIndex => (player === 0 ? 1 : 0);
const scoreOf = (state: { score1: number; score2: number }, side: RallySide): number => (side === 'participant1' ? state.score1 : state.score2);

export const serviceCourtFor = (score: number): ServiceCourt => (score % 2 === 0 ? 'right' : 'left');

/**
 * Plays the rallies won (in order) on from the anchor. Singles: the rally winner serves next, from the court that
 * matches their score. Doubles: when the serving side wins a rally the same server serves again from the other
 * court (the partners swap courts); when the receiving side wins, they serve next from the court that matches their
 * score and nobody moves.
 */
export const serveState = (anchor: ServeAnchor, rallies: readonly RallySide[]): ServeState => {
  let score1 = anchor.score1;
  let score2 = anchor.score2;
  let serving = anchor.server;
  const servingScore = scoreOf(anchor, serving);
  const right: Record<RallySide, PartnerIndex> = {
    participant1: 0,
    participant2: 0,
  };
  right[serving] = serviceCourtFor(servingScore) === 'right' ? anchor.serverPlayer : flip(anchor.serverPlayer);
  right[other(serving)] = anchor.receiverRightPlayer ?? 0;

  for (const winner of rallies) {
    if (winner === 'participant1') score1 += 1;
    else score2 += 1;
    if (winner === serving) right[winner] = flip(right[winner]);
    else serving = winner;
  }

  const court = serviceCourtFor(serving === 'participant1' ? score1 : score2);
  const serverPlayer = court === 'right' ? right[serving] : flip(right[serving]);
  return { servingSide: serving, serverPlayer, court, rightCourtPlayer: { ...right }, score1, score2 };
};

/**
 * The anchor for the first rally of the next game: the side that won the game serves first, from the right court,
 * with both pairs keeping the courts they ended in.
 */
export const nextGameAnchor = (finalState: ServeState, gameWinner: RallySide): ServeAnchor => ({
  score1: 0,
  score2: 0,
  server: gameWinner,
  serverPlayer: finalState.rightCourtPlayer[gameWinner],
  receiverRightPlayer: finalState.rightCourtPlayer[other(gameWinner)],
});

/**
 * Lines a pad's local rally log up with the confirmed score (points from another device, an undo elsewhere):
 * rallies a side no longer has are dropped from the end; missing ones are put first, since a pad usually misses the
 * points played before it opened the match, so the log's own rallies stay the most recent ones. Returns null when
 * the score is below the anchor (the log cannot describe it; ask for the server again).
 */
export const reconcileRallies = (
  anchor: Pick<ServeAnchor, 'score1' | 'score2'>,
  rallies: readonly RallySide[],
  score1: number,
  score2: number,
): RallySide[] | null => {
  const need1 = score1 - anchor.score1;
  const need2 = score2 - anchor.score2;
  if (need1 < 0 || need2 < 0) return null;
  const out = [...rallies];
  const count = (side: RallySide): number => out.filter((s) => s === side).length;
  const missing: RallySide[] = [];
  for (const [side, need] of [['participant1', need1], ['participant2', need2]] as const) {
    while (count(side) > need) out.splice(out.lastIndexOf(side), 1);
    for (let n = count(side); n < need; n++) missing.push(side);
  }
  return [...missing, ...out];
};

export interface PointCue {
  readonly side: RallySide;
  readonly kind: 'game' | 'match';
}

/**
 * Sides that would close the game with the next rally ("Game point" or "Match point"), none while the current
 * score is already final (the scorer must confirm the game first).
 */
export const pointCues = (
  games: readonly GameScore[],
  participant1Id: string,
  participant2Id: string,
  config: ScoringConfig,
): PointCue[] => {
  const game = games.find((g) => !g.isComplete);
  if (!game) return [];
  if (validateCompletedGameScore(game.score1, game.score2, config).isValid) return [];
  const cues: PointCue[] = [];
  for (const side of ['participant1', 'participant2'] as const) {
    const score1 = game.score1 + (side === 'participant1' ? 1 : 0);
    const score2 = game.score2 + (side === 'participant2' ? 1 : 0);
    if (!validateCompletedGameScore(score1, score2, config).isValid) continue;
    const winnerId = side === 'participant1' ? participant1Id : participant2Id;
    const closed = games.map((g) => (g.gameNumber === game.gameNumber ? { ...g, score1, score2, isComplete: true, winnerId } : { ...g }));
    cues.push({ side, kind: determineWinner(closed, participant1Id, participant2Id, config).isComplete ? 'match' : 'game' });
  }
  return cues;
};

/** The interval mark: 11 in a 21-point game (half the target, rounded up). */
export const intervalMark = (config: Pick<ScoringConfig, 'pointsToWin'>): number => Math.ceil(config.pointsToWin / 2);

/** True on the rally that first takes the leader to the interval mark in this game. */
export const reachedInterval = (
  before: Pick<GameScore, 'score1' | 'score2'>,
  after: Pick<GameScore, 'score1' | 'score2'>,
  config: Pick<ScoringConfig, 'pointsToWin'>,
): boolean => {
  const mark = intervalMark(config);
  return Math.max(before.score1, before.score2) < mark && Math.max(after.score1, after.score2) === mark;
};

/** Whether this game is the last one the match can have (where players change ends at the interval). */
export const isDecidingGame = (gameNumber: number, config: Pick<ScoringConfig, 'gamesPerMatch'>): boolean =>
  config.gamesPerMatch > 1 && gameNumber === config.gamesPerMatch;

/**
 * The score a rally point left behind and the side that won it, kept with the match (the server keeps no rally
 * order). Valid only while the current game still shows exactly this score.
 */
export interface ServeMark {
  readonly gameNumber: number;
  readonly score1: number;
  readonly score2: number;
  readonly side: RallySide;
}

/**
 * Who serves now, as far as the server can tell: the rally winner serves next (BWF Law 10), so the side of the last
 * point while the game still shows the score it left; at 0-0 of a later game, the winner of the game before (Law 7).
 * Null when it cannot be known: 0-0 of the first game (the toss), after an undo, a score replacement or a correction.
 */
export const servingSideOf = (games: readonly GameScore[], mark?: ServeMark | null): RallySide | null => {
  const game = games.find((g) => !g.isComplete);
  if (!game) return null;
  if (game.score1 === 0 && game.score2 === 0) {
    const previous = games.find((g) => g.gameNumber === game.gameNumber - 1 && g.isComplete);
    if (!previous || previous.score1 === previous.score2) return null;
    return previous.score1 > previous.score2 ? 'participant1' : 'participant2';
  }
  if (!mark || mark.gameNumber !== game.gameNumber || mark.score1 !== game.score1 || mark.score2 !== game.score2) return null;
  return mark.side;
};

// Game scores for the organizer bracket boxes (QA-20): the same result line the public bracket and the API show
// ("21-18, 17-21, 21-15", "21-18, 11-9 ret.", "W/O"), from @courtmastr/domain's formatResultLine, so the organizer and
// public views can never disagree.
import { formatResultLine, type EarlyEndOutcome } from '@courtmastr/domain';

export interface BracketGameScoresInput {
  readonly status: string;
  readonly outcome?: EarlyEndOutcome | null;
  readonly scores?: readonly { readonly score1: number; readonly score2: number; readonly isComplete: boolean; readonly gameNumber: number }[] | null;
}

export interface BracketGameScores {
  /** "21-18, 17-21, 21-15"; "W/O" for a walkover; "… ret." for a retirement. */
  readonly line: string;
  /** Read as "Game scores: game 1 21-18, game 2 17-21, retired". */
  readonly label: string;
}

/** The game scores of a finished match, or null while it is not finished or has no games to show. */
export const bracketGameScores = (match: BracketGameScoresInput): BracketGameScores | null => {
  if (match.status !== 'completed' && match.status !== 'walkover') return null;
  const games = (match.scores ?? []).map((g) => ({ gameNumber: g.gameNumber, score1: g.score1, score2: g.score2, isComplete: g.isComplete }));
  const outcome = match.status === 'walkover' ? (match.outcome ?? 'walkover') : (match.outcome ?? null);
  const line = formatResultLine(games, outcome);
  if (!line) return null;
  if (line === 'W/O') return { line, label: 'Game scores: walkover' };
  const played = line.replace(/\s*ret\.$/, '').split(', ').filter(Boolean);
  const parts = played.map((g, i) => `game ${i + 1} ${g}`);
  if (outcome === 'retired') parts.push('retired');
  return { line, label: `Game scores: ${parts.join(', ')}` };
};

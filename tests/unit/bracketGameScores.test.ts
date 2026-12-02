import { describe, expect, it } from 'vitest';
import { bracketGameScores } from '@/features/brackets/utils/gameScores';
import { decorateGameScores } from '@/features/brackets/utils/decorateBracket';

const g = (gameNumber: number, score1: number, score2: number, isComplete = true) => ({ gameNumber, score1, score2, isComplete });

describe('bracket game scores (QA-20)', () => {
  it('lists straight games', () => {
    expect(bracketGameScores({ status: 'completed', scores: [g(1, 21, 11), g(2, 21, 14)] })).toEqual({
      line: '21-11, 21-14',
      label: 'Game scores: game 1 21-11, game 2 21-14',
    });
  });

  it('lists all three games of a deciding-game match', () => {
    expect(bracketGameScores({ status: 'completed', scores: [g(1, 21, 18), g(2, 17, 21), g(3, 21, 15)] })?.line).toBe('21-18, 17-21, 21-15');
  });

  it('marks a retirement after the games played', () => {
    expect(bracketGameScores({ status: 'walkover', outcome: 'retired', scores: [g(1, 21, 18), g(2, 11, 9, false)] })).toEqual({
      line: '21-18, 11-9 ret.',
      label: 'Game scores: game 1 21-18, game 2 11-9, retired',
    });
  });

  it('shows a walkover as W/O', () => {
    expect(bracketGameScores({ status: 'walkover', outcome: 'walkover', scores: [] })).toEqual({ line: 'W/O', label: 'Game scores: walkover' });
  });

  it('shows nothing for a match not finished', () => {
    expect(bracketGameScores({ status: 'in_progress', scores: [g(1, 21, 11), g(2, 5, 3, false)] })).toBeNull();
    expect(bracketGameScores({ status: 'completed', scores: [] })).toBeNull();
  });

  it('adds one labelled line inside each finished box, by match id', () => {
    const root = document.createElement('div');
    root.innerHTML = '<div class="match" data-match-id="7"><div class="opponents"><span>Final</span></div></div><div class="match" data-match-id="8"><div class="opponents"></div></div>';
    const scores = new Map([[7, { line: '21-11, 21-14', label: 'Game scores: game 1 21-11, game 2 21-14' }]]);
    decorateGameScores(root, scores);
    decorateGameScores(root, scores);
    const lines = root.querySelectorAll('[data-testid="bracket-game-scores"]');
    expect(lines).toHaveLength(1);
    expect(lines[0].parentElement?.classList.contains('opponents')).toBe(true);
    expect(lines[0].textContent).toBe('Game scores21-11, 21-14');
    expect(lines[0].getAttribute('aria-label')).toBe('Game scores: game 1 21-11, game 2 21-14');
  });
});

import { describe, expect, it } from 'vitest';
import { withWinnerSide } from '@/features/public/utils/publicMatch';
import type { MatchSnapshot } from '@/types';

const names: Record<string, string> = { reg1: 'Aiden Patel / Bryce Trivedi', reg2: 'Rishi Kapoor / Sahil Patel' };
const nameOf = (id: string | null | undefined): string | null => (id ? names[id] ?? null : null);
const match = (winnerId?: string): MatchSnapshot => ({
  id: 'm1',
  player1: names.reg1,
  player2: names.reg2,
  status: 'completed',
  ...(winnerId ? { winnerId } : {}),
});

describe('withWinnerSide', () => {
  it('resolves the winner registration id to side 1 or 2 through the participant names', () => {
    expect(withWinnerSide(match('reg1'), nameOf).winnerSide).toBe(1);
    expect(withWinnerSide(match('reg2'), nameOf).winnerSide).toBe(2);
  });

  it('leaves the side unset when there is no winner or the id is unknown', () => {
    expect(withWinnerSide(match(), nameOf).winnerSide).toBeUndefined();
    expect(withWinnerSide(match('unknown'), nameOf).winnerSide).toBeUndefined();
  });
});

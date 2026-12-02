import { describe, expect, it } from 'vitest';
import { matchProgress } from '@/features/tournaments/dialogs/stateChangeCopy';

describe('matchProgress (QA-10)', () => {
  it('leaves cancelled matches (unneeded reset finals, bye placeholders) out of the total', () => {
    const statuses = [...Array(27).fill('completed'), ...Array(3).fill('walkover'), ...Array(3).fill('cancelled')];
    expect(matchProgress(statuses.map((status) => ({ status })))).toEqual({ done: 30, total: 30, percent: 100 });
  });

  it('counts unfinished matches as not done', () => {
    expect(matchProgress([{ status: 'completed' }, { status: 'in_progress' }, { status: 'scheduled' }, { status: 'cancelled' }])).toEqual({ done: 1, total: 3, percent: 33 });
  });

  it('is zero with no matches', () => {
    expect(matchProgress([])).toEqual({ done: 0, total: 0, percent: 0 });
  });
});

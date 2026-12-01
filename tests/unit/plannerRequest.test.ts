// Planner page form (spec 03 PR 3c): the form becomes one VenueDayScheduleRequest, or says what is missing.
import { describe, expect, it } from 'vitest';
import { defaultPlannerDay, moveInOrder, plannerRequest, reasonText, suggestionLines, type PlannerForm } from '@/features/tournaments/utils/plannerRequest';

const form = (over: Partial<PlannerForm> = {}): PlannerForm => ({
  day: '2026-12-05',
  categoryIds: ['ms', 'ws'],
  mode: 'sequential',
  startTime: '09:00',
  endTime: '',
  matchDurationMinutes: 30,
  minRestMinutes: 15,
  courtIds: [],
  ...over,
});

describe('plannerRequest', () => {
  it('builds the request in priority order, leaving out an empty end and empty courts', () => {
    expect(plannerRequest(form())).toEqual({
      categoryIds: ['ms', 'ws'],
      mode: 'sequential',
      startAt: new Date('2026-12-05T09:00').toISOString(),
      matchDurationMinutes: 30,
      minRestMinutes: 15,
    });
  });

  it('sends the end and the courts when given', () => {
    const body = plannerRequest(form({ endTime: '13:00', courtIds: ['c2', 'c1'], mode: 'parallel_flexible' }));
    expect(body).toMatchObject({ endAt: new Date('2026-12-05T13:00').toISOString(), courtIds: ['c2', 'c1'], mode: 'parallel_flexible' });
  });

  it.each([
    [{ categoryIds: [] }, 'Pick at least one category.'],
    [{ startTime: '' }, 'Set a start time.'],
    [{ endTime: '08:00' }, 'The end time must be after the start time.'],
    [{ matchDurationMinutes: 0 }, 'Match length must be 1 to 600 minutes.'],
    [{ minRestMinutes: -1 }, 'Rest must be 0 to 600 minutes.'],
  ])('refuses %o', (over, error) => {
    expect(plannerRequest(form(over as Partial<PlannerForm>))).toEqual({ error });
  });
});

describe('planner helpers', () => {
  it('moves a category within the order and stops at the ends', () => {
    expect(moveInOrder(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(moveInOrder(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(moveInOrder(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c']);
  });

  it('words planner reasons and never shows a raw code', () => {
    expect(reasonText('NO_ELIGIBLE_SLOT')).toBe('No free court time left in the plan window');
    expect(reasonText('SOMETHING_NEW')).toBe('Could not be planned');
  });

  it('folds suggestions into one line per category, naming each match once', () => {
    const rec = (matchId: string, categoryId = 'ms') => ({ type: 'move_category_earlier' as const, message: `Move ${categoryId} earlier`, affectedCategoryIds: [categoryId], affectedMatchIds: [matchId], confidence: 'high' as const });
    const lines = suggestionLines([rec('m1'), rec('m2'), rec('m1'), rec('m9', 'ws')], (id) => (id === 'ms' ? "Men's Singles" : "Women's Singles"), (id) => id.toUpperCase());
    expect(lines).toEqual(["Men's Singles: M1, M2 could start earlier in idle court time", "Women's Singles: M9 could start earlier in idle court time"]);
  });

  it('opens on the first day when it is ahead, else today', () => {
    expect(defaultPlannerDay('2026-12-05', '2026-12-01')).toBe('2026-12-05');
    expect(defaultPlannerDay('2026-11-20', '2026-12-01')).toBe('2026-12-01');
    expect(defaultPlannerDay('', '2026-12-01')).toBe('2026-12-01');
  });
});

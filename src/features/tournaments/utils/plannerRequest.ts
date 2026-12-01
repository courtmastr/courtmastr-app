// Planner page (spec 03 PR 3c): the form's values become one VenueDayScheduleRequest, and planner reason codes become
// words an organizer reads. Plain functions so the page stays thin and this stays testable.
import type { Schema } from '@/services/api';

export type PlannerMode = Schema<'VenueDayScheduleRequest'>['mode'];

export interface PlannerForm {
  /** Venue-local date, YYYY-MM-DD. */
  readonly day: string;
  /** Categories in priority order. */
  readonly categoryIds: readonly string[];
  readonly mode: PlannerMode;
  /** "HH:MM" on the day. */
  readonly startTime: string;
  /** "HH:MM" on the day, or empty for the end of the day. */
  readonly endTime: string;
  readonly matchDurationMinutes: number;
  readonly minRestMinutes: number;
  /** Courts in priority order; empty means every court of the venue. */
  readonly courtIds: readonly string[];
}

export const PLANNER_MODES: ReadonlyArray<{ value: PlannerMode; title: string; hint: string }> = [
  { value: 'sequential', title: 'One after another', hint: 'Each category uses all courts, in priority order.' },
  { value: 'parallel_locked', title: 'Split courts', hint: 'Courts are shared out between categories and stay theirs.' },
  { value: 'parallel_flexible', title: 'Split, borrow idle', hint: 'Courts are shared out; a category may borrow an idle one.' },
];

// shortcut: times are read in the browser's time zone, which is the venue's for an organizer on site; use the venue
// time zone once the tournament read carries it.
const instant = (day: string, time: string): string => new Date(`${day}T${time}`).toISOString();

/** The request body, or a message naming what is missing. */
export const plannerRequest = (form: PlannerForm): Schema<'VenueDayScheduleRequest'> | { error: string } => {
  if (form.categoryIds.length === 0) return { error: 'Pick at least one category.' };
  if (!/^\d{2}:\d{2}$/.test(form.startTime)) return { error: 'Set a start time.' };
  if (form.endTime && form.endTime <= form.startTime) return { error: 'The end time must be after the start time.' };
  if (!(form.matchDurationMinutes >= 1 && form.matchDurationMinutes <= 600)) return { error: 'Match length must be 1 to 600 minutes.' };
  if (!(form.minRestMinutes >= 0 && form.minRestMinutes <= 600)) return { error: 'Rest must be 0 to 600 minutes.' };
  return {
    categoryIds: [...form.categoryIds],
    mode: form.mode,
    startAt: instant(form.day, form.startTime),
    ...(form.endTime ? { endAt: instant(form.day, form.endTime) } : {}),
    ...(form.courtIds.length > 0 ? { courtIds: [...form.courtIds] } : {}),
    matchDurationMinutes: form.matchDurationMinutes,
    minRestMinutes: form.minRestMinutes,
  };
};

// The codes the domain planner and the generate handler return (packages/domain/src/planning/planner.ts).
const REASONS: Record<string, string> = {
  NO_ELIGIBLE_SLOT: 'No free court time left in the plan window',
  NO_COURTS: 'No courts to plan on',
  NO_USABLE_COURTS: 'None of the chosen courts can be used',
  NO_RESERVED_COURTS: 'No courts left for this category when courts are split',
  WAITING_FOR_FEEDERS: 'Waits for earlier matches to be planned',
  PLACEHOLDER_PARTICIPANTS: 'Players not known yet',
  PLANNED_ON_OTHER_DAY: 'Already planned on another day',
};

export const reasonText = (reason: string): string => REASONS[reason] ?? 'Could not be planned';

type Recommendation = Schema<'VenueDaySchedulePreview'>['recommendations'][number];

const SUGGESTION_TAIL: Record<Recommendation['type'], string> = {
  move_category_earlier: 'could start earlier in idle court time',
  pull_matches_forward: 'could move forward',
  borrow_idle_courts: 'could borrow idle courts',
};

/** One line per category and kind of suggestion, naming each match once, e.g. "Men's Singles: MS-3, MS-5 could start earlier". */
export const suggestionLines = (
  recommendations: readonly Recommendation[],
  categoryName: (id: string) => string,
  matchLabel: (matchId: string) => string,
): string[] => {
  const seen = new Set<string>();
  const groups = new Map<string, { categoryId: string; type: Recommendation['type']; labels: string[] }>();
  for (const r of recommendations) {
    const categoryId = r.affectedCategoryIds[0] ?? '';
    const key = `${categoryId}|${r.type}`;
    const group = groups.get(key) ?? { categoryId, type: r.type, labels: [] };
    for (const id of r.affectedMatchIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      group.labels.push(matchLabel(id));
    }
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((g) => g.labels.length > 0)
    .map((g) => `${categoryName(g.categoryId)}: ${g.labels.join(', ')} ${SUGGESTION_TAIL[g.type]}`);
};

/** The tournament's first day when it is still ahead, else today (YYYY-MM-DD keys compare as dates). */
export const defaultPlannerDay = (firstDay: string, today: string): string => (firstDay && firstDay >= today ? firstDay : today);

/** Moves one category up (-1) or down (+1) in the priority order. */
export const moveInOrder = (ids: readonly string[], id: string, by: -1 | 1): string[] => {
  const next = [...ids];
  const from = next.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= next.length) return next;
  [next[from], next[to]] = [next[to], next[from]];
  return next;
};

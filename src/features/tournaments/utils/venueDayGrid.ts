// Planner grid (spec 03 PR 3c): turns the venue-day ledger into what ScheduleGridView draws. The ledger is the truth
// for a match's court, time and publish state; other holders' time is hatched with their name; time outside the
// tournament's own windows on a court that has one is greyed (a court with no own window stays open).
import type { Match } from '@/types';
import type { Schema } from '@/services/api';

export type VenueDay = Schema<'VenueDay'>;
export type PreviewAssignment = Schema<'VenueDaySchedulePreview'>['assignments'][number];
export type CellShade = { kind: 'held'; holderName: string } | { kind: 'outside' };

const placed = (m: Match, courtId: string, startAt: string, endAt: string, published: boolean): Match => ({
  ...m,
  courtId,
  scheduledTime: undefined,
  plannedStartAt: new Date(startAt),
  plannedEndAt: new Date(endAt),
  scheduleStatus: published ? 'published' : 'draft',
  publishedAt: published ? (m.publishedAt ?? new Date(startAt)) : undefined,
});

const unplanned = (m: Match): Match => ({
  ...m,
  scheduledTime: undefined,
  plannedStartAt: undefined,
  plannedEndAt: undefined,
  scheduleStatus: undefined,
  publishedAt: undefined,
});

/** The day's matches: slotted ones where the ledger puts them, the day's open ones unplanned; others are left out. */
export const ledgerMatches = (matches: readonly Match[], day: VenueDay): Match[] => {
  const slots = new Map(day.slots.map((s) => [s.matchId, s]));
  const open = new Set(day.unscheduled);
  return matches.flatMap((m) => {
    const s = slots.get(m.id);
    if (s) return [placed(m, s.courtId, s.startAt, s.endAt, s.published)];
    return open.has(m.id) ? [unplanned(m)] : [];
  });
};

/** Previewed matches at their proposed court and time, as drafts. */
export const ghostMatches = (matches: readonly Match[], assignments: readonly PreviewAssignment[]): Match[] => {
  const byId = new Map(matches.map((m) => [m.id, m]));
  return assignments.flatMap((a) => {
    const m = byId.get(a.matchId);
    return m ? [placed(m, a.courtId, a.startAt, a.endAt, false)] : [];
  });
};

const overlaps = (aStart: number, aEnd: number, b: { startAt: string; endAt: string }): boolean =>
  aStart < Date.parse(b.endAt) && Date.parse(b.startAt) < aEnd;

export const shadeOf = (day: VenueDay, courtId: string, startMs: number, endMs: number): CellShade | null => {
  const held = [...day.windows.filter((w) => !w.own), ...day.busy].find((b) => b.courtId === courtId && overlaps(startMs, endMs, b));
  if (held) return { kind: 'held', holderName: held.holderName };
  const own = day.windows.filter((w) => w.own && w.courtId === courtId);
  if (own.length === 0) return null;
  const inside = own.some((w) => Date.parse(w.startAt) <= startMs && endMs <= Date.parse(w.endAt));
  return inside ? null : { kind: 'outside' };
};

/** Earliest start to latest end over the day's windows, busy blocks and slots, or null for an empty day. */
export const dayRange = (day: VenueDay): { start: Date; end: Date } | null => {
  const spans = [...day.windows, ...day.busy, ...day.slots];
  if (spans.length === 0) return null;
  return {
    start: new Date(Math.min(...spans.map((s) => Date.parse(s.startAt)))),
    end: new Date(Math.max(...spans.map((s) => Date.parse(s.endAt)))),
  };
};

/** Per match, the people who are in another overlapping slot. */
export const conflictNotes = (day: VenueDay): Map<string, string> => {
  const names = new Map<string, string[]>();
  for (const c of day.planConflicts) names.set(c.matchId, [...(names.get(c.matchId) ?? []), c.personName]);
  return new Map([...names].map(([id, people]) => [id, `${people.join(', ')} also play${people.length === 1 ? 's' : ''} at this time`]));
};

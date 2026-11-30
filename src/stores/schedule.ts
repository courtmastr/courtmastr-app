// Match Schedule Store - planned times, schedule generation and publishing over the API (E8, ARCH-05).
// Scheduling runs on the server and writes draft times only; publishing flips a draft version to published.
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { api, call, newIdempotencyKey, toIso, type Schema } from '@/services/api';
import { withMatchVersion } from '@/stores/matchApiSupport';
import { logger } from '@/utils/logger';

export interface GenerateScheduleInput {
  readonly categoryIds: string[];
  readonly levelIds?: string[];
  /** Defaults to every court that is not in maintenance. */
  readonly courtIds?: string[];
  readonly startTime?: Date;
  readonly endTime?: Date;
  readonly matchDurationMinutes?: number;
  readonly bufferMinutes?: number;
  readonly minRestTimeMinutes?: number;
  readonly respectLockedTimes?: boolean;
  /** Re-plan published matches in scope too (off: published times stay fixed). */
  readonly includePublished?: boolean;
}

export interface GeneratedSchedule {
  readonly scheduleVersion: number;
  readonly scheduledCount: number;
  readonly unscheduled: Array<{ matchId: string; reason: string }>;
  /** Matches planned later than a free court allowed because they wait for their feeder matches (T-09). */
  readonly waitedForFeeders: number;
  /** Rest time the server used between a feeder's end and the match it feeds. */
  readonly minRestTimeMinutes: number | null;
}

export const useMatchScheduleStore = defineStore('matchSchedule', () => {
  const matchStore = useMatchStore();
  const running = ref(false);
  const publishing = ref(false);
  const error = ref<string | null>(null);

  const activeCourtIds = (): string[] =>
    [...useTournamentStore().courts].filter((c) => c.status !== 'maintenance').sort((a, b) => a.number - b.number).map((c) => c.id);

  /** Runs the server scheduler for the given categories (and levels) and refetches their matches. */
  async function generateSchedule(tournamentId: string, input: GenerateScheduleInput): Promise<GeneratedSchedule> {
    const courtIds = input.courtIds && input.courtIds.length > 0 ? input.courtIds : activeCourtIds();
    if (courtIds.length === 0) throw new Error('No available courts to schedule');
    if (input.categoryIds.length === 0) throw new Error('Select at least one category to schedule');
    running.value = true;
    error.value = null;
    try {
      const body: Schema<'ScheduleGenerationRequest'> = {
        categoryIds: [...new Set(input.categoryIds)],
        courtIds: [...new Set(courtIds)],
        startTime: toIso(input.startTime ?? new Date()) as string,
        ...(input.levelIds && input.levelIds.length > 0 ? { levelIds: input.levelIds } : {}),
        ...(input.endTime ? { endTime: toIso(input.endTime) } : {}),
        ...(input.matchDurationMinutes ? { matchDurationMinutes: input.matchDurationMinutes } : {}),
        ...(input.bufferMinutes !== undefined ? { bufferMinutes: input.bufferMinutes } : {}),
        ...(input.minRestTimeMinutes !== undefined ? { minRestTimeMinutes: input.minRestTimeMinutes } : {}),
        respectLockedTimes: input.respectLockedTimes ?? true,
        includePublished: input.includePublished ?? false,
      };
      const result = await call(
        api.POST('/tournaments/{tournamentId}/schedule', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body,
        }),
        { toast: false },
      );
      await Promise.all(body.categoryIds.map((categoryId) => matchStore.fetchMatches(tournamentId, categoryId)));
      const generated = result as Schema<'ScheduleResult'>;
      return {
        scheduleVersion: generated.scheduleVersion ?? 0,
        scheduledCount: generated.scheduledCount ?? 0,
        unscheduled: generated.unscheduled ?? [],
        waitedForFeeders: generated.waitedForFeeders ?? 0,
        minRestTimeMinutes: generated.minRestTimeMinutes ?? null,
      };
    } catch (err) {
      logger.error('Error generating schedule:', err);
      error.value = err instanceof Error ? err.message : 'Failed to generate schedule';
      throw err;
    } finally {
      running.value = false;
    }
  }

  /** Clears planned times of the matches that have not started (one category, or all). */
  async function clearSchedule(tournamentId: string, categoryId?: string, includePublished = false): Promise<void> {
    await call(
      api.DELETE('/tournaments/{tournamentId}/schedule', {
        params: { path: { tournamentId }, query: { ...(categoryId ? { categoryId } : {}), includePublished }, header: { 'Idempotency-Key': newIdempotencyKey() } },
      }),
      { toast: 'Failed to clear schedule' },
    );
    await matchStore.fetchMatches(tournamentId, categoryId);
  }

  /**
   * Resets the schedule of the given categories (or all): planned times and courts of matches that have not
   * started are cleared; in-progress and finished matches are kept.
   */
  async function resetScheduleForCategory(
    tournamentId: string,
    categoryIds: string[] | 'all',
  ): Promise<{ resetCount: number; skippedCount: number; releasedCourts: string[] }> {
    const ids = categoryIds === 'all' ? useTournamentStore().categories.map((c) => c.id) : categoryIds;
    const before = matchStore.matches.filter((m) => ids.includes(m.categoryId));
    const skipped = before.filter((m) => ['in_progress', 'completed', 'walkover'].includes(m.status)).length;
    const resettable = before.filter((m) => !['in_progress', 'completed', 'walkover'].includes(m.status) && (m.plannedStartAt || m.courtId || m.scheduledTime)).length;
    for (const categoryId of ids) await clearSchedule(tournamentId, categoryId, true);
    return { resetCount: resettable, skippedCount: skipped, releasedCourts: [] };
  }

  /** The current draft schedule version (to publish), from GET /schedule. */
  async function currentScheduleVersion(tournamentId: string, categoryId?: string): Promise<number | null> {
    const page = await call(
      api.GET('/tournaments/{tournamentId}/schedule', { params: { path: { tournamentId }, query: { limit: 1, ...(categoryId ? { categoryId } : {}) } } }),
      { toast: 'Failed to load the schedule' },
    );
    return page.scheduleVersion ?? null;
  }

  /** Publishes the draft schedule of the given categories (all when none are given). */
  async function publishSchedule(tournamentId: string, categoryIds?: string[], scheduleVersion?: number): Promise<{ publishedCount: number }> {
    publishing.value = true;
    try {
      const version = scheduleVersion ?? (await currentScheduleVersion(tournamentId, categoryIds?.length === 1 ? categoryIds[0] : undefined));
      if (version === null) throw new Error('There is no draft schedule to publish');
      const result = await call(
        api.POST('/tournaments/{tournamentId}/schedule/publish', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: { scheduleVersion: version, ...(categoryIds && categoryIds.length > 0 ? { categoryIds } : {}) },
        }),
        { toast: false },
      );
      await Promise.all((categoryIds ?? [undefined]).map((categoryId) => matchStore.fetchMatches(tournamentId, categoryId)));
      return { publishedCount: result.publishedCount };
    } finally {
      publishing.value = false;
    }
  }

  /** Publishes the draft that one match belongs to (its category's draft version). */
  async function publishMatchSchedule(tournamentId: string, matchId: string, categoryId?: string, _levelId?: string, _publishedBy?: string): Promise<void> {
    const match = matchStore.serverMatch(matchId) ?? matchStore.findMatch(matchId);
    const scope = categoryId ?? match?.categoryId;
    await publishSchedule(tournamentId, scope ? [scope] : undefined, match?.scheduleVersion ?? undefined);
  }

  /**
   * Sets (or clears) one match's planned start, optionally locking it against re-scheduling. No toast here: the caller
   * shows one message (useScheduleConflictMessage names the player and match of a SCHEDULE_CONFLICT).
   */
  async function saveManualPlannedTime(
    tournamentId: string,
    matchId: string,
    plannedStartAt: Date | null,
    _matchDurationMinutes?: number,
    locked?: boolean,
    _categoryId?: string,
    _levelId?: string,
    force = false,
  ): Promise<void> {
    await withMatchVersion(
      tournamentId,
      matchId,
      (req) =>
        call(
          api.PATCH('/tournaments/{tournamentId}/matches/{matchId}/schedule', {
            params: { path: { tournamentId, matchId }, header: req.header },
            headers: req.headers,
            body: { plannedStartAt: plannedStartAt ? (toIso(plannedStartAt) as string) : null, ...(locked !== undefined ? { lockedTime: locked } : {}), force },
          }),
          { toast: false },
        ),
      (match) => match,
    );
  }

  /** Drag-and-drop on the schedule grid: new start and court, locked. The caller toasts a failure (see above). */
  async function saveDragReschedule(input: { tournamentId: string; matchId: string; newStartAt: Date; newCourtId: string; categoryId?: string; levelId?: string; durationMinutes?: number; force?: boolean }): Promise<void> {
    await withMatchVersion(
      input.tournamentId,
      input.matchId,
      (req) =>
        call(
          api.PATCH('/tournaments/{tournamentId}/matches/{matchId}/schedule', {
            params: { path: { tournamentId: input.tournamentId, matchId: input.matchId }, header: req.header },
            headers: req.headers,
            body: { plannedStartAt: toIso(input.newStartAt) as string, plannedCourtId: input.newCourtId, lockedTime: true, force: input.force ?? false },
          }),
          { toast: false },
        ),
      (match) => match,
    );
  }

  return {
    running,
    publishing,
    error,
    generateSchedule,
    clearSchedule,
    resetScheduleForCategory,
    publishSchedule,
    publishMatchSchedule,
    saveManualPlannedTime,
    saveDragReschedule,
  };
});

// Match Schedule Store - planned times, schedule generation and publishing over the API (E8, ARCH-05).
// Scheduling runs on the server and writes draft times only; publishing flips a draft version to published.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { api, call, isApiErrorWith, newIdempotencyKey, toIso, type Schema } from '@/services/api';
import { getRealtimeClient, tournamentChannel } from '@/services/realtime';
import { ifMatch, isStaleVersion, withMatchVersion } from '@/stores/matchApiSupport';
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

export type VenueDay = Schema<'VenueDay'>;

/** The banner after a venue-day command that raced another organizer, or after another organizer's change arrived. */
export interface ScheduleNotice {
  readonly kind: 'rechecked' | 'refused' | 'remote';
  readonly text: string;
}

/** How long "Updated by another organizer" stays up. */
export const REMOTE_NOTICE_MS = 5000;

interface LedgerHeaders {
  readonly 'If-Match': string;
  readonly 'Idempotency-Key': string;
}

/** The ledger moved under us: 412 on If-Match, or 409 STALE_WRITE when another write won the commit. */
const isLedgerRace = (err: unknown): boolean => isStaleVersion(err) || isApiErrorWith(err, { status: 409, code: 'STALE_WRITE' });

export const useMatchScheduleStore = defineStore('matchSchedule', () => {
  const matchStore = useMatchStore();
  const running = ref(false);
  const publishing = ref(false);
  const error = ref<string | null>(null);

  // Venue-day planner state (spec 03 PR 3c): the day as this tournament sees it, and its ledger version.
  const venueDay = ref<VenueDay | null>(null);
  const notice = ref<ScheduleNotice | null>(null);
  const version = computed<number>(() => venueDay.value?.version ?? 0);
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;

  const showNotice = (next: ScheduleNotice | null, ms?: number): void => {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    notice.value = next;
    if (next && ms) noticeTimer = setTimeout(() => (notice.value = null), ms);
  };

  async function loadVenueDay(tournamentId: string, day: string): Promise<VenueDay> {
    const loaded = await call(api.GET('/tournaments/{tournamentId}/venue-days/{day}', { params: { path: { tournamentId, day } } }), { toast: 'Failed to load the schedule' });
    venueDay.value = loaded;
    return loaded;
  }

  /**
   * Sends one ledger command with the held version. When another organizer changed the day first, reloads it and
   * resends the same intent once with the new version and a new idempotency key; the server re-checks it. Either way
   * the organizer is told: a raced command is never applied or refused silently.
   */
  async function ledgerCommand<T>(tournamentId: string, day: string, send: (header: LedgerHeaders) => Promise<T>, dayOf: (result: T) => VenueDay): Promise<T> {
    const attempt = async (): Promise<T> => {
      const result = await send({ 'If-Match': ifMatch(version.value), 'Idempotency-Key': newIdempotencyKey() });
      venueDay.value = dayOf(result);
      return result;
    };
    if (venueDay.value?.day !== day) await loadVenueDay(tournamentId, day);
    try {
      return await attempt();
    } catch (err) {
      if (!isLedgerRace(err)) throw err;
    }
    await loadVenueDay(tournamentId, day);
    try {
      const result = await attempt();
      showNotice({ kind: 'rechecked', text: 'Someone else changed the schedule. Your change was re-checked and applied.' });
      return result;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'it no longer fits';
      showNotice({ kind: 'refused', text: `Someone else changed the schedule. Your change was re-checked and refused: ${reason}` });
      throw err;
    }
  }

  const sameDay = (day: VenueDay): VenueDay => day;
  const path = (tournamentId: string, day: string) => ({ tournamentId, day });

  const placeSlot = (tournamentId: string, day: string, matchId: string, body: Schema<'ScheduleSlotPlacement'>): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.PUT('/tournaments/{tournamentId}/venue-days/{day}/schedule/slots/{matchId}', { params: { path: { ...path(tournamentId, day), matchId }, header }, body }), { toast: false }), sameDay);

  const removeSlot = (tournamentId: string, day: string, matchId: string): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.DELETE('/tournaments/{tournamentId}/venue-days/{day}/schedule/slots/{matchId}', { params: { path: { ...path(tournamentId, day), matchId }, header } }), { toast: false }), sameDay);

  const setLocks = (tournamentId: string, day: string, matchIds: string[], locked: boolean): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/schedule/locks', { params: { path: path(tournamentId, day), header }, body: { matchIds, locked } }), { toast: false }), sameDay);

  const publishDay = (tournamentId: string, day: string, categoryId: string): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/schedule/publish', { params: { path: path(tournamentId, day), header }, body: { categoryId } }), { toast: false }), sameDay);

  const unpublishDay = (tournamentId: string, day: string, categoryId: string): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/schedule/unpublish', { params: { path: path(tournamentId, day), header }, body: { categoryId } }), { toast: false }), sameDay);

  const bookWindow = (tournamentId: string, day: string, body: Schema<'CourtWindowRequest'>): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/windows', { params: { path: path(tournamentId, day), header }, body }), { toast: false }), sameDay);

  const releaseWindow = (tournamentId: string, day: string, windowId: string): Promise<VenueDay> =>
    ledgerCommand(tournamentId, day, (header) => call(api.DELETE('/tournaments/{tournamentId}/venue-days/{day}/windows/{windowId}', { params: { path: { ...path(tournamentId, day), windowId }, header } }), { toast: false }), sameDay);

  /** Applies a planner run: the day after it, and the matches it could not place with reasons. */
  const generateDay = (tournamentId: string, day: string, body: Schema<'VenueDayScheduleRequest'>): Promise<Schema<'VenueDayGenerateResult'>> =>
    ledgerCommand(tournamentId, day, (header) => call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/schedule/generate', { params: { path: path(tournamentId, day), header }, body }), { toast: false }), (result) => result.venueDay);

  /** A planner run that writes nothing (ghost slots on the grid); no version needed. */
  const previewDay = (tournamentId: string, day: string, body: Schema<'VenueDayScheduleRequest'>): Promise<Schema<'VenueDaySchedulePreview'>> =>
    call(api.POST('/tournaments/{tournamentId}/venue-days/{day}/schedule/preview', { params: { path: path(tournamentId, day) }, body }), { toast: false });

  /**
   * Follows the tournament channel: another organizer's change to the held day reloads it and shows a notice for
   * 5 s; a reconnect reloads too. Returns the unsubscribe.
   */
  function watchVenueDay(tournamentId: string): () => void {
    const reload = (): void => {
      const day = venueDay.value?.day;
      if (day) void loadVenueDay(tournamentId, day).catch((err: unknown) => logger.error('Error reloading the venue day:', err));
    };
    return getRealtimeClient().subscribe(tournamentChannel(tournamentId), {
      onEvents: (events) => {
        const held = venueDay.value;
        const newer = events.some((e) => e.type === 'scheduleUpdated' && held && e.venueId === held.venueId && e.day === held.day && e.version > held.version);
        if (!newer) return;
        reload();
        showNotice({ kind: 'remote', text: 'Updated by another organizer' }, REMOTE_NOTICE_MS);
      },
      onResync: reload,
    });
  }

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
    venueDay,
    version,
    notice,
    showNotice,
    loadVenueDay,
    placeSlot,
    removeSlot,
    setLocks,
    publishDay,
    unpublishDay,
    bookWindow,
    releaseWindow,
    generateDay,
    previewDay,
    watchVenueDay,
    generateSchedule,
    clearSchedule,
    resetScheduleForCategory,
    publishSchedule,
    publishMatchSchedule,
    saveManualPlannedTime,
    saveDragReschedule,
  };
});

/**
 * useScheduleOrchestrator
 *
 * Encapsulates the full auto-schedule orchestration flow extracted from
 * AutoScheduleDialog.vue.  The dialog remains UI-only and delegates the work here.
 * The scheduler itself runs on the server (POST /schedule, ARCH-05); this
 * composable splits the run into scopes (sequential or court partitions),
 * calls the schedule store and summarises the draft from the refetched matches.
 *
 * Parameters
 * ──────────
 *   tournamentId  – active tournament
 *   courts        – Court[] (reactive ref/computed acceptable via toRef from caller)
 *   categories    – Category[] (reactive ref/computed acceptable via toRef from caller)
 *   matches       – Match[]  (typically from useMatchStore().matches)
 *
 * Exposed API
 * ───────────
 *   scheduleTargets      – computed ScheduleTarget[] for the currently selected categories
 *   isRunning            – true while run() is in-flight
 *   isPublishing         – true while publish() is in-flight
 *   lastResult           – DraftSummary | null after a successful run()
 *   hasDraft             – boolean derived from lastResult
 *   run(params)          – execute the full schedule flow (sequential or parallel)
 *   publish(categoryIds) – publish the draft
 *
 * All toast notifications are emitted through useNotificationStore so the
 * dialog does not need to re-implement them.
 */

import { ref, computed } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { useMatchScheduleStore } from '@/stores/schedule';
import { resolveScheduleTargetsForCategory, type ScheduleTarget } from './autoScheduleTargets';
import type { ScheduledMatch, ScheduleResult } from './types';
import type { Category, Court, Match } from '@/types';

// ─────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────

export type SchedulingMode = 'sequential' | 'parallel_partitioned';

export interface RunScheduleParams {
  selectedCategoryIds: string[];
  startTime: Date;
  matchDurationMinutes: number;
  bufferMinutes: number;
  concurrency: number;
  mode: SchedulingMode;
  /** Per-category court budgets — used only in parallel_partitioned mode. */
  categoryCourtBudgets: Record<string, number>;
  isReflowContext: boolean;
  /** Published times are kept by the server unless they are re-published; kept for the dialog. */
  allowPublishedChanges: boolean;
}

export interface DraftSummary {
  totalScheduled: number;
  totalUnscheduled: number;
  estimatedEndTime: Date | null;
  unscheduledList: ScheduleResult['unscheduled'];
  scheduledCategoryIds: string[];
  /** Matches that had to wait for the matches feeding them (later knockout rounds, T-09). */
  waitedForFeeders: number;
  /** Rest time between a feeder's end and the match it feeds, when the server reported it. */
  restMinutes: number | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Composable
// ─────────────────────────────────────────────────────────────────────────────

const inScope = (match: Match, target: ScheduleTarget): boolean =>
  match.categoryId === target.categoryId && (!target.levelId || match.levelId === target.levelId);

export function useScheduleOrchestrator(
  tournamentId: string,
  courts: Court[],
  categories: Category[]
) {
  const matchStore = useMatchStore();
  const notificationStore = useNotificationStore();
  const scheduleStore = useMatchScheduleStore();

  const isRunning = ref(false);
  const isPublishing = ref(false);
  const lastResult = ref<DraftSummary | null>(null);
  let lastScheduleVersion: number | undefined;
  // Feeder waits of the current run, summed over its scopes.
  let feederWaits = 0;
  let restMinutes: number | null = null;

  /** Schedule targets of every category: one per generated level, else the category itself. */
  const scheduleTargets = computed<ScheduleTarget[]>(() =>
    categories.flatMap((category) => resolveScheduleTargetsForCategory(category, matchStore.matches as Match[]))
  );

  const hasDraft = computed(() => Boolean(lastResult.value && lastResult.value.totalScheduled > 0));

  const activeCourts = (): Court[] =>
    [...courts].filter((court) => court.status !== 'maintenance').sort((a, b) => a.number - b.number);

  const targetsOf = (categoryId: string): ScheduleTarget[] => {
    const category = categories.find((c) => c.id === categoryId);
    return category ? resolveScheduleTargetsForCategory(category, matchStore.matches as Match[]) : [{ categoryId }];
  };

  /** The draft rows of one scope after the server run (the store refetched the category's matches). */
  const scheduledRows = (target: ScheduleTarget, durationMinutes: number, since: Date): ScheduledMatch[] => {
    const courtNumber = new Map(courts.map((c) => [c.id, c.number]));
    return matchStore.matches
      .filter((m) => inScope(m, target) && m.plannedStartAt && m.plannedStartAt.getTime() >= since.getTime() && m.scheduleStatus !== 'published')
      .sort((a, b) => (a.plannedStartAt as Date).getTime() - (b.plannedStartAt as Date).getTime())
      .map((m, index) => {
        const start = m.plannedStartAt as Date;
        const courtId = m.plannedCourtId ?? m.courtId ?? '';
        return {
          matchId: m.id,
          courtId,
          courtNumber: courtNumber.get(courtId) ?? 0,
          scheduledTime: start,
          estimatedEndTime: m.plannedEndAt ?? new Date(start.getTime() + durationMinutes * 60_000),
          sequence: index + 1,
        };
      });
  };

  /** Runs the server scheduler for one scope; returns its draft rows and refusals. */
  const scheduleScope = async (target: ScheduleTarget, start: Date, courtIds: string[], params: RunScheduleParams): Promise<ScheduleResult> => {
    const generated = await scheduleStore.generateSchedule(tournamentId, {
      categoryIds: [target.categoryId],
      ...(target.levelId ? { levelIds: [target.levelId] } : {}),
      courtIds,
      startTime: start,
      matchDurationMinutes: params.matchDurationMinutes,
      bufferMinutes: params.bufferMinutes,
      respectLockedTimes: true,
    });
    lastScheduleVersion = generated.scheduleVersion;
    feederWaits += generated.waitedForFeeders ?? 0;
    if (generated.minRestTimeMinutes !== null && generated.minRestTimeMinutes !== undefined) restMinutes = generated.minRestTimeMinutes;
    const scheduled = scheduledRows(target, params.matchDurationMinutes, start);
    return {
      scheduled,
      unscheduled: generated.unscheduled.map((u) => ({ matchId: u.matchId, reason: u.reason })),
      stats: {
        totalMatches: generated.scheduledCount + generated.unscheduled.length,
        scheduledCount: generated.scheduledCount,
        unscheduledCount: generated.unscheduled.length,
        courtUtilization: 0,
        estimatedDuration: 0,
      },
    };
  };

  const latestEnd = (rows: ScheduledMatch[]): Date | null =>
    rows.reduce<Date | null>((latest, row) => (!latest || row.estimatedEndTime > latest ? row.estimatedEndTime : latest), null);

  const merge = (results: ScheduleResult[], start: Date): ScheduleResult => {
    const scheduled = results.flatMap((r) => r.scheduled);
    const unscheduled = results.flatMap((r) => r.unscheduled);
    const scheduledCount = results.reduce((sum, r) => sum + r.stats.scheduledCount, 0);
    const end = latestEnd(scheduled);
    return {
      scheduled,
      unscheduled,
      stats: {
        totalMatches: scheduledCount + unscheduled.length,
        scheduledCount,
        unscheduledCount: unscheduled.length,
        courtUtilization: 0,
        estimatedDuration: end ? Math.ceil((end.getTime() - start.getTime()) / 60_000) : 0,
      },
    };
  };

  /** Scopes one after another on the same courts; each starts after the previous one ends (plus the buffer). */
  const runSequential = async (targets: ScheduleTarget[], params: RunScheduleParams): Promise<ScheduleResult> => {
    const courtIds = activeCourts().map((c) => c.id);
    const limited = params.concurrency > 0 ? courtIds.slice(0, Math.min(params.concurrency, courtIds.length)) : courtIds;
    const results: ScheduleResult[] = [];
    let nextStart = new Date(params.startTime);
    for (const target of targets) {
      const result = await scheduleScope(target, nextStart, limited, params);
      results.push(result);
      const end = latestEnd(result.scheduled);
      if (end) nextStart = new Date(end.getTime() + params.bufferMinutes * 60_000);
    }
    return merge(results, params.startTime);
  };

  /** Each category gets its own slice of the courts and starts at the same time. */
  const runPartitioned = async (params: RunScheduleParams): Promise<ScheduleResult> => {
    const courtIds = activeCourts().map((c) => c.id);
    const results: ScheduleResult[] = [];
    let cursor = 0;
    for (const categoryId of params.selectedCategoryIds) {
      const budget = Math.max(0, Math.floor(Number(params.categoryCourtBudgets[categoryId] ?? 0)));
      const partition = courtIds.slice(cursor, cursor + budget);
      cursor += budget;
      if (partition.length === 0) {
        throw new Error(`No courts allocated for ${categories.find((c) => c.id === categoryId)?.name ?? categoryId}`);
      }
      let start = new Date(params.startTime);
      for (const target of targetsOf(categoryId)) {
        const result = await scheduleScope(target, start, partition, params);
        results.push(result);
        const end = latestEnd(result.scheduled);
        if (end) start = new Date(end.getTime() + params.bufferMinutes * 60_000);
      }
    }
    return merge(results, params.startTime);
  };

  /** Runs the schedule (sequential or partitioned), keeps the draft summary and toasts the outcome. */
  async function run(params: RunScheduleParams): Promise<ScheduleResult> {
    const targets = params.selectedCategoryIds.flatMap(targetsOf);
    const partitioned = params.mode === 'parallel_partitioned' && params.selectedCategoryIds.length > 1;

    isRunning.value = true;
    lastResult.value = null;
    feederWaits = 0;
    restMinutes = null;
    try {
      const result = partitioned ? await runPartitioned(params) : await runSequential(targets, params);
      lastResult.value = {
        totalScheduled: result.stats.scheduledCount,
        totalUnscheduled: result.stats.unscheduledCount,
        estimatedEndTime: latestEnd(result.scheduled),
        unscheduledList: result.unscheduled,
        scheduledCategoryIds: [...params.selectedCategoryIds],
        waitedForFeeders: feederWaits,
        restMinutes,
      };
      if (result.stats.unscheduledCount > 0) {
        notificationStore.showToast(
          'warning',
          `Draft updated: ${result.stats.scheduledCount} matches scheduled, ${result.stats.unscheduledCount} unscheduled`
        );
      } else {
        notificationStore.showToast('success', `Draft updated: ${result.stats.scheduledCount} matches scheduled`);
      }
      return result;
    } catch (error) {
      notificationStore.showToast(
        'error',
        error instanceof Error && error.message
          ? error.message
          : params.isReflowContext
            ? 'Failed to re-schedule matches'
            : 'Failed to schedule matches'
      );
      throw error;
    } finally {
      isRunning.value = false;
    }
  }

  /** Publishes the draft of the given categories (POST /schedule/publish). */
  async function publish(categoryIds: string[]): Promise<{ publishedCount: number }> {
    isPublishing.value = true;
    try {
      const result = await scheduleStore.publishSchedule(tournamentId, categoryIds, lastScheduleVersion);
      notificationStore.showToast('success', `Schedule published for ${result.publishedCount} matches.`);
      return result;
    } catch (error) {
      const reason = error instanceof Error && error.message ? ` ${error.message}` : '';
      notificationStore.showToast('error', `Schedule not published.${reason}`);
      throw error;
    } finally {
      isPublishing.value = false;
    }
  }

  return {
    /** Computed schedule targets for ALL provided categories. */
    scheduleTargets,
    /** True while run() is executing. */
    isRunning,
    /** True while publish() is executing. */
    isPublishing,
    /** Result of the last successful run(). */
    lastResult,
    /** True when lastResult contains at least one scheduled match. */
    hasDraft,
    /** Execute the full schedule flow. */
    run,
    /** Publish the draft schedule. */
    publish,
  };
}

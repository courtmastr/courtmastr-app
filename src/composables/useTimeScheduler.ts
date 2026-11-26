/**
 * Time-First Scheduler for CourtMastr
 *
 * Assigns plannedStartAt / plannedEndAt to every match without requiring
 * court assignments.  Court assignment can happen later (manual or auto).
 *
 * Key concepts
 * ─────────────
 * concurrency  = number of simultaneous matches (defaults to active court count).
 *                Modelled as N "virtual slots", each with its own next-available time.
 * bufferMinutes = gap added after a match ends before the same virtual slot is reused.
 * lockedTime   = if true on a match_scores doc, the scheduler skips that match.
 *
 * The pure algorithm (computeEpochs, scheduleTimes) lives in @courtmastr/domain
 * (ADR-001 E4); this module keeps the Firestore save/publish helpers.
 */

import { ref } from 'vue';
import {
  db,
  collection,
  doc,
  getDocs,
  writeBatch,
  Timestamp,
  serverTimestamp,
} from '@/services/firebase';

import {
  SCHEDULE_STATUS,
  computeEpochs,
  scheduleTimes,
  type SchedulableMatch,
  type TimeScheduleConfig,
  type TimeScheduleResult,
} from '@courtmastr/domain';

// ============================================================
// Public Types
// ============================================================

export interface TimedScheduleScope {
  categoryId: string;
  levelId?: string;
}

// ============================================================
// Firestore helpers
// ============================================================

function getMatchScoresPath(
  tournamentId: string,
  categoryId: string,
  levelId?: string
): string {
  return levelId
    ? `tournaments/${tournamentId}/categories/${categoryId}/levels/${levelId}/match_scores`
    : `tournaments/${tournamentId}/categories/${categoryId}/match_scores`;
}

function hasScheduleMetadata(data: Record<string, unknown>): boolean {
  return (
    data.plannedStartAt != null
    || data.plannedEndAt != null
    || data.scheduledTime != null
    || data.scheduleStatus != null
    || data.scheduleVersion != null
    || data.publishedAt != null
    || data.publishedBy != null
  );
}

export async function clearTimedScheduleScopes(
  tournamentId: string,
  targets: TimedScheduleScope[]
): Promise<{ clearedCount: number }> {
  if (targets.length === 0) {
    return { clearedCount: 0 };
  }

  const batch = writeBatch(db);
  let clearedCount = 0;

  for (const target of targets) {
    const matchScoresPath = getMatchScoresPath(tournamentId, target.categoryId, target.levelId);
    const snap = await getDocs(collection(db, matchScoresPath));

    for (const scoreDoc of snap.docs) {
      const data = scoreDoc.data() as Record<string, unknown>;
      if (!hasScheduleMetadata(data)) continue;

      batch.update(scoreDoc.ref, {
        plannedStartAt: null,
        plannedEndAt: null,
        scheduledTime: null,
        scheduleStatus: null,
        scheduleVersion: null,
        publishedAt: null,
        publishedBy: null,
        updatedAt: serverTimestamp(),
      });
      clearedCount++;
    }
  }

  if (clearedCount > 0) {
    await batch.commit();
  }

  return { clearedCount };
}

/**
 * Persist a planned schedule to match_scores (batch write).
 * Does NOT touch courtId or scheduledTime (live-ops layer).
 * Skips matches whose match_scores doc already has lockedTime === true.
 */
export async function saveTimedSchedule(
  tournamentId: string,
  categoryId: string,
  result: TimeScheduleResult,
  levelId?: string,
  lockedMatchIds: Set<string> = new Set()
): Promise<void> {
  if (result.planned.length === 0) return;

  const matchScoresPath = getMatchScoresPath(tournamentId, categoryId, levelId);
  const batch = writeBatch(db);

  for (const slot of result.planned) {
    if (lockedMatchIds.has(slot.matchId)) continue;
    const scoreRef = doc(db, matchScoresPath, slot.matchId);
    batch.set(
      scoreRef,
      {
        plannedStartAt: Timestamp.fromDate(slot.plannedStartAt),
        plannedEndAt: Timestamp.fromDate(slot.plannedEndAt),
        scheduleVersion: result.scheduleVersion,
        scheduleStatus: SCHEDULE_STATUS.draft,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  }

  await batch.commit();
}

/**
 * Publish: flip scheduleStatus from 'draft' → 'published' for all match_scores
 * that have a plannedStartAt in the given categories.
 */
export async function publishSchedule(
  tournamentId: string,
  categoryIds: string[],
  publishedBy: string,
  levelId?: string,
  options: { force?: boolean } = {}
): Promise<{ publishedCount: number }> {
  let publishedCount = 0;
  const batch = writeBatch(db);
  const force = options.force === true;

  for (const categoryId of categoryIds) {
    const matchScoresPath = getMatchScoresPath(tournamentId, categoryId, levelId);
    const snap = await getDocs(collection(db, matchScoresPath));

    for (const d of snap.docs) {
      const data = d.data();
      if (data.plannedStartAt && (force || data.scheduleStatus !== SCHEDULE_STATUS.published)) {
        batch.update(d.ref, {
          scheduleStatus: SCHEDULE_STATUS.published,
          publishedAt: serverTimestamp(),
          publishedBy,
          updatedAt: serverTimestamp(),
        });
        publishedCount++;
      }
    }
  }

  await batch.commit();
  return { publishedCount };
}

/**
 * Unpublish: flip scheduleStatus from 'published' → 'draft' for match_scores
 * docs that currently expose a published schedule.
 */
export async function unpublishSchedule(
  tournamentId: string,
  categoryIds: string[],
  levelId?: string
): Promise<{ unpublishedCount: number }> {
  let unpublishedCount = 0;
  const batch = writeBatch(db);

  for (const categoryId of categoryIds) {
    const matchScoresPath = getMatchScoresPath(tournamentId, categoryId, levelId);
    const snap = await getDocs(collection(db, matchScoresPath));

    for (const d of snap.docs) {
      const data = d.data();
      if (data.plannedStartAt && (data.scheduleStatus === SCHEDULE_STATUS.published || data.publishedAt)) {
        batch.update(d.ref, {
          scheduleStatus: SCHEDULE_STATUS.draft,
          publishedAt: null,
          publishedBy: null,
          updatedAt: serverTimestamp(),
        });
        unpublishedCount++;
      }
    }
  }

  await batch.commit();
  return { unpublishedCount };
}

// ============================================================
// Vue composable
// ============================================================

export function useTimeScheduler() {
  const loading = ref(false);
  const error = ref<string | null>(null);

  /**
   * Run the time-first scheduler for a single category and persist results.
   * Returns locked match IDs so the caller can skip them.
   */
  async function scheduleCategory(
    tournamentId: string,
    categoryId: string,
    matches: SchedulableMatch[],
    config: TimeScheduleConfig,
    levelId?: string
  ): Promise<TimeScheduleResult> {
    loading.value = true;
    error.value = null;
    try {
      // Gather already-locked match IDs from match_scores
      const matchScoresPath = getMatchScoresPath(tournamentId, categoryId, levelId);
      const snap = await getDocs(collection(db, matchScoresPath));
      const lockedMatchIds = new Set<string>();
      for (const d of snap.docs) {
        if (d.data().lockedTime === true) lockedMatchIds.add(d.id);
      }

      // Mark locked matches in input so scheduleTimes skips them
      const markedMatches = matches.map(m =>
        lockedMatchIds.has(m.id) ? { ...m, lockedTime: true } : m
      );

      // Annotate matches with scheduling epochs so the scheduler fills all courts
      // from the start before advancing to the next round of matches.
      const epochedMatches = computeEpochs(markedMatches);

      const result = scheduleTimes(epochedMatches, config);
      await saveTimedSchedule(tournamentId, categoryId, result, levelId, lockedMatchIds);
      return result;
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Scheduling failed';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function publish(
    tournamentId: string,
    categoryIds: string[],
    publishedBy: string,
    levelId?: string,
    options: { force?: boolean } = {}
  ): Promise<{ publishedCount: number }> {
    loading.value = true;
    error.value = null;
    try {
      return await publishSchedule(tournamentId, categoryIds, publishedBy, levelId, options);
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Publish failed';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function unpublish(
    tournamentId: string,
    categoryIds: string[],
    levelId?: string
  ): Promise<{ unpublishedCount: number }> {
    loading.value = true;
    error.value = null;
    try {
      return await unpublishSchedule(tournamentId, categoryIds, levelId);
    } catch (err) {
      error.value = err instanceof Error ? err.message : 'Unpublish failed';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  return { loading, error, scheduleCategory, publish, unpublish };
}

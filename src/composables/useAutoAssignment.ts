// Auto assignment: puts the next published, queued match on each court that becomes available.
// Reads the courts and matches the stores keep live over the realtime channel; the server checks the blockers.
import { ref, watch, onUnmounted, type Ref } from 'vue';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { useCourtQueueStore } from '@/stores/courtQueue';
import { isApiError } from '@/services/api';
import type { Match } from '@/types';
import { logger } from '@/utils/logger';

export interface AutoAssignment {
  enabled: Ref<boolean>;
  paused: Ref<boolean>;
  processing: Ref<boolean>;
  lastAssignment: Ref<Date | null>;
  start: () => void;
  pause: () => void;
  resume: () => void;
  stop: () => void;
}

const isQueuedAndPublished = (m: Match): boolean =>
  m.status === 'scheduled' && !m.courtId && Boolean(m.plannedStartAt || m.scheduledTime) && (m.scheduleStatus === 'published' || Boolean(m.publishedAt));

const plannedMs = (m: Match): number => (m.plannedStartAt ?? m.scheduledTime)?.getTime() ?? Number.MAX_SAFE_INTEGER;

/** Blockers (rest time, player busy, court taken) come back as 409/422; the next candidate is tried. */
const isBlocker = (err: unknown): boolean => isApiError(err) && (err.status === 409 || err.status === 422);

export function useAutoAssignment(tournamentId: string): AutoAssignment {
  const matchStore = useMatchStore();
  const tournamentStore = useTournamentStore();
  const courtQueueStore = useCourtQueueStore();
  const enabled = ref(true);
  const paused = ref(false);
  const processing = ref(false);
  const lastAssignment = ref<Date | null>(null);
  let stopWatch: (() => void) | null = null;

  const candidates = (): Match[] =>
    matchStore.matches
      .filter(isQueuedAndPublished)
      .sort((a, b) => (a.queuePosition ?? Number.MAX_SAFE_INTEGER) - (b.queuePosition ?? Number.MAX_SAFE_INTEGER) || plannedMs(a) - plannedMs(b));

  const assignNextMatchToCourt = async (courtId: string): Promise<boolean> => {
    for (const candidate of candidates()) {
      try {
        await courtQueueStore.assignCourt(tournamentId, candidate.id, courtId, candidate.categoryId, candidate.levelId);
        lastAssignment.value = new Date();
        return true;
      } catch (error) {
        if (isBlocker(error)) continue;
        throw error;
      }
    }
    return false;
  };

  const fillAvailableCourts = async (): Promise<void> => {
    if (!enabled.value || paused.value || processing.value) return;
    processing.value = true;
    try {
      const available = tournamentStore.courts.filter((c) => c.status === 'available').map((c) => c.id);
      for (const courtId of available) {
        if (!enabled.value || paused.value) break;
        const assigned = await assignNextMatchToCourt(courtId);
        if (!assigned) break;
      }
    } catch (error) {
      logger.error('Error assigning match to court:', error);
    } finally {
      processing.value = false;
    }
  };

  const start = (): void => {
    if (stopWatch) return;
    stopWatch = watch(
      () => tournamentStore.courts.filter((c) => c.status === 'available').map((c) => c.id).join(','),
      () => void fillAvailableCourts(),
      { immediate: true },
    );
  };

  const pause = (): void => {
    paused.value = true;
  };

  const resume = (): void => {
    paused.value = false;
    void fillAvailableCourts();
  };

  const stop = (): void => {
    stopWatch?.();
    stopWatch = null;
  };

  onUnmounted(stop);

  return { enabled, paused, processing, lastAssignment, start, pause, resume, stop };
}

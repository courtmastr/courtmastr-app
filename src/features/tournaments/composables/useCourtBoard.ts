// Match Control's court board (slice 2, spec 02 section 4): the server's CourtBoard drives which match is on or
// called to each court and what blocks each waiting match. Scores come from the match store, which the realtime
// channel keeps live, so a point never reloads the board.
import { computed, onUnmounted, watch, type ComputedRef, type Ref } from 'vue';
import { useCourtQueueStore, CourtChangedError } from '@/stores/courtQueue';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { isApiError, type Schema } from '@/services/api';
import { mapCourt, mapMatch } from '@/services/apiMappers';
import { getRealtimeClient, tournamentChannel, type RealtimeEvent } from '@/services/realtime';
import { blockerText, blockersOfProblem, hasHardBlocker, onlySoftBlockers, type AssignmentBlocker } from '@/features/tournaments/utils/blockerText';
import type { Court, Match } from '@/types';
import { logger } from '@/utils/logger';

/** Debounce of board reloads after realtime court or match changes. */
export const BOARD_RELOAD_DEBOUNCE_MS = 150;

export interface CourtBoardEntry {
  court: Court;
  currentMatch: Match | null;
  onDeckMatch: Match | null;
  calledAt: Date | null;
}

export interface WaitingEntry {
  match: Match;
  blockers: AssignmentBlocker[];
  /** A blocker nobody may lift: no call, no assign. */
  hardBlocked: boolean;
  /** Only rest or check-in blockers: an organizer may override with a reason. */
  overridable: boolean;
}

export interface MappedBoard {
  courts: CourtBoardEntry[];
  waiting: WaitingEntry[];
}

type LiveMatch = (matchId: string) => Match | undefined;

const toDate = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * Board to cards and queue rows. Which match sits on or is called to which court comes from the board; the match
 * itself comes from the store when the store's copy is as new or newer (live scores between board reloads).
 */
export const mapBoard = (board: Schema<'CourtBoard'> | null, live: LiveMatch = () => undefined): MappedBoard => {
  if (!board) return { courts: [], waiting: [] };
  const pick = (m: Schema<'Match'> | null | undefined): Match | null => {
    if (!m) return null;
    const mapped = mapMatch(m);
    const held = live(m.id);
    if (!held || (held.version ?? 0) < (mapped.version ?? 0)) return mapped;
    // Same or newer copy in the store (live score, names): keep it, with the board's names when the store lacks them.
    return { ...held, participant1Name: held.participant1Name ?? mapped.participant1Name, participant2Name: held.participant2Name ?? mapped.participant2Name };
  };
  return {
    courts: board.courts.map((entry) => ({
      court: mapCourt(entry.court),
      currentMatch: pick(entry.currentMatch),
      onDeckMatch: pick(entry.onDeckMatch),
      calledAt: toDate(entry.calledAt),
    })),
    waiting: board.waiting.map((w) => ({
      match: pick(w.match) as Match,
      blockers: [...w.blockers],
      hardBlocked: hasHardBlocker(w.blockers),
      overridable: onlySoftBlockers(w.blockers),
    })),
  };
};

/**
 * Free and in-use courts as the court cards show them (QA-05): with the board loaded a court is free only when it is
 * available with no match on it or called to it, so the summary chips, the assign picker and auto-assign agree with
 * the cards instead of the court store, which can lag after a score. Maintenance courts are neither.
 */
export const floorCourts = (entries: readonly CourtBoardEntry[]): { free: Court[]; inUse: Court[] } => {
  const free: Court[] = [];
  const inUse: Court[] = [];
  for (const { court, currentMatch, onDeckMatch } of entries) {
    if (court.status === 'maintenance') continue;
    if ((court.status === 'available' || !court.status) && !currentMatch && !onDeckMatch) free.push(court);
    else inUse.push(court);
  }
  return { free, inUse };
};

/** What the board cares about in a match: where it is and whether it waits. */
export interface MatchPlacement {
  status: string;
  courtId: string | null;
  calledCourtId: string | null;
}

const placementOf = (m: Schema<'Match'>): MatchPlacement => ({ status: m.status, courtId: m.courtId ?? null, calledCourtId: m.calledCourtId ?? null });
const samePlacement = (a: MatchPlacement, b: MatchPlacement): boolean => a.status === b.status && a.courtId === b.courtId && a.calledCourtId === b.calledCourtId;
const QUEUED = new Set(['ready', 'scheduled']);

/**
 * True when realtime events change what the board shows. Any court change reloads. A match on the board reloads when
 * its status, court or call changes. A match not on the board reloads only when it enters scope: it starts waiting
 * (status turns ready or scheduled), or gains a court or a call. Score-only updates never reload. `seen` holds the
 * last placement of matches the board does not show, so repeated points on them compare with the previous copy;
 * it is updated in place.
 */
export const eventsChangeBoard = (
  events: readonly RealtimeEvent[],
  board: Schema<'CourtBoard'> | null,
  seen: Map<string, MatchPlacement> = new Map(),
): boolean => {
  const shown = new Map<string, MatchPlacement>();
  for (const c of board?.courts ?? []) {
    if (c.currentMatch) shown.set(c.currentMatch.id, placementOf(c.currentMatch));
    if (c.onDeckMatch) shown.set(c.onDeckMatch.id, placementOf(c.onDeckMatch));
  }
  for (const w of board?.waiting ?? []) shown.set(w.match.id, placementOf(w.match));
  let changed = false;
  for (const event of events) {
    if (event.type === 'courtUpdated') {
      changed = true;
      continue;
    }
    if (event.type !== 'matchUpdated') continue;
    const after = placementOf(event.match);
    const onBoard = shown.get(event.match.id);
    if (onBoard) {
      if (!samePlacement(onBoard, after)) changed = true;
      continue;
    }
    const before = seen.get(event.match.id);
    seen.set(event.match.id, after);
    const startsWaiting = QUEUED.has(after.status) && before?.status !== after.status;
    const gainsCourt = after.courtId !== null && after.courtId !== (before?.courtId ?? null);
    const gainsCall = after.calledCourtId !== null && after.calledCourtId !== (before?.calledCourtId ?? null);
    if (startsWaiting || gainsCourt || gainsCall) changed = true;
  }
  return changed;
};

/** Readable text for a refused floor command: the blockers by name, the 412 and 403 cases, else the server message. */
export const floorErrorText = (error: unknown, fallback: string, timeZone?: string): string => {
  if (error instanceof CourtChangedError) return error.message;
  if (isApiError(error)) {
    if (error.status === 403) return 'Only an organizer can override this.';
    const blockers = blockersOfProblem(error.problem);
    if (blockers.length > 0) return blockers.map((b) => blockerText(b, timeZone)).join('. ');
    return error.message || fallback;
  }
  return error instanceof Error && error.message ? error.message : fallback;
};

export interface UseCourtBoard {
  courts: ComputedRef<CourtBoardEntry[]>;
  waiting: ComputedRef<WaitingEntry[]>;
  /** Courts that can take a call: open and nothing on deck. */
  callableCourts: ComputedRef<Court[]>;
  /** Waiting matches with no blocker (the Match Control tab badge). */
  readyCount: ComputedRef<number>;
  loaded: ComputedRef<boolean>;
  error: ComputedRef<string | null>;
  reloadSoon: () => void;
  reload: () => Promise<void>;
  /** Call to Court commands with readable toasts; each resolves true on success. */
  callMatch: (courtId: string, matchId: string, overrideReason?: string) => Promise<boolean>;
  replaceCall: (courtId: string, matchId: string) => Promise<boolean>;
  undoCall: (courtId: string, match: Match) => Promise<boolean>;
  startCalled: (courtId: string, match: Match) => Promise<boolean>;
  isBusy: (matchId: string) => boolean;
}

/**
 * Loads the board once `ready` is true (after the page's floor repair, PR 331 order: repair, board, auto-assign)
 * and reloads it, debounced, when a realtime court or match change alters it.
 */
export function useCourtBoard(tournamentId: Ref<string>, ready: Ref<boolean>, timeZone?: Ref<string | undefined>): UseCourtBoard {
  const courtQueue = useCourtQueueStore();
  const matchStore = useMatchStore();
  const notifications = useNotificationStore();

  const mapped = computed(() =>
    courtQueue.boardTournamentId === tournamentId.value ? mapBoard(courtQueue.board, (id) => matchStore.findMatch(id)) : { courts: [], waiting: [] },
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  const seen = new Map<string, MatchPlacement>();
  let unsubscribe: (() => void) | null = null;

  const reload = async (): Promise<void> => {
    if (!tournamentId.value) return;
    await courtQueue.loadBoard(tournamentId.value);
  };

  const reloadSoon = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void reload();
    }, BOARD_RELOAD_DEBOUNCE_MS);
  };

  const subscribe = (id: string): void => {
    unsubscribe?.();
    unsubscribe = getRealtimeClient().subscribe(tournamentChannel(id), {
      onEvents: (events) => {
        if (eventsChangeBoard(events, courtQueue.board, seen)) reloadSoon();
      },
      onResync: reloadSoon,
      onError: (code, detail) => logger.warn('Court board channel refused', { code, detail }),
    });
  };

  watch(
    [tournamentId, ready],
    ([id, isReady]) => {
      if (!id || !isReady) return;
      subscribe(id);
      void reload();
    },
    { immediate: true },
  );

  const courtName = (courtId: string): string => mapped.value.courts.find((c) => c.court.id === courtId)?.court.name ?? 'the court';

  const run = async (action: () => Promise<unknown>, success: string, fallback: string): Promise<boolean> => {
    try {
      await action();
      notifications.showToast('success', success);
      return true;
    } catch (err) {
      logger.error(`${fallback}:`, err);
      notifications.showToast(err instanceof CourtChangedError ? 'warning' : 'error', floorErrorText(err, fallback, timeZone?.value));
      return false;
    }
  };

  const callMatch = (courtId: string, matchId: string, overrideReason?: string): Promise<boolean> =>
    run(() => courtQueue.callToCourt(tournamentId.value, courtId, matchId, overrideReason), `Called to ${courtName(courtId)}`, 'Could not call the match');
  const replaceCall = (courtId: string, matchId: string): Promise<boolean> =>
    run(() => courtQueue.replaceCall(tournamentId.value, courtId, matchId), `Call to ${courtName(courtId)} replaced`, 'Could not replace the call');
  const undoCall = (courtId: string, match: Match): Promise<boolean> =>
    run(() => courtQueue.undoCall(tournamentId.value, courtId, match.id), `Call to ${courtName(courtId)} withdrawn`, 'Could not undo the call');
  const startCalled = (courtId: string, match: Match): Promise<boolean> =>
    run(() => courtQueue.startCalled(tournamentId.value, match.id, courtId), `Match started on ${courtName(courtId)}`, 'Could not start the match');

  onUnmounted(() => {
    if (timer) clearTimeout(timer);
    unsubscribe?.();
    unsubscribe = null;
  });

  return {
    courts: computed(() => mapped.value.courts),
    waiting: computed(() => mapped.value.waiting),
    callableCourts: computed(() => mapped.value.courts.filter((c) => !c.onDeckMatch && c.court.status !== 'maintenance').map((c) => c.court)),
    readyCount: computed(() => mapped.value.waiting.filter((w) => w.blockers.length === 0).length),
    loaded: computed(() => courtQueue.boardTournamentId === tournamentId.value && courtQueue.board !== null),
    error: computed(() => courtQueue.boardError),
    reloadSoon,
    reload,
    callMatch,
    replaceCall,
    undoCall,
    startCalled,
    isBusy: (matchId: string) => courtQueue.isBusy(matchId),
  };
}

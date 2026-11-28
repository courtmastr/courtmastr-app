// Match Store - the match read model over the API (E8, ARCH-06).
// Holds the tournament's matches and the match being scored, fed by REST reads and the RealtimeClient
// (`tournament/{id}` and `match/{tournamentId}/{matchId}` channels, ARCH-07). Commands live in their own stores:
// scoring (useScoringStore), court assignment / queue / schedule (useCourtQueueStore) and brackets
// (useBracketStore). Those stores hand every server answer back here through `applyServerMatch`.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { Match } from '@/types';
import { api, call, collectPages, servedFromSwCache, type Schema } from '@/services/api';
import { mapCourt, mapMatch } from '@/services/apiMappers';
import { getRealtimeClient, matchChannel, tournamentChannel, type RealtimeEvent } from '@/services/realtime';
import { authHeadersFor } from '@/stores/matchApiSupport';
import { useTournamentStore } from '@/stores/tournaments';
import { logger } from '@/utils/logger';

export { VolunteerSessionExpiredError } from '@/stores/matchApiSupport';

type ApiMatch = Schema<'Match'>;

interface MatchScope {
  readonly categoryId: string;
  readonly levelId?: string;
}

/** Optimistic display: the scoring store installs a function that lays queued taps over the server state. */
type MatchOverlay = (match: Match) => Match;

const RESYNC_MARGIN_MS = 5000;
// C-10: a fresh (cache-bypassing) match read gives up after this long, so a slow network never blocks scoring.
const FRESH_READ_TIMEOUT_MS = 5000;

const sortMatchesByRoundAndNumber = (list: Match[]): Match[] =>
  [...list].sort((a, b) => (a.round !== b.round ? a.round - b.round : a.matchNumber - b.matchNumber));

export const useMatchStore = defineStore('matches', () => {
  const matches = ref<Match[]>([]);
  const currentMatch = ref<Match | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);

  // Server copies (before the optimistic overlay), keyed by match id.
  const serverCopies = new Map<string, Match>();
  // C-10: ids whose server copy the service worker answered from its cache (possibly stale, see SW_CACHE_HEADER).
  const servedFromCache = new Set<string>();
  let overlay: MatchOverlay = (match) => match;

  // Live list subscription: one tournament channel, filtered to 'all' or a set of category/level scopes.
  let listTournamentId: string | null = null;
  let listScopes: MatchScope[] | 'all' = 'all';
  let listUnsubscribe: (() => void) | null = null;
  // Live single-match subscription.
  let currentUnsubscribe: (() => void) | null = null;
  let currentKey: { tournamentId: string; matchId: string } | null = null;

  // --- Getters ---

  const scheduledMatches = computed(() => matches.value.filter((m) => m.status === 'scheduled'));
  const readyMatches = computed(() => matches.value.filter((m) => m.status === 'ready'));
  const inProgressMatches = computed(() => matches.value.filter((m) => m.status === 'in_progress'));
  const completedMatches = computed(() => matches.value.filter((m) => m.status === 'completed'));

  const matchesByCategory = computed(() => {
    const grouped: Record<string, Match[]> = {};
    for (const match of matches.value) (grouped[match.categoryId] ??= []).push(match);
    return grouped;
  });

  const matchesByRound = computed(() => {
    const grouped: Record<number, Match[]> = {};
    for (const match of matches.value) (grouped[match.round] ??= []).push(match);
    return grouped;
  });

  // --- Merging server state ---

  const inListScope = (match: Match): boolean => {
    if (listScopes === 'all') return true;
    return listScopes.some((scope) => scope.categoryId === match.categoryId && (!scope.levelId || (match.levelId ?? null) === scope.levelId));
  };

  const isNewer = (incoming: Match, held: Match | undefined): boolean =>
    !held || held.version === undefined || incoming.version === undefined || incoming.version >= held.version;

  /** Takes one server match (REST answer or realtime push) into the list and the current match. */
  function applyServerMatch(apiMatch: ApiMatch | Match, options: { fromCache?: boolean } = {}): Match {
    const mapped = 'createdAt' in apiMatch && apiMatch.createdAt instanceof Date ? (apiMatch as Match) : mapMatch(apiMatch as ApiMatch);
    const held = serverCopies.get(mapped.id);
    if (!isNewer(mapped, held)) return overlay(held as Match);
    // Command answers and realtime pushes carry no participant names (only the match reads do): keep the ones held
    // for the same participants, or a PIN scorer's names would turn into "TBD" on the first point.
    const incoming: Match = {
      ...mapped,
      participant1Name: mapped.participant1Name ?? (held?.participant1Id === mapped.participant1Id ? held?.participant1Name : undefined),
      participant2Name: mapped.participant2Name ?? (held?.participant2Id === mapped.participant2Id ? held?.participant2Name : undefined),
    };
    serverCopies.set(incoming.id, incoming);
    if (options.fromCache) servedFromCache.add(incoming.id);
    else servedFromCache.delete(incoming.id);
    if (typeof incoming.version === 'number') getRealtimeClient().noteVersion(incoming.id, incoming.version);
    const shown = overlay(incoming);

    const index = matches.value.findIndex((m) => m.id === incoming.id);
    if (index >= 0) {
      const next = [...matches.value];
      next[index] = shown;
      matches.value = next;
    } else if (listTournamentId === incoming.tournamentId && inListScope(incoming)) {
      matches.value = sortMatchesByRoundAndNumber([...matches.value, shown]);
    }
    if (currentMatch.value?.id === incoming.id) currentMatch.value = shown;
    return shown;
  }

  /** Re-renders a match after its queued taps changed (the scoring store calls this). */
  function refreshOverlay(matchId: string): void {
    const server = serverCopies.get(matchId);
    if (!server) return;
    const shown = overlay(server);
    const index = matches.value.findIndex((m) => m.id === matchId);
    if (index >= 0) {
      const next = [...matches.value];
      next[index] = shown;
      matches.value = next;
    }
    if (currentMatch.value?.id === matchId) currentMatch.value = shown;
  }

  function setOverlay(next: MatchOverlay | null): void {
    overlay = next ?? ((match) => match);
  }

  /** The server copy of a match (without queued taps), if loaded. */
  function serverMatch(matchId: string): Match | undefined {
    return serverCopies.get(matchId);
  }

  /** C-10: true when the held server copy came from the service worker's cache, not the network. */
  function isServedFromCache(matchId: string): boolean {
    return servedFromCache.has(matchId);
  }

  const replaceList = (fetched: Match[], scope: MatchScope | null): void => {
    for (const match of fetched) {
      const held = serverCopies.get(match.id);
      if (isNewer(match, held)) {
        serverCopies.set(match.id, match);
        servedFromCache.delete(match.id);
      }
      if (typeof match.version === 'number') getRealtimeClient().noteVersion(match.id, match.version);
    }
    const shown = fetched.map((m) => overlay(serverCopies.get(m.id) ?? m));
    if (!scope) {
      matches.value = sortMatchesByRoundAndNumber(shown);
      return;
    }
    const others = matches.value.filter((m) => {
      if (m.categoryId !== scope.categoryId) return true;
      if (scope.levelId) return (m.levelId ?? null) !== scope.levelId;
      return false;
    });
    matches.value = sortMatchesByRoundAndNumber([...others, ...shown]);
  };

  // --- Reads ---

  async function listAll(tournamentId: string, query: { categoryId?: string; levelId?: string; updatedSince?: string }): Promise<Match[]> {
    const headers = authHeadersFor(tournamentId);
    const items = await collectPages<ApiMatch>((cursor) =>
      call(
        api.GET('/tournaments/{tournamentId}/matches', {
          params: { path: { tournamentId }, query: { ...query, cursor, limit: 100 } },
          headers,
        }),
        { toast: 'Failed to load matches' },
      ),
    );
    return items.map(mapMatch);
  }

  async function fetchMatches(tournamentId: string, categoryId?: string, levelId?: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      if (levelId && !categoryId) throw new Error('categoryId is required when levelId is provided');
      const fetched = await listAll(tournamentId, { categoryId, levelId });
      replaceList(fetched, categoryId ? { categoryId, levelId } : null);
    } catch (err) {
      logger.error('Error fetching matches:', err);
      error.value = 'Failed to load matches';
    } finally {
      loading.value = false;
    }
  }

  // `setCurrent: false` refreshes the match without making it the current match (a background refresh for a match
  // other than the one on screen must not replace it).
  // C-10: `fresh: true` reads past the service worker's cache (`cache: 'no-store'`, which the `scorer-match` rule never
  // answers from its cache) and gives up after FRESH_READ_TIMEOUT_MS. It stays quiet on failure: the caller goes on
  // with the copy it holds.
  async function fetchMatch(
    tournamentId: string,
    matchId: string,
    _categoryId?: string,
    _levelId?: string,
    options: { setCurrent?: boolean; fresh?: boolean } = {},
  ): Promise<void> {
    const fresh = options.fresh === true;
    const abort = fresh ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), FRESH_READ_TIMEOUT_MS) : undefined;
    let fromCache = false;
    loading.value = true;
    error.value = null;
    try {
      const fetched = await call(
        api.GET('/tournaments/{tournamentId}/matches/{matchId}', {
          params: { path: { tournamentId, matchId } },
          headers: authHeadersFor(tournamentId),
          ...(abort ? { cache: 'no-store' as const, signal: abort.signal } : {}),
        }),
        {
          toast: fresh ? false : 'Failed to load match',
          quietStatuses: fresh ? [0] : undefined,
          onResponse: (response) => {
            fromCache = servedFromSwCache(response);
          },
        },
      );
      const shown = applyServerMatch(fetched, { fromCache });
      if (options.setCurrent !== false) currentMatch.value = shown;
    } catch (err) {
      if (fresh) {
        logger.warn('Fresh match read failed; keeping the held copy', { matchId, err });
        return;
      }
      logger.error('Error fetching match:', err);
      error.value = 'Failed to load match';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      loading.value = false;
    }
  }

  /** Delta sync after a reconnect or a server resync hint: everything changed since the newest match held. */
  async function resyncList(tournamentId: string): Promise<void> {
    if (listTournamentId !== tournamentId) return;
    const newest = matches.value.reduce((max, m) => Math.max(max, m.updatedAt?.getTime?.() ?? 0), 0);
    if (newest === 0) {
      await refetchList(tournamentId);
      return;
    }
    try {
      const changed = await listAll(tournamentId, { updatedSince: new Date(newest - RESYNC_MARGIN_MS).toISOString() });
      changed.forEach((m) => applyServerMatch(m));
    } catch (err) {
      logger.error('Error resyncing matches:', err);
    }
  }

  async function refetchList(tournamentId: string): Promise<void> {
    if (listScopes === 'all') {
      await fetchMatches(tournamentId);
      return;
    }
    for (const scope of listScopes) await fetchMatches(tournamentId, scope.categoryId, scope.levelId);
  }

  /** Court changes ride the same tournament channel; the tournament store holds the courts. */
  const applyCourt = (court: Schema<'Court'>): void => {
    const tournamentStore = useTournamentStore();
    const mapped = mapCourt(court);
    const index = tournamentStore.courts.findIndex((c) => c.id === mapped.id);
    if (index >= 0) tournamentStore.courts.splice(index, 1, mapped);
  };

  const onListEvents = (events: readonly RealtimeEvent[]): void => {
    for (const event of events) {
      if (event.type === 'matchUpdated') applyServerMatch(event.match);
      else if (event.type === 'courtUpdated') applyCourt(event.court);
    }
  };

  const ensureListChannel = (tournamentId: string): void => {
    if (listUnsubscribe && listTournamentId === tournamentId) return;
    listUnsubscribe?.();
    listTournamentId = tournamentId;
    listUnsubscribe = getRealtimeClient().subscribe(tournamentChannel(tournamentId), {
      onEvents: onListEvents,
      onResync: () => void resyncList(tournamentId),
      onError: (code, detail) => logger.warn('Realtime channel refused', { code, detail }),
    });
  };

  // --- Live subscriptions ---

  /** Live matches of one category (or level), or of the whole tournament when no category is given. */
  function subscribeMatches(tournamentId: string, categoryId?: string, levelId?: string): void {
    stopList();
    listScopes = categoryId ? [{ categoryId, levelId }] : 'all';
    matches.value = [];
    ensureListChannel(tournamentId);
    void fetchMatches(tournamentId, categoryId, levelId);
  }

  /** Live matches of every category and level of the tournament (one `tournament/{id}` channel). */
  function subscribeAllMatches(tournamentId: string): void {
    subscribeMatches(tournamentId);
  }

  /** Adds one category to the live list (match control filters by category). */
  function subscribeCategoryMatches(tournamentId: string, categoryId: string): void {
    if (listTournamentId !== tournamentId) {
      stopList();
      listScopes = [];
      matches.value = [];
    }
    if (listScopes === 'all') return;
    if (listScopes.some((s) => s.categoryId === categoryId && !s.levelId)) return;
    listScopes = [...listScopes, { categoryId }];
    ensureListChannel(tournamentId);
    void fetchMatches(tournamentId, categoryId);
  }

  function unsubscribeCategoryMatches(categoryId: string): void {
    if (listScopes === 'all') return;
    listScopes = listScopes.filter((s) => s.categoryId !== categoryId);
    matches.value = matches.value.filter((m) => m.categoryId !== categoryId);
    if (listScopes.length === 0) stopList();
  }

  /** Live single match (scoring screens, score bug overlay). */
  function subscribeMatch(tournamentId: string, matchId: string, categoryId?: string, levelId?: string): void {
    if (currentKey?.tournamentId === tournamentId && currentKey.matchId === matchId && currentUnsubscribe) return;
    stopCurrent();
    currentKey = { tournamentId, matchId };
    currentUnsubscribe = getRealtimeClient().subscribe(matchChannel(tournamentId, matchId), {
      onEvents: (events) => {
        for (const event of events) {
          if (event.type === 'matchUpdated' && event.matchId === matchId) {
            const shown = applyServerMatch(event.match);
            if (currentKey?.matchId === matchId) currentMatch.value = shown;
          }
        }
      },
      onResync: () => void fetchMatch(tournamentId, matchId, categoryId, levelId),
      onError: (code, detail) => logger.warn('Realtime match channel refused', { code, detail }),
    });
    void fetchMatch(tournamentId, matchId, categoryId, levelId);
  }

  function stopList(): void {
    listUnsubscribe?.();
    listUnsubscribe = null;
    listTournamentId = null;
    listScopes = 'all';
  }

  function stopCurrent(): void {
    currentUnsubscribe?.();
    currentUnsubscribe = null;
    currentKey = null;
  }

  function unsubscribeAll(): void {
    stopList();
    stopCurrent();
  }

  function cleanup(): void {
    unsubscribeAll();
    matches.value = [];
    currentMatch.value = null;
    serverCopies.clear();
    servedFromCache.clear();
  }

  function clearCurrentMatch(): void {
    stopCurrent();
    currentMatch.value = null;
  }

  /** A loaded match by id (current match first), without a network call. */
  function findMatch(matchId: string): Match | undefined {
    if (currentMatch.value?.id === matchId) return currentMatch.value;
    return matches.value.find((m) => m.id === matchId);
  }

  return {
    matches,
    currentMatch,
    loading,
    error,
    scheduledMatches,
    readyMatches,
    inProgressMatches,
    completedMatches,
    matchesByCategory,
    matchesByRound,
    listAll,
    fetchMatches,
    fetchMatch,
    subscribeMatches,
    subscribeAllMatches,
    subscribeCategoryMatches,
    unsubscribeCategoryMatches,
    subscribeMatch,
    unsubscribeAll,
    cleanup,
    clearCurrentMatch,
    applyServerMatch,
    refreshOverlay,
    setOverlay,
    serverMatch,
    isServedFromCache,
    findMatch,
  };
});

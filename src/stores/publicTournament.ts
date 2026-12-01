// Public Tournament Store — everything a public page shows, from the static read models (ADR-001 4.1, 4.5).
//
// A view opens the store with a slug, or with a legacy tournamentId (resolved through the alias object), then
// tracks the read models it needs. Each tracked model is polled at its CDN max-age with If-None-Match, so an
// unchanged object costs a 304 and no work. Polling pauses while the tab is hidden and catches up when it is
// shown again. With VITE_PUBLIC_WS_ENABLED, on a tournament with live scores or on a venue display (`#dk=` key in the
// URL), the store also takes a public live ticket and patches each pushed match into every model it holds (spec 01
// section 6.2): no refetch per event, and a later poll never rolls a pushed score back.
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { RealtimeClient, tournamentChannel, type RealtimeEvent } from '@courtmastr/api-client';
import {
  createPublicLiveTicket,
  fetchPublicAnnouncements,
  fetchPublicBracket,
  fetchPublicChampions,
  fetchPublicCourts,
  fetchPublicLive,
  fetchPublicMatch,
  fetchPublicParticipantSchedule,
  fetchPublicParticipants,
  fetchPublicSchedule,
  fetchPublicSnapshot,
  fetchPublicStandings,
  fetchPublicTournament,
  looksLikeSlug,
  resolveSlugForTournamentId,
  type PublicAnnouncement,
  type PublicBracket,
  type PublicChampions,
  type PublicCourtBoard,
  type PublicMatch,
  type PublicParticipantPage,
  type PublicParticipantSchedule,
  type PublicSchedule,
  type PublicStandings,
  type PublicTournament,
  type PublicTournamentSnapshot,
  type ReadModelResult,
} from '@/services/publicReadModels';
import { ApiError } from '@/services/api';
import { mapPublicTournament } from '@/services/apiMappers';
import { carriesMatches, copyVersionIn, isPublicMatch, mergeLive, patchAll, patchCourtEvent, type LiveModels } from '@/stores/publicLivePatch';
import type { Tournament } from '@/types';
import { logger } from '@/utils/logger';

export type PublicCourt = PublicCourtBoard['courts'][number];
export type PublicParticipant = PublicParticipantPage['items'][number];

/** A read model a view can track: the fixed ones by name, the scoped ones with their ids. */
export type PublicResource =
  | 'schedule'
  | 'live'
  | 'courts'
  | 'participants'
  | 'champions'
  | 'announcements'
  | 'snapshot'
  | { readonly kind: 'bracket' | 'standings'; readonly categoryId: string; readonly levelId?: string | null }
  | { readonly kind: 'match'; readonly matchId: string }
  | { readonly kind: 'participant'; readonly registrationId: string };

/** Poll intervals: the CDN max-age of each object (READ_MODEL_ROUTES), so a poll never outruns the cache. */
const INTERVAL_MS = {
  tournament: 30_000,
  schedule: 15_000,
  live: 2_000,
  courts: 2_000,
  participants: 60_000,
  champions: 60_000,
  announcements: 30_000,
  snapshot: 30_000,
  bracket: 15_000,
  standings: 15_000,
  match: 3_000,
  participant: 15_000,
} as const;

export const PUBLIC_WS_ENABLED: boolean = String(import.meta.env.VITE_PUBLIC_WS_ENABLED ?? '').toLowerCase() === 'true';

/** A pushed match outlives the polls that do not have it yet for this long, then the poll wins again. */
export const LIVE_HOLD_MS = 10 * 60_000;
/** A reconnect asks the server to replay from this long before the last event it saw. */
const SINCE_SLACK_MS = 60_000;
/** Ticket retries after a failure: 30 s, 1 min, 2 min, then every 5 min. */
const TICKET_RETRY_MS = [30_000, 60_000, 120_000, 300_000] as const;
/** Codes that mean no ticket will come (the feature is off): polling only, no retry. */
const TICKET_FINAL_CODES = new Set(['LIVE_TICKETS_DISABLED', 'LIVE_SCORES_NOT_ENABLED']);
/** A tab hidden this long gives its live connection back; showing it again reconnects. */
export const HIDDEN_DISCONNECT_MS = 2 * 60_000;

/** The venue display key from the URL fragment (`#dk=cmdk1_…`): fragments never reach a server or a log. */
export const displayKeyFromHash = (hash: string): string | undefined => {
  const value = new URLSearchParams(hash.replace(/^#/, '')).get('dk');
  return value && value.startsWith('cmdk1_') ? value : undefined;
};

/**
 * Takes the display key out of the address bar so share links, recovery redirects and bug reports never copy it,
 * and keeps it in this tab's sessionStorage so a reload of the venue screen still connects.
 */
export const takeDisplayKey = (slugOrId: string): string | undefined => {
  if (typeof window === 'undefined') return undefined;
  const storageKey = `courtmastr:displayKey:${slugOrId}`;
  const fromHash = displayKeyFromHash(window.location.hash);
  if (fromHash) {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    try {
      window.sessionStorage.setItem(storageKey, fromHash);
    } catch (err) {
      logger.warn('Could not keep the display key for reloads:', err);
    }
    return fromHash;
  }
  try {
    return displayKeyFromHash(`#dk=${window.sessionStorage.getItem(storageKey) ?? ''}`);
  } catch (err) {
    logger.warn('Could not read the kept display key:', err);
    return undefined;
  }
};

/** `categoryId|levelId` key of a scoped (bracket, standings) model. */
export const scopeKey = (categoryId: string, levelId?: string | null): string => `${categoryId}|${levelId ?? ''}`;

const keyOf = (resource: PublicResource): string => {
  if (typeof resource === 'string') return resource;
  switch (resource.kind) {
    case 'bracket':
    case 'standings':
      return `${resource.kind}:${scopeKey(resource.categoryId, resource.levelId)}`;
    case 'match':
      return `match:${resource.matchId}`;
    case 'participant':
      return `participant:${resource.registrationId}`;
  }
};

interface Tracked {
  readonly resource: PublicResource | 'tournament';
  count: number;
  timer: ReturnType<typeof setInterval> | null;
  etag: string | null;
  inFlight: Promise<void> | null;
}

export const usePublicTournamentStore = defineStore('publicTournament', () => {
  // State
  const slug = ref<string | null>(null);
  const tournament = ref<PublicTournament | null>(null);
  const schedule = ref<PublicSchedule | null>(null);
  const liveMatches = ref<PublicMatch[]>([]);
  const courts = ref<PublicCourt[]>([]);
  const participants = ref<PublicParticipant[]>([]);
  const champions = ref<PublicChampions | null>(null);
  const announcements = ref<PublicAnnouncement[]>([]);
  const snapshot = ref<PublicTournamentSnapshot | null>(null);
  const snapshotMissing = ref(false);
  const brackets = ref<Record<string, PublicBracket>>({});
  const standings = ref<Record<string, PublicStandings>>({});
  const matches = ref<Record<string, PublicMatch>>({});
  const participantSchedules = ref<Record<string, PublicParticipantSchedule>>({});
  const loading = ref(false);
  const notFound = ref(false);
  const error = ref<string | null>(null);
  const lastUpdatedAt = ref<Date | null>(null);

  const tracked = new Map<string, Tracked>();
  let openToken = 0;
  let visibilityListener: (() => void) | null = null;
  let live: { client: RealtimeClient; unsubscribe: () => void } | null = null;
  /**
   * Matches pushed over the live connection, kept until a poll of every tracked model that carries matches has
   * returned that version or newer (LIVE_HOLD_MS at most). `pending` holds the keys of those models not yet caught up:
   * a copy the push itself patched in never counts, only what a poll fetched.
   */
  const liveById = new Map<string, { match: PublicMatch; at: number; pending: Set<string> }>();
  let lastEventAt: string | undefined;
  let ticketRetry: { timer: ReturnType<typeof setTimeout> | null; attempt: number } = { timer: null, attempt: 0 };
  let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  let pausedByHiding = false;
  let displayKey: string | undefined;

  // Getters
  const tournamentId = computed(() => tournament.value?.id ?? null);
  /** The tournament as the shared public shells and branding composables take it. */
  const tournamentModel = computed<Tournament | null>(() => (tournament.value ? mapPublicTournament(tournament.value) : null));
  const categories = computed(() => tournament.value?.categories ?? []);
  const scheduledMatches = computed(() => schedule.value?.items ?? []);
  const activeAnnouncements = computed(() => [...announcements.value].sort((a, b) => a.order - b.order));
  /**
   * Every public match the tracked models carry, one entry per id: the schedule first, then the courts' current and
   * next matches, the live list and the single-match models, so the freshest model wins.
   */
  const knownMatches = computed<PublicMatch[]>(() => {
    const byId = new Map<string, PublicMatch>();
    for (const m of schedule.value?.items ?? []) byId.set(m.id, m);
    for (const c of courts.value) {
      if (c.nextMatch) byId.set(c.nextMatch.id, c.nextMatch);
      if (c.currentMatch) byId.set(c.currentMatch.id, c.currentMatch);
    }
    for (const m of liveMatches.value) byId.set(m.id, m);
    for (const m of Object.values(matches.value)) byId.set(m.id, m);
    return [...byId.values()];
  });

  const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const apply = <T>(entry: Tracked, result: ReadModelResult<T>, onFresh: (data: T) => void, onMissing: () => void): void => {
    if (result.kind === 'unchanged') return;
    if (result.kind === 'missing') {
      entry.etag = null;
      onMissing();
      return;
    }
    entry.etag = result.etag;
    onFresh(result.data);
    if (liveById.size > 0) reapplyLive(entry.resource === 'tournament' ? null : keyOf(entry.resource));
    lastUpdatedAt.value = new Date();
  };

  const liveModels = (): LiveModels => ({
    schedule: schedule.value,
    liveMatches: liveMatches.value,
    courts: courts.value,
    matches: matches.value,
    participantSchedules: participantSchedules.value,
    brackets: brackets.value,
    snapshot: snapshot.value,
  });

  /** Assigns only the models a patch changed (a patch keeps the reference otherwise), so untouched views stay quiet. */
  const setLiveModels = (m: LiveModels): void => {
    if (m.schedule !== schedule.value) schedule.value = m.schedule;
    if (m.liveMatches !== liveMatches.value) liveMatches.value = [...m.liveMatches];
    if (m.courts !== courts.value) courts.value = [...m.courts];
    if (m.matches !== matches.value) matches.value = m.matches;
    if (m.participantSchedules !== participantSchedules.value) participantSchedules.value = m.participantSchedules;
    if (m.brackets !== brackets.value) brackets.value = m.brackets;
    if (m.snapshot !== snapshot.value) snapshot.value = m.snapshot;
  };

  /**
   * After a poll of the model behind `polledKey`: marks that model caught up for each held match it now holds at the
   * same or a newer version (or does not hold at all), drops held matches every model caught up with or that are too
   * old, then re-applies the rest so an older cached copy never rolls a pushed score back.
   */
  const reapplyLive = (polledKey: string | null): void => {
    const now = Date.now();
    const fresh = liveModels();
    for (const [id, held] of liveById) {
      if (polledKey && held.pending.has(polledKey)) {
        const copy = copyVersionIn(fresh, polledKey, id);
        if (copy === null || copy >= (held.match.version ?? -1)) held.pending.delete(polledKey);
      }
      // A model untracked since the push will never be polled again: it cannot hold the match back.
      for (const key of held.pending) if (!tracked.has(key)) held.pending.delete(key);
      if (now - held.at > LIVE_HOLD_MS || held.pending.size === 0) liveById.delete(id);
    }
    if (liveById.size > 0) setLiveModels(mergeLive(fresh, liveById));
  };

  const load = async (entry: Tracked, currentSlug: string): Promise<void> => {
    const resource = entry.resource;
    const etag = entry.etag;
    if (resource === 'tournament') {
      return apply(entry, await fetchPublicTournament(currentSlug, etag), (data) => {
        tournament.value = data;
        notFound.value = false;
      }, () => {
        tournament.value = null;
        notFound.value = true;
      });
    }
    if (typeof resource === 'string') {
      switch (resource) {
        case 'schedule':
          return apply(entry, await fetchPublicSchedule(currentSlug, etag), (data) => { schedule.value = data; }, () => { schedule.value = null; });
        case 'live':
          return apply(entry, await fetchPublicLive(currentSlug, etag), (data) => { liveMatches.value = data.items; }, () => { liveMatches.value = []; });
        case 'courts':
          return apply(entry, await fetchPublicCourts(currentSlug, etag), (data) => { courts.value = data.courts; }, () => { courts.value = []; });
        case 'participants':
          return apply(entry, await fetchPublicParticipants(currentSlug, etag), (data) => { participants.value = data.items; }, () => { participants.value = []; });
        case 'champions':
          return apply(entry, await fetchPublicChampions(currentSlug, etag), (data) => { champions.value = data; }, () => { champions.value = null; });
        case 'announcements':
          return apply(entry, await fetchPublicAnnouncements(currentSlug, etag), (data) => { announcements.value = data.items; }, () => { announcements.value = []; });
        case 'snapshot':
          return apply(entry, await fetchPublicSnapshot(currentSlug, etag), (data) => {
            snapshot.value = data;
            snapshotMissing.value = false;
          }, () => {
            snapshot.value = null;
            snapshotMissing.value = true;
          });
      }
    }
    switch (resource.kind) {
      case 'bracket': {
        const key = scopeKey(resource.categoryId, resource.levelId);
        return apply(entry, await fetchPublicBracket(currentSlug, resource.categoryId, resource.levelId, etag),
          (data) => { brackets.value = { ...brackets.value, [key]: data }; },
          () => { const { [key]: _gone, ...rest } = brackets.value; brackets.value = rest; });
      }
      case 'standings': {
        const key = scopeKey(resource.categoryId, resource.levelId);
        return apply(entry, await fetchPublicStandings(currentSlug, resource.categoryId, resource.levelId, etag),
          (data) => { standings.value = { ...standings.value, [key]: data }; },
          () => { const { [key]: _gone, ...rest } = standings.value; standings.value = rest; });
      }
      case 'match':
        return apply(entry, await fetchPublicMatch(currentSlug, resource.matchId, etag),
          (data) => { matches.value = { ...matches.value, [resource.matchId]: data }; },
          () => { const { [resource.matchId]: _gone, ...rest } = matches.value; matches.value = rest; });
      case 'participant':
        return apply(entry, await fetchPublicParticipantSchedule(currentSlug, resource.registrationId, etag),
          (data) => { participantSchedules.value = { ...participantSchedules.value, [resource.registrationId]: data }; },
          () => { const { [resource.registrationId]: _gone, ...rest } = participantSchedules.value; participantSchedules.value = rest; });
    }
  };

  /** One poll of a tracked model; a poll that is still running is joined, not repeated. */
  const poll = (entry: Tracked): Promise<void> => {
    const currentSlug = slug.value;
    if (!currentSlug) return Promise.resolve();
    if (entry.inFlight) return entry.inFlight;
    const token = openToken;
    entry.inFlight = load(entry, currentSlug)
      .catch((err: unknown) => {
        if (token !== openToken) return;
        logger.warn('Public read model refresh failed:', { resource: entry.resource, err });
        error.value = 'Live updates are delayed. Retrying.';
      })
      .finally(() => {
        entry.inFlight = null;
      });
    return entry.inFlight;
  };

  const intervalOf = (resource: PublicResource | 'tournament'): number =>
    INTERVAL_MS[typeof resource === 'string' ? resource : resource.kind];

  const startTimer = (entry: Tracked): void => {
    if (entry.timer || isHidden()) return;
    entry.timer = setInterval(() => void poll(entry), intervalOf(entry.resource));
  };

  const stopTimers = (): void => {
    tracked.forEach((entry) => {
      if (entry.timer) clearInterval(entry.timer);
      entry.timer = null;
    });
  };

  const onVisibility = (): void => {
    if (isHidden()) {
      stopTimers();
      if (live && !hiddenTimer) {
        hiddenTimer = setTimeout(() => {
          hiddenTimer = null;
          pausedByHiding = true;
          stopLiveTicket();
        }, HIDDEN_DISCONNECT_MS);
      }
      return;
    }
    if (hiddenTimer) clearTimeout(hiddenTimer);
    hiddenTimer = null;
    tracked.forEach((entry) => {
      void poll(entry);
      startTimer(entry);
    });
    if (pausedByHiding && slug.value && tournament.value) {
      pausedByHiding = false;
      startLiveTicket(slug.value, tournament.value.id);
    }
  };

  const addEntry = (key: string, resource: PublicResource | 'tournament'): Tracked => {
    const existing = tracked.get(key);
    if (existing) {
      existing.count += 1;
      return existing;
    }
    const entry: Tracked = { resource, count: 1, timer: null, etag: null, inFlight: null };
    tracked.set(key, entry);
    if (slug.value) {
      void poll(entry);
      startTimer(entry);
    }
    return entry;
  };

  /** Starts polling the given read models (reference counted: each track needs an untrack). */
  const track = (resources: readonly PublicResource[]): Promise<void> => {
    const entries = resources.map((resource) => addEntry(keyOf(resource), resource));
    return Promise.all(entries.map((entry) => entry.inFlight ?? Promise.resolve())).then(() => undefined);
  };

  /** Stops polling the given read models once no view tracks them. */
  const untrack = (resources: readonly PublicResource[]): void => {
    for (const resource of resources) {
      const key = keyOf(resource);
      const entry = tracked.get(key);
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count > 0) continue;
      if (entry.timer) clearInterval(entry.timer);
      tracked.delete(key);
    }
  };

  /** Refetches the given read models now (after a live-ticket event, or a user "refresh"). */
  const refresh = async (resources?: readonly PublicResource[]): Promise<void> => {
    const entries = resources ? resources.map((r) => tracked.get(keyOf(r))).filter((e): e is Tracked => Boolean(e)) : [...tracked.values()];
    await Promise.all(entries.map((entry) => poll(entry)));
  };

  const resetData = (): void => {
    tournament.value = null;
    schedule.value = null;
    liveMatches.value = [];
    courts.value = [];
    participants.value = [];
    champions.value = null;
    announcements.value = [];
    snapshot.value = null;
    snapshotMissing.value = false;
    brackets.value = {};
    standings.value = {};
    matches.value = {};
    participantSchedules.value = {};
    lastUpdatedAt.value = null;
    error.value = null;
    liveById.clear();
    lastEventAt = undefined;
  };

  const stopLiveTicket = (): void => {
    if (ticketRetry.timer) clearTimeout(ticketRetry.timer);
    ticketRetry = { timer: null, attempt: 0 };
    if (!live) return;
    live.unsubscribe();
    live.client.close();
    live = null;
  };

  /** Scoped models a standings event touches; the rest of the events patch in place. */
  const trackedOf = (pick: (r: PublicResource) => boolean): PublicResource[] =>
    [...tracked.values()].map((e) => e.resource).filter((r): r is PublicResource => r !== 'tournament' && pick(r));

  /** Applies a batch of pushed events: matches patch every model, courts and standings refetch their object. */
  const applyLiveEvents = (events: readonly RealtimeEvent[]): void => {
    let models = liveModels();
    let courtsChanged = false;
    const standingsScopes = new Set<string>();
    for (const event of events) {
      if (event.type === 'matchUpdated') {
        if (!isPublicMatch(event.match)) continue;
        liveById.set(event.match.id, { match: event.match, at: Date.now(), pending: new Set([...tracked.keys()].filter(carriesMatches)) });
        models = patchAll(models, event.match);
        if (event.sentAt) lastEventAt = event.sentAt;
      } else if (event.type === 'courtUpdated') {
        // The called match rides on the event (spec 02): patch in place, refetch only when it cannot be applied.
        const courts = patchCourtEvent(models.courts, event);
        if (courts) models = { ...models, courts };
        else courtsChanged = true;
      } else if (event.type === 'standingsUpdated') {
        standingsScopes.add(scopeKey(event.categoryId, event.levelId));
      }
    }
    setLiveModels(models);
    lastUpdatedAt.value = new Date();
    const refetch = [
      ...(courtsChanged ? (['courts'] as PublicResource[]) : []),
      ...trackedOf((r) => typeof r !== 'string' && r.kind === 'standings' && standingsScopes.has(scopeKey(r.categoryId, r.levelId))),
    ];
    if (refetch.length > 0) void refresh(refetch);
  };

  /** True when this page may hold a live connection: live scores on the tournament, or a venue display key. */
  const liveAllowed = (): boolean => PUBLIC_WS_ENABLED && typeof WebSocket !== 'undefined' && (tournament.value?.liveScores === true || Boolean(displayKey));

  const scheduleTicketRetry = (forSlug: string, forTournamentId: string): void => {
    const delay = TICKET_RETRY_MS[Math.min(ticketRetry.attempt, TICKET_RETRY_MS.length - 1)];
    ticketRetry.attempt += 1;
    ticketRetry.timer = setTimeout(() => {
      ticketRetry.timer = null;
      if (slug.value === forSlug && !live) startLiveTicket(forSlug, forTournamentId, ticketRetry.attempt);
    }, delay);
  };

  const startLiveTicket = (forSlug: string, forTournamentId: string, attempt = 0): void => {
    if (!liveAllowed() || live) return;
    ticketRetry.attempt = attempt;
    let ticket: { value: string; wsUrl: string; expiresAt: number } | null = null;
    const ensureTicket = async (): Promise<string | null> => {
      if (!ticket || ticket.expiresAt - Date.now() < 60_000) {
        const issued = await createPublicLiveTicket(forSlug, displayKey);
        ticket = { value: issued.ticket, wsUrl: issued.wsUrl, expiresAt: new Date(issued.expiresAt).getTime() };
      }
      return ticket.value;
    };
    void ensureTicket()
      .then(() => {
        if (slug.value !== forSlug || !ticket || live) return;
        ticketRetry.attempt = 0;
        const client = new RealtimeClient({
          url: () => ticket?.wsUrl ?? '',
          getToken: ensureTicket,
          coalesceMs: 50,
          logger: { warn: (message, details) => logger.warn(message, details) },
        });
        const unsubscribe = client.subscribe(tournamentChannel(forTournamentId), {
          onEvents: applyLiveEvents,
          // Too old or too many to replay: poll everything now.
          onResync: () => void refresh(),
          since: () => (lastEventAt ? new Date(Date.parse(lastEventAt) - SINCE_SLACK_MS).toISOString() : undefined),
        });
        live = { client, unsubscribe };
      })
      .catch((err: unknown) => {
        if (slug.value !== forSlug) return;
        if (err instanceof ApiError && err.code && TICKET_FINAL_CODES.has(err.code)) return;
        logger.warn('Public live ticket unavailable; polling and retrying:', err);
        scheduleTicketRetry(forSlug, forTournamentId);
      });
  };

  /**
   * Opens the store for a tournament: `slugOrId` is a slug, or a tournamentId from a legacy link. Resolves to
   * false when there is no public tournament (unknown, draft, cancelled or archived).
   */
  const open = async (slugOrId: string): Promise<boolean> => {
    if (tournament.value && (slugOrId === slug.value || slugOrId === tournament.value.id)) {
      if (typeof document !== 'undefined' && !visibilityListener) {
        visibilityListener = onVisibility;
        document.addEventListener('visibilitychange', visibilityListener);
      }
      if (!tracked.has('tournament')) addEntry('tournament', 'tournament');
      return true;
    }
    openToken += 1;
    const token = openToken;
    stopTimers();
    stopLiveTicket();
    resetData();
    displayKey = takeDisplayKey(slugOrId);
    slug.value = null;
    notFound.value = false;
    loading.value = true;
    try {
      // A slug is read as a slug (R-06): asking the id alias first made every /t/<slug> page log a 404 for
      // public/tid/<slug>.json. Only a value that is not a slug, or a slug-shaped value that names no tournament
      // (a lower-case legacy id), goes through the alias.
      const slugFirst = looksLikeSlug(slugOrId);
      const resolved = slugFirst ? slugOrId : ((await resolveSlugForTournamentId(slugOrId)) ?? slugOrId);
      if (token !== openToken) return false;
      slug.value = resolved;
      const header = tracked.get('tournament') ?? addEntry('tournament', 'tournament');
      await poll(header);
      if (token !== openToken) return false;
      if (!tournament.value && slugFirst) {
        const aliased = await resolveSlugForTournamentId(slugOrId);
        if (token !== openToken) return false;
        if (aliased && aliased !== slugOrId) {
          slug.value = aliased;
          header.etag = null;
          await poll(header);
          if (token !== openToken) return false;
        }
      }
      if (!tournament.value) {
        notFound.value = true;
        return false;
      }
      tracked.forEach((entry) => {
        if (entry !== header) entry.etag = null;
        void poll(entry);
        startTimer(entry);
      });
      if (typeof document !== 'undefined' && !visibilityListener) {
        visibilityListener = onVisibility;
        document.addEventListener('visibilitychange', visibilityListener);
      }
      startLiveTicket(resolved, tournament.value.id);
      return true;
    } catch (err) {
      logger.error('Error opening public tournament:', err);
      error.value = 'Failed to load the tournament. Check your connection and try again.';
      return false;
    } finally {
      if (token === openToken) loading.value = false;
    }
  };

  /** Stops every poll and the live ticket (the data stays until the next open). */
  const close = (): void => {
    stopTimers();
    stopLiveTicket();
    if (hiddenTimer) clearTimeout(hiddenTimer);
    hiddenTimer = null;
    pausedByHiding = false;
    tracked.clear();
    if (visibilityListener && typeof document !== 'undefined') document.removeEventListener('visibilitychange', visibilityListener);
    visibilityListener = null;
  };

  // Lookups for views
  const bracketFor = (categoryId: string, levelId?: string | null): PublicBracket | null => brackets.value[scopeKey(categoryId, levelId)] ?? null;
  const standingsFor = (categoryId: string, levelId?: string | null): PublicStandings | null => standings.value[scopeKey(categoryId, levelId)] ?? null;
  const participantName = (registrationId: string | null | undefined): string | null =>
    registrationId ? participants.value.find((p) => p.registrationId === registrationId)?.displayName ?? null : null;

  return {
    // State
    slug,
    tournament,
    schedule,
    liveMatches,
    courts,
    participants,
    champions,
    announcements,
    snapshot,
    snapshotMissing,
    brackets,
    standings,
    matches,
    participantSchedules,
    loading,
    notFound,
    error,
    lastUpdatedAt,
    // Getters
    tournamentId,
    tournamentModel,
    categories,
    scheduledMatches,
    activeAnnouncements,
    knownMatches,
    // Actions
    open,
    close,
    track,
    untrack,
    refresh,
    bracketFor,
    standingsFor,
    participantName,
  };
});

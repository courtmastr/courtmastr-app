// The broadcaster (DDB section 7): a DynamoDB Streams consumer. Per batch it coalesces to the latest image per item,
// builds one event per changed item and posts it to the live subscribers of the item's channels, in parallel with
// bounded concurrency. Staff and volunteer connections get the staff shapes (Match, Standings); public-ticket
// connections get the public projections only (PublicMatch, PublicStandings), never PII. A connection that is
// gone (410) is removed with its topic items. A connection whose credential has expired gets no event: it gets
// TOKEN_EXPIRED, a 4401 close and is removed (CP-126). A change that cannot be turned into an event (a poison
// item) is logged and returned in `failed`, without holding back the other changes of the batch (CP-128).
// Spec 01: public subscribers get events only on tournaments with live scores, or as an active venue display (cached
// 60 s); at most `publicFanoutCap` public subscribers per event and channel; a point event may use a projection index
// up to 30 s old (names), while standings and court events load it fresh.
import type { Schema } from '@courtmastr/api-types';
import {
  computeStandings,
  courtToApi,
  fromMatchStateItem,
  heldElsewhere,
  holderOf,
  LiveAccessCache,
  publicLiveAllowed,
  VenueRepository,
  venueIdOfPk,
  visibleHolderNames,
  type AppDeps,
  type AppLogger,
  type CourtRecord,
  type MatchStateRecord,
} from '@courtmastr/services-api';
import { indexSource, loadTournamentSource, toPublicMatch, toPublicStandings, withoutLeagueSessions, type ProjectionIndex, type TableChange } from '@courtmastr/services-projector';
import { publicMatchUpdated, staffMatchUpdated, type MatchReason } from './events';
import { matchChannel, tournamentChannel } from './auth';
import type { ConnectionStore, Subscriber } from './connections';
import { envelope, errorEnvelope, type EnvelopeType } from './envelope';
import { GoneConnection, POST_MAX_SOCKETS, type PostToConnection } from './post';

/** Item types the broadcaster reacts to (the Lambda event filter uses the same list). */
export const BROADCAST_TYPES: ReadonlySet<string> = new Set(['MatchState', 'Court', 'Ledger']);
/** Posts in flight at once: one per kept-alive socket, so a fan-out is one round, not waves (spec 01, 2 s gate). */
export const POST_CONCURRENCY = POST_MAX_SOCKETS;
/** Default public subscribers per event and channel (spec x-websocket limits.maxPublicFanoutPerEvent). */
export const PUBLIC_FANOUT_CAP = 1500;
/** How old a cached projection index a point event may use. */
export const INDEX_CACHE_MS = 30_000;

const itemKey = (change: TableChange): string => `${String(change.keys.PK)}|${String(change.keys.SK)}`;

/**
 * The latest change per item, in first-seen order, keeping the oldest old image of the run (so a burst of point
 * events becomes one event that still knows what changed since the last delivered state).
 */
export const coalesceChanges = (changes: readonly TableChange[]): TableChange[] => {
  const byItem = new Map<string, TableChange>();
  for (const change of changes) {
    const type = String((change.newImage ?? change.oldImage)?.type ?? '');
    if (!BROADCAST_TYPES.has(type)) continue;
    const key = itemKey(change);
    const previous = byItem.get(key);
    byItem.set(
      key,
      previous
        ? {
            // The first record's sequence number: a failure must make the stream retry from the earliest record.
            ...(previous.sequenceNumber ? { sequenceNumber: previous.sequenceNumber } : {}),
            ...(previous.createdAt ? { createdAt: previous.createdAt } : {}),
            keys: change.keys,
            ...(change.newImage ? { newImage: change.newImage } : {}),
            ...(previous.oldImage ? { oldImage: previous.oldImage } : {}),
          }
        : change,
    );
  }
  return [...byItem.values()];
};

export const reasonOf = (before: MatchStateRecord | null, after: MatchStateRecord): MatchReason => {
  if (!before) return 'other';
  if (after.status !== before.status) {
    if (after.status === 'in_progress' && before.status !== 'in_progress') return 'start';
    if (after.status === 'completed') return 'complete';
    if (after.status === 'walkover') return 'walkover';
    if (before.status === 'completed' || before.status === 'walkover') return 'reset';
  }
  if ((after.correctionCount ?? 0) > (before.correctionCount ?? 0)) return 'correction';
  if (JSON.stringify(after.scores) !== JSON.stringify(before.scores)) return 'point';
  if (after.courtId !== before.courtId) return 'court';
  if (after.plannedStartAt !== before.plannedStartAt || after.plannedCourtId !== before.plannedCourtId || after.scheduleStatus !== before.scheduleStatus) return 'schedule';
  return 'other';
};

const isFinalStatus = (status: string | undefined): boolean => status === 'completed' || status === 'walkover';

interface Outgoing {
  readonly tournamentId: string;
  readonly channels: string[];
  readonly type: EnvelopeType;
  /** Body for staff and volunteer connections. */
  readonly staff: unknown;
  /** Body for public-ticket connections; resolves to null when nothing public can be sent. */
  readonly publicBody: () => Promise<unknown>;
}

export interface BroadcastResult {
  readonly events: number;
  readonly sent: number;
  readonly gone: string[];
  /** Connections closed with 4401 because their credential expired. */
  readonly expired: string[];
  /** Posts that failed for another reason than a gone connection (logged one by one). */
  readonly postFailures: number;
  /** Changes that could not be turned into events (the stream handler reports them as batch item failures). */
  readonly failed: TableChange[];
}

export interface BroadcasterOptions {
  readonly deps: AppDeps;
  readonly store: ConnectionStore;
  readonly poster: PostToConnection;
  readonly logger?: AppLogger;
  /** Projection indexes shared by warm invocations (module scope in the Lambda). */
  readonly indexCache?: Map<string, { index: ProjectionIndex; loadedAtMs: number }>;
  /** Live-scores entitlement and active displays per tournament, shared by warm invocations. */
  readonly accessCache?: LiveAccessCache;
  /** Tournaments using each venue (slice 3), shared by warm invocations; entries live VENUE_USE_CACHE_MS. */
  readonly venueUseCache?: Map<string, { tournamentIds: string[]; loadedAtMs: number }>;
  readonly publicFanoutCap?: number;
}

const VENUE_USE_CACHE_MS = 30_000;

type IndexLoader = (tournamentId: string, fresh: boolean) => Promise<ProjectionIndex | null>;

const tournamentOf = (pk: string): string | null => /^TOURN#([A-Za-z0-9_-]{1,64})(?:#BRKT)?$/.exec(pk)?.[1] ?? null;

export class Broadcaster {
  private readonly venueUses: Map<string, { tournamentIds: string[]; loadedAtMs: number }>;

  constructor(private readonly options: BroadcasterOptions) {
    this.venueUses = options.venueUseCache ?? new Map();
  }

  /** A tournament-partition change belongs to its tournament; a venue court change to every tournament using the venue. */
  private async tournamentsOf(pk: string, nowMs: number): Promise<string[]> {
    const tournamentId = tournamentOf(pk);
    if (tournamentId) return [tournamentId];
    const venueId = venueIdOfPk(pk);
    if (!venueId) return [];
    const cached = this.venueUses.get(venueId);
    if (cached && nowMs - cached.loadedAtMs < VENUE_USE_CACHE_MS) return cached.tournamentIds;
    const tournamentIds = await new VenueRepository(this.options.deps.table).tournamentIds(venueId);
    this.venueUses.set(venueId, { tournamentIds, loadedAtMs: nowMs });
    return tournamentIds;
  }

  async handle(changes: readonly TableChange[]): Promise<BroadcastResult> {
    const startedMs = Date.now();
    const now = this.options.deps.clock.now();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const cache = this.options.indexCache;
    const loaded = new Map<string, Promise<ProjectionIndex | null>>();
    // One fresh load per tournament per batch; a point event may take a cached index up to INDEX_CACHE_MS old instead.
    const publicIndex: IndexLoader = (tournamentId, fresh) => {
      const cached = cache?.get(tournamentId);
      if (!fresh && cached && now.getTime() - cached.loadedAtMs < INDEX_CACHE_MS) return Promise.resolve(cached.index);
      let promise = loaded.get(tournamentId);
      if (!promise) {
        promise = loadTournamentSource(this.options.deps.table, tournamentId).then((s) => {
          // League session fixtures are staff-only (spec 05): the public index never holds them.
          const index = s ? indexSource(withoutLeagueSessions(s)) : null;
          if (index) cache?.set(tournamentId, { index, loadedAtMs: now.getTime() });
          return index;
        });
        loaded.set(tournamentId, promise);
      }
      return promise;
    };

    const outgoing: Outgoing[] = [];
    const failed: TableChange[] = [];
    for (const change of coalesceChanges(changes)) {
      try {
        await this.eventsOf(change, outgoing, publicIndex);
      } catch (err) {
        failed.push(change);
        this.options.logger?.error('broadcast event build failed; change skipped', { pk: String(change.keys.PK), sk: String(change.keys.SK), error: (err as Error).message });
      }
    }
    const buildMs = Date.now() - startedMs;
    const result = await this.deliver(outgoing, now, nowSeconds);
    const created = changes.map((c) => (c.createdAt ? Date.parse(c.createdAt) : NaN)).filter((t) => !Number.isNaN(t));
    this.options.logger?.info('broadcast batch', {
      // Which stream records fed this batch (item type and version only, no keys): tells a doubled broadcast per
      // score apart (two versions of one match) from a redelivered record (the same version twice).
      records: changes.length,
      items: changes.slice(0, 10).map((c) => `${String((c.newImage ?? c.oldImage)?.type ?? '')}@${String((c.newImage ?? c.oldImage)?.ver ?? '')}`),
      events: result.events,
      sent: result.sent,
      // Every planned post is sent, gone, expired or failed: a gap in `sent` is accounted for here.
      gone: result.gone.length,
      expired: result.expired.length,
      postFailures: result.postFailures,
      buildMs,
      postMs: Date.now() - startedMs - buildMs,
      ...(created.length > 0 ? { oldestRecordAgeMs: now.getTime() - Math.min(...created) } : {}),
    });
    return { ...result, failed };
  }

  private async eventsOf(change: TableChange, outgoing: Outgoing[], publicIndex: IndexLoader): Promise<void> {
    for (const tournamentId of await this.tournamentsOf(String(change.keys.PK), this.options.deps.clock.now().getTime())) {
      await this.eventsFor(tournamentId, change, outgoing, publicIndex);
    }
  }

  private async eventsFor(tournamentId: string, change: TableChange, outgoing: Outgoing[], publicIndex: IndexLoader): Promise<void> {
    const image = change.newImage;
    const type = String((image ?? change.oldImage)?.type);
    if (!image) {
      // A removed ledger is staff data too: public tickets are not told about it.
      const publicBody = async (): Promise<unknown> => (type === 'Ledger' ? null : { tournamentId, hint: 'changed' });
      outgoing.push({ tournamentId, channels: [tournamentChannel(tournamentId)], type: 'resync', staff: { tournamentId, hint: `${type} removed` }, publicBody });
      return;
    }
    if (type === 'MatchState') {
      const ms = fromMatchStateItem(image);
      const before = change.oldImage ? fromMatchStateItem(change.oldImage) : null;
      const reason = reasonOf(before, ms);
      const channels = [tournamentChannel(tournamentId), matchChannel(tournamentId, ms.apiMatchId)];
      outgoing.push({
        tournamentId,
        channels,
        type: 'matchUpdated',
        staff: staffMatchUpdated(tournamentId, ms, reason),
        publicBody: async () => {
          const index = await publicIndex(tournamentId, false);
          return index?.categories.has(ms.categoryId) ? publicMatchUpdated(index, tournamentId, ms, reason) : null;
        },
      });
      if (isFinalStatus(ms.status) && !isFinalStatus(before?.status)) outgoing.push(await this.standingsEvent(tournamentId, ms, publicIndex));
    } else if (type === 'Court') {
      const { PK: _pk, SK: _sk, type: _t, ...rest } = image;
      const court = rest as unknown as CourtRecord;
      // Another event's match on a shared venue court is never sent: the court shows in_use with heldBy instead.
      const publicMatchOf = async (ref: typeof court.currentMatch): Promise<Schema<'PublicMatch'> | null> => {
        if (!ref || (holderOf(ref, court) ?? tournamentId) !== tournamentId) return null;
        const index = await publicIndex(tournamentId, true);
        const ms = index?.source.matches.find((m) => m.apiMatchId === ref.matchId);
        return index && ms ? toPublicMatch(index, ms) : null;
      };
      const [current, onDeck] = await Promise.all([publicMatchOf(court.currentMatch), publicMatchOf(court.onDeck)]);
      // Another event's name is resolved now and only when it is published in the same org (else "In use").
      const holderNames = heldElsewhere(court, tournamentId) ? visibleHolderNames((await publicIndex(tournamentId, true))?.source.orgTournaments ?? []) : undefined;
      // Spec 02: the called match rides on the event, so a next-up board changes without a refetch.
      const body = {
        tournamentId,
        courtId: court.id,
        court: courtToApi(court, tournamentId, holderNames),
        currentMatch: current,
        onDeckMatch: onDeck,
        calledAt: onDeck ? (court.onDeck?.calledAt ?? null) : null,
      };
      // Partner IDs (INT-03) are staff data: public-ticket connections get the court without them.
      const { externalRefs: _refs, ...publicCourt } = body.court;
      outgoing.push({ tournamentId, channels: [tournamentChannel(tournamentId)], type: 'courtUpdated', staff: body, publicBody: async () => ({ ...body, court: publicCourt }) });
    } else if (type === 'Ledger') {
      // Spec 03: a venue-day plan changed. Staff and volunteers reload that day; public tickets never get it.
      const staff = { tournamentId, venueId: venueIdOfPk(String(change.keys.PK)), day: String(image.day), version: Number(image.ver) };
      outgoing.push({ tournamentId, channels: [tournamentChannel(tournamentId)], type: 'scheduleUpdated', staff, publicBody: async () => null });
    }
  }

  private async standingsEvent(tournamentId: string, ms: MatchStateRecord, publicIndex: IndexLoader): Promise<Outgoing> {
    const index = await publicIndex(tournamentId, true);
    const category = index?.categories.get(ms.categoryId);
    const levelId = ms.levelId ?? null;
    const computedAt = this.options.deps.clock.now().toISOString();
    const staffStandings =
      index && category
        ? {
            tournamentId,
            categoryId: ms.categoryId,
            levelId,
            phase: null,
            standings: computeStandings({ category, levelId, phase: null, matches: index.source.matches, registrations: index.source.registrations, players: index.players }).rows,
            computedAt,
          }
        : { tournamentId, categoryId: ms.categoryId, levelId, standings: [] };
    return {
      tournamentId,
      channels: [tournamentChannel(tournamentId)],
      type: 'standingsUpdated',
      staff: { tournamentId, categoryId: ms.categoryId, levelId, standings: staffStandings },
      publicBody: async () =>
        index && category ? { tournamentId, categoryId: ms.categoryId, levelId, standings: toPublicStandings(index, { category, levelId }, computedAt) } : null,
    };
  }

  private async deliver(outgoing: readonly Outgoing[], now: Date, nowSeconds: number): Promise<Omit<BroadcastResult, 'failed'>> {
    const subscribers = new Map<string, Promise<Subscriber[]>>();
    const subscribersOf = (channel: string): Promise<Subscriber[]> => {
      let promise = subscribers.get(channel);
      if (!promise) {
        promise = this.options.store.subscribers(channel, nowSeconds);
        subscribers.set(channel, promise);
      }
      return promise;
    };
    const posts: { connectionId: string; channel: string; data: string }[] = [];
    const expired = new Map<string, Set<string>>();
    const access = this.options.accessCache ?? new LiveAccessCache(this.options.deps);
    const cap = this.options.publicFanoutCap ?? PUBLIC_FANOUT_CAP;
    for (const event of outgoing) {
      let publicBody: unknown;
      let publicLoaded = false;
      for (const channel of event.channels) {
        let publicSent = 0;
        let publicCut = 0;
        for (const sub of await subscribersOf(channel)) {
          if (sub.credentialExpiresAtMs !== null && sub.credentialExpiresAtMs <= now.getTime()) {
            const seen = expired.get(sub.connectionId) ?? new Set<string>();
            expired.set(sub.connectionId, seen.add(channel));
            continue;
          }
          if (sub.kind === 'public') {
            if (!publicLiveAllowed(await access.get(event.tournamentId, now.getTime()), sub.displayId)) continue;
            // Venue displays are few and paid for by the organizer's screen: never cut by the viewer cap.
            if (sub.displayId === undefined && publicSent >= cap) {
              publicCut += 1;
              continue;
            }
            if (!publicLoaded) {
              publicLoaded = true;
              try {
                publicBody = await event.publicBody();
              } catch (err) {
                publicBody = null;
                this.options.logger?.error('public projection failed; public subscribers skipped', { type: event.type, error: (err as Error).message });
              }
            }
            if (publicBody !== null) {
              if (sub.displayId === undefined) publicSent += 1;
              posts.push({ connectionId: sub.connectionId, channel, data: JSON.stringify(envelope(event.type, now, { channel, data: publicBody })) });
            }
          } else {
            posts.push({ connectionId: sub.connectionId, channel, data: JSON.stringify(envelope(event.type, now, { channel, data: event.staff })) });
          }
        }
        if (publicCut > 0) this.options.logger?.warn('public fan-out cap reached; subscribers skipped', { channel, type: event.type, cap, skipped: publicCut });
      }
    }
    const gone = new Map<string, Set<string>>();
    const postedOn = new Map<string, Set<string>>();
    for (const { connectionId, channel } of posts) postedOn.set(connectionId, (postedOn.get(connectionId) ?? new Set<string>()).add(channel));
    let sent = 0;
    let failedPosts = 0;
    // A pool, not waves: a slow post holds one slot, never the whole next wave.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < posts.length) {
        const { connectionId, data } = posts[next];
        next += 1;
        if (gone.has(connectionId)) continue;
        try {
          await this.options.poster.post(connectionId, data);
          sent += 1;
        } catch (err) {
          if (err instanceof GoneConnection) gone.set(connectionId, postedOn.get(connectionId) ?? new Set<string>());
          else {
            failedPosts += 1;
            this.options.logger?.error('PostToConnection failed', { connectionId, error: (err as Error).message });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(POST_CONCURRENCY, posts.length) }, worker));
    for (const [connectionId, channels] of expired) {
      try {
        await this.options.poster.post(connectionId, JSON.stringify(errorEnvelope('TOKEN_EXPIRED', 'The token expired; reconnect with a fresh one.', now)));
        await this.options.poster.close(connectionId, 4401, 'token expired');
      } catch (err) {
        if (!(err instanceof GoneConnection)) this.options.logger?.error('closing an expired connection failed', { connectionId, error: (err as Error).message });
      }
      await this.options.store.remove(connectionId, [...channels]);
    }
    for (const [connectionId, channels] of gone) await this.options.store.remove(connectionId, [...channels]);
    return { events: outgoing.length, sent, gone: [...gone.keys()], expired: [...expired.keys()], postFailures: failedPosts };
  }
}

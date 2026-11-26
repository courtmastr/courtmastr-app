// The broadcaster (DDB section 7): a DynamoDB Streams consumer. Per batch it coalesces to the latest image per item,
// builds one event per changed item and posts it to the live subscribers of the item's channels, in parallel with
// bounded concurrency. Staff and volunteer connections get the staff shapes (Match, Standings); public-ticket
// connections get the public projections only (PublicMatch, PublicStandings), never PII. A connection that is
// gone (410) is removed with its topic items.
import type { Schema } from '@courtmastr/api-types';
import {
  computeStandings,
  courtToApi,
  fromMatchStateItem,
  matchToApi,
  type AppDeps,
  type AppLogger,
  type CourtRecord,
  type MatchStateRecord,
} from '@courtmastr/services-api';
import { indexSource, loadTournamentSource, toPublicMatch, toPublicStandings, type ProjectionIndex, type TableChange } from '@courtmastr/services-projector';
import { matchChannel, tournamentChannel } from './auth';
import type { ConnectionStore, Subscriber } from './connections';
import { envelope, type EnvelopeType } from './envelope';
import { GoneConnection, type PostToConnection } from './post';

/** Item types the broadcaster reacts to (the Lambda event filter uses the same list). */
export const BROADCAST_TYPES: ReadonlySet<string> = new Set(['MatchState', 'Court']);
const POST_CONCURRENCY = 50;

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
    byItem.set(key, previous ? { keys: change.keys, ...(change.newImage ? { newImage: change.newImage } : {}), ...(previous.oldImage ? { oldImage: previous.oldImage } : {}) } : change);
  }
  return [...byItem.values()];
};

type Reason = NonNullable<Schema<'MatchUpdatedEvent'>['reason']>;

export const reasonOf = (before: MatchStateRecord | null, after: MatchStateRecord): Reason => {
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
}

export interface BroadcasterOptions {
  readonly deps: AppDeps;
  readonly store: ConnectionStore;
  readonly poster: PostToConnection;
  readonly logger?: AppLogger;
}

const tournamentOf = (pk: string): string | null => /^TOURN#([A-Za-z0-9_-]{1,64})(?:#BRKT)?$/.exec(pk)?.[1] ?? null;

export class Broadcaster {
  constructor(private readonly options: BroadcasterOptions) {}

  async handle(changes: readonly TableChange[]): Promise<BroadcastResult> {
    const now = this.options.deps.clock.now();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const indexes = new Map<string, Promise<ProjectionIndex | null>>();
    const publicIndex = (tournamentId: string): Promise<ProjectionIndex | null> => {
      let promise = indexes.get(tournamentId);
      if (!promise) {
        promise = loadTournamentSource(this.options.deps.table, tournamentId).then((s) => (s ? indexSource(s) : null));
        indexes.set(tournamentId, promise);
      }
      return promise;
    };

    const outgoing: Outgoing[] = [];
    for (const change of coalesceChanges(changes)) {
      const tournamentId = tournamentOf(String(change.keys.PK));
      if (!tournamentId) continue;
      const image = change.newImage;
      const type = String((image ?? change.oldImage)?.type);
      if (!image) {
        outgoing.push({ channels: [tournamentChannel(tournamentId)], type: 'resync', staff: { tournamentId, hint: `${type} removed` }, publicBody: async () => ({ tournamentId, hint: 'changed' }) });
        continue;
      }
      if (type === 'MatchState') {
        const ms = fromMatchStateItem(image);
        const before = change.oldImage ? fromMatchStateItem(change.oldImage) : null;
        const reason = reasonOf(before, ms);
        const channels = [tournamentChannel(tournamentId), matchChannel(tournamentId, ms.apiMatchId)];
        outgoing.push({
          channels,
          type: 'matchUpdated',
          staff: { tournamentId, matchId: ms.apiMatchId, version: ms.ver, match: matchToApi(ms), reason },
          publicBody: async () => {
            const index = await publicIndex(tournamentId);
            return index ? { tournamentId, matchId: ms.apiMatchId, version: ms.ver, match: toPublicMatch(index, ms), reason } : null;
          },
        });
        if (isFinalStatus(ms.status) && !isFinalStatus(before?.status)) outgoing.push(await this.standingsEvent(tournamentId, ms, publicIndex));
      } else if (type === 'Court') {
        const { PK: _pk, SK: _sk, type: _t, ...rest } = image;
        const court = rest as unknown as CourtRecord;
        const currentOf = async (): Promise<Schema<'PublicMatch'> | null> => {
          if (!court.currentMatch) return null;
          const index = await publicIndex(tournamentId);
          const ms = index?.source.matches.find((m) => m.apiMatchId === court.currentMatch?.matchId);
          return index && ms ? toPublicMatch(index, ms) : null;
        };
        const current = await currentOf();
        const body = { tournamentId, courtId: court.id, court: courtToApi(court), currentMatch: current };
        outgoing.push({ channels: [tournamentChannel(tournamentId)], type: 'courtUpdated', staff: body, publicBody: async () => body });
      }
    }
    return this.deliver(outgoing, now, nowSeconds);
  }

  private async standingsEvent(tournamentId: string, ms: MatchStateRecord, publicIndex: (t: string) => Promise<ProjectionIndex | null>): Promise<Outgoing> {
    const index = await publicIndex(tournamentId);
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
      channels: [tournamentChannel(tournamentId)],
      type: 'standingsUpdated',
      staff: { tournamentId, categoryId: ms.categoryId, levelId, standings: staffStandings },
      publicBody: async () =>
        index && category ? { tournamentId, categoryId: ms.categoryId, levelId, standings: toPublicStandings(index, { category, levelId }, computedAt) } : null,
    };
  }

  private async deliver(outgoing: readonly Outgoing[], now: Date, nowSeconds: number): Promise<BroadcastResult> {
    const subscribers = new Map<string, Promise<Subscriber[]>>();
    const subscribersOf = (channel: string): Promise<Subscriber[]> => {
      let promise = subscribers.get(channel);
      if (!promise) {
        promise = this.options.store.subscribers(channel, nowSeconds);
        subscribers.set(channel, promise);
      }
      return promise;
    };
    const posts: { connectionId: string; data: string }[] = [];
    for (const event of outgoing) {
      let publicBody: unknown;
      let publicLoaded = false;
      for (const channel of event.channels) {
        for (const sub of await subscribersOf(channel)) {
          if (sub.kind === 'public') {
            if (!publicLoaded) {
              publicBody = await event.publicBody();
              publicLoaded = true;
            }
            if (publicBody !== null) posts.push({ connectionId: sub.connectionId, data: JSON.stringify(envelope(event.type, now, { channel, data: publicBody })) });
          } else {
            posts.push({ connectionId: sub.connectionId, data: JSON.stringify(envelope(event.type, now, { channel, data: event.staff })) });
          }
        }
      }
    }
    const gone = new Set<string>();
    let sent = 0;
    for (let i = 0; i < posts.length; i += POST_CONCURRENCY) {
      await Promise.all(
        posts.slice(i, i + POST_CONCURRENCY).map(async ({ connectionId, data }) => {
          if (gone.has(connectionId)) return;
          try {
            await this.options.poster.post(connectionId, data);
            sent += 1;
          } catch (err) {
            if (err instanceof GoneConnection) gone.add(connectionId);
            else this.options.logger?.error('PostToConnection failed', { connectionId, error: (err as Error).message });
          }
        }),
      );
    }
    for (const connectionId of gone) await this.options.store.remove(connectionId);
    return { events: outgoing.length, sent, gone: [...gone] };
  }
}

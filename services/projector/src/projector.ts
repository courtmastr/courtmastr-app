// The projector (DDB section 8): turns table changes into public read-model rebuilds. Changes are mapped to their
// tournament, coalesced per tournament and debounced (one rebuild per tournament per window, however many records
// arrive), and a change that arrives during a rebuild schedules exactly one more. Each rebuild reads the current
// state, builds every file with the allow-list serializers, validates them and writes only valid, changed files.
import { createHash } from 'node:crypto';
import { invalidateOrgPlayerIndex, keys, rosterEntries, TournamentRepository, VenueRepository, venueIdOfPk, writeOrgPlayerIndex, type AppLogger, type MetricsSink, type Table, type TableKey } from '@courtmastr/services-api';
import { buildOpenTournaments, buildReadModels, validateReadModels, type OpenListOrg, type ReadModelFile, type ValidationFailure } from './build';
import { writeOrgEvents } from './org-events';
import { loadTournamentSource } from './source';
import type { PublicObject, PublicObjectStore } from './store';

/** A table change, in the shape both the local change feed and DynamoDB Streams records map to. */
export interface TableChange {
  /** The stream record's SequenceNumber (Lambda path): what a batch item failure names. */
  readonly sequenceNumber?: string;
  /** When the change was written (the stream record's ApproximateCreationDateTime, ISO 8601). */
  readonly createdAt?: string;
  readonly keys: Record<string, unknown>;
  readonly newImage?: Record<string, unknown>;
  readonly oldImage?: Record<string, unknown>;
}

/** Item types that feed public read models (the Lambda event filter uses the same list). */
export const PROJECTED_TYPES: ReadonlySet<string> = new Set(['Tournament', 'Category', 'Level', 'Court', 'MatchState', 'TbdEntry', 'Announcement', 'Registration', 'TournamentPlayer', 'Org', 'LeagueSession']);

export interface ProjectionRequest {
  readonly tournamentId: string;
  /** The organizer pushed to public (publicSnapshot.version went up). Every rebuild writes snapshot.json (#282). */
  readonly snapshot: boolean;
  /** A tournament entered, left or changed in the registration state: rebuild the cross-org open list (issue 261). */
  readonly openList?: boolean;
}

const TOURNAMENT_PK = /^TOURN#([A-Za-z0-9_-]{1,64})(?:#BRKT)?$/;

const snapshotVersion = (image: Record<string, unknown> | undefined): number => {
  const snapshot = image?.publicSnapshot as { version?: unknown } | null | undefined;
  return typeof snapshot?.version === 'number' ? snapshot.version : 0;
};

/** Which tournament a change belongs to and whether it was a push-to-public; null when it feeds no read model. */
export const projectionRequestOf = (change: TableChange): ProjectionRequest | null => {
  const type = String((change.newImage ?? change.oldImage)?.type ?? '');
  if (!PROJECTED_TYPES.has(type) || type === 'Org') return null;
  const match = TOURNAMENT_PK.exec(String(change.keys.PK ?? ''));
  if (!match) return null;
  const snapshot = type === 'Tournament' && snapshotVersion(change.newImage) > snapshotVersion(change.oldImage);
  const openList = type === 'Tournament' && [change.newImage?.status, change.oldImage?.status].includes('registration');
  return { tournamentId: match[1], snapshot, ...(openList ? { openList } : {}) };
};

/** The venue of a court change (slice 3: courts live under their venue), or null. */
export const venueCourtChangeOf = (change: TableChange): string | null => {
  const type = String((change.newImage ?? change.oldImage)?.type ?? '');
  return type === 'Court' ? venueIdOfPk(String(change.keys.PK ?? '')) : null;
};

const ORG_PK = /^ORG#([A-Za-z0-9_-]{1,64})$/;

/**
 * The org whose profile (name, about, logo, banner, sponsors) changed, or null. Org files are built with a
 * tournament of the org, so the projector maps an org change to a rebuild of one of its tournaments.
 */
export const orgIdOf = (change: TableChange): string | null => {
  const type = String((change.newImage ?? change.oldImage)?.type ?? '');
  if (type !== 'Org') return null;
  return ORG_PK.exec(String(change.keys.PK ?? ''))?.[1] ?? null;
};

/** An org change that flips its paid features: every tournament's public files carry `liveScores` (spec 01). */
export const entitlementsChanged = (change: TableChange): boolean =>
  JSON.stringify(change.newImage?.entitlements ?? null) !== JSON.stringify(change.oldImage?.entitlements ?? null);

/** Coalesces changes to one request per tournament (snapshot if any change asked for it). */
export const coalesceRequests = (changes: readonly TableChange[]): ProjectionRequest[] => {
  const byTournament = new Map<string, ProjectionRequest>();
  for (const change of changes) {
    const request = projectionRequestOf(change);
    if (!request) continue;
    const previous = byTournament.get(request.tournamentId);
    const openList = (previous?.openList ?? false) || request.openList === true;
    byTournament.set(request.tournamentId, { tournamentId: request.tournamentId, snapshot: (previous?.snapshot ?? false) || request.snapshot, ...(openList ? { openList } : {}) });
  }
  return [...byTournament.values()];
};

export interface RebuildResult {
  readonly tournamentId: string;
  readonly written: string[];
  /** Files left alone because the stored content was already identical. */
  readonly unchanged: number;
  /** Files left alone because a newer rebuild had already written them. */
  readonly stale: number;
  readonly failures: ValidationFailure[];
  /** Build-and-write passes this rebuild took (more than one when a newer rebuild started during its writes). */
  readonly passes: number;
}

/** Per-file writes in flight at once. */
const WRITE_CONCURRENCY = 8;
/** Passes before a rebuild stops chasing newer generations. */
const MAX_PASSES = 3;

/** Runs fn over items with at most `limit` in flight, keeping input order in the result. */
const mapLimited = async <T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
};

export interface ProjectorOptions {
  readonly table: Table;
  readonly store: PublicObjectStore;
  readonly logger?: AppLogger;
  /** EMF counters (OrgPlayerIndexWriteFailed); none in tests unless given. */
  readonly metrics?: MetricsSink;
  readonly clock?: { now(): Date };
  /** Debounce window per tournament for notify() (ms). The Lambda path rebuilds per batch instead. */
  readonly debounceMs?: number;
}

interface Pending {
  snapshot: boolean;
  openList: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
  again: boolean;
}

export class Projector {
  private readonly pending = new Map<string, Pending>();
  readonly results: RebuildResult[] = [];

  constructor(private readonly options: ProjectorOptions) {}

  private now(): Date {
    return this.options.clock?.now() ?? new Date();
  }

  /** A projection generation counter (tournament or org): bumped (ADD 1) or read (consistent). */
  private async nextGeneration(key: TableKey): Promise<number> {
    const out = await this.options.table.update({
      Key: key,
      UpdateExpression: 'ADD #g :one SET #type = :type',
      ExpressionAttributeNames: { '#g': 'generation', '#type': 'type' },
      ExpressionAttributeValues: { ':one': 1, ':type': 'ProjectionGeneration' },
      ReturnValues: 'UPDATED_NEW',
    });
    return Number(out?.generation);
  }

  private async currentGeneration(key: TableKey): Promise<number> {
    return Number((await this.options.table.get(key, { consistent: true }))?.generation ?? 0);
  }

  /** Rebuilds one tournament now. */
  async rebuild(request: ProjectionRequest): Promise<RebuildResult> {
    const { tournamentId } = request;
    const written = new Set<string>();
    let pass: Omit<RebuildResult, 'tournamentId' | 'passes'>;
    let passes = 0;
    // Self-heal: a newer rebuild that started while this one was writing may have skipped, as unchanged, a file this
    // one then changed (its older generation never overwrites, but the newer one already passed that file). If the
    // counter moved past this pass and it wrote anything, run again with a fresh generation, at most MAX_PASSES times.
    for (;;) {
      passes += 1;
      const { counters, ...result } = await this.writePass(request);
      pass = result;
      pass.written.forEach((k) => written.add(k));
      if (pass.written.length === 0) break;
      const moved = await Promise.all(counters.map(async (c) => (await this.currentGeneration(c.key)) > c.generation));
      if (!moved.includes(true)) break;
      if (passes >= MAX_PASSES) {
        this.options.logger?.warn('projector rebuild pass cap reached', { tournamentId, passes, generations: counters.map((c) => c.generation) });
        break;
      }
    }
    const result = { tournamentId, ...pass, written: [...written], passes };
    this.results.push(result);
    return result;
  }

  /**
   * One pass: takes the tournament's generation, then reads the state (taking the org's generation once the org is
   * known, before its reads), builds, validates and writes the valid files. Tournament files carry scope T#<t>, org
   * files (public/o/*) scope ORG#<o>; generations order only within a scope.
   */
  private async writePass(request: ProjectionRequest): Promise<Omit<RebuildResult, 'tournamentId' | 'passes'> & { counters: { key: TableKey; generation: number }[] }> {
    const tournamentKey = keys.projectionGeneration(request.tournamentId);
    const tournament = { key: tournamentKey, generation: await this.nextGeneration(tournamentKey), scope: `T#${request.tournamentId}` };
    const org: { current?: { key: TableKey; generation: number; scope: string } } = {};
    const source = await loadTournamentSource(this.options.table, request.tournamentId, {
      beforeOrgReads: async (orgId) => {
        const key = keys.orgProjectionGeneration(orgId);
        org.current = { key, generation: await this.nextGeneration(key), scope: `ORG#${orgId}` };
      },
    });
    const open = request.openList ? { key: keys.openTournamentsProjectionGeneration(), generation: await this.nextGeneration(keys.openTournamentsProjectionGeneration()), scope: 'OPEN' } : undefined;
    const counters = [tournament, ...(org.current ? [org.current] : []), ...(open ? [open] : [])];
    const openFiles = open ? [await this.openTournamentsFile()] : [];
    if (!source) {
      // A deleted tournament still drops out of the open list.
      if (openFiles.length === 0) return { written: [], unchanged: 0, stale: 0, failures: [], counters };
    }
    const files = [...(source ? buildReadModels(source, { now: this.now() }) : []), ...openFiles];
    const failures = validateReadModels(files);
    const invalid = new Set(failures.map((f) => f.key));
    for (const failure of failures) this.options.logger?.error('read model failed validation; not written', { key: failure.key, operationId: failure.operationId, errors: failure.errors });
    const objects: PublicObject[] = files
      .filter((f) => !invalid.has(f.key))
      .map((f) => {
        const body = JSON.stringify(f.body);
        const hash = createHash('sha256').update(f.cacheControl).update('\n').update(body).digest('base64url');
        const { generation, scope } = f.openList && open ? open : f.orgLevel && org.current ? org.current : tournament;
        return { key: f.key, body, cacheControl: f.cacheControl, contentType: 'application/json', generation, hash, scope };
      });
    const outcomes = await mapLimited(objects, WRITE_CONCURRENCY, (o) => this.options.store.put(o));
    const keysWith = (outcome: string): string[] => objects.filter((_, i) => outcomes[i] === outcome).map((o) => o.key);
    // The org player index (GET /orgs/{orgId}/players) from the roster this pass already read, after the public files.
    // An index failure never fails the rebuild: it is counted (EMF OrgPlayerIndexWriteFailed) and the now-stale item is
    // deleted, so the API reads that tournament live and backfills it instead of serving an old roster.
    if (source?.tournament.orgId) {
      await this.writePlayerIndex(source.tournament.orgId, request.tournamentId, rosterEntries(source.players, source.registrations), tournament.generation);
    }
    const staleKeys = keysWith('stale');
    if (staleKeys.length > 0) this.options.logger?.info('projector skipped stale writes', { tournamentId: request.tournamentId, generations: counters.map((c) => c.generation), stale: staleKeys.length, keys: staleKeys });
    return { written: keysWith('written'), unchanged: keysWith('unchanged').length, stale: staleKeys.length, failures, counters };
  }

  private async writePlayerIndex(orgId: string, tournamentId: string, entries: ReturnType<typeof rosterEntries>, generation: number): Promise<void> {
    const { table, logger, metrics } = this.options;
    try {
      await writeOrgPlayerIndex(table, orgId, tournamentId, entries, this.now().toISOString(), generation);
      return;
    } catch (err) {
      metrics?.count({ OrgPlayerIndexWriteFailed: 1 });
      logger?.error('org player index write failed', { tournamentId, error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const dropped = await invalidateOrgPlayerIndex(table, orgId, tournamentId, generation);
      logger?.warn('org player index item dropped after a failed write', { tournamentId, dropped });
    } catch (err) {
      logger?.error('org player index invalidation failed; the API may serve an older roster until the next rebuild', { tournamentId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The open-for-registration list (issue 261): AP4 on the registration status, plus each org's slug and name. */
  private async openTournamentsFile(): Promise<ReadModelFile> {
    const listed = await new TournamentRepository(this.options.table).listByStatus('registration');
    const orgs = new Map<string, OpenListOrg>();
    for (const orgId of new Set(listed.map((t) => t.orgId).filter((id): id is string => typeof id === 'string' && id.length > 0))) {
      const item = await this.options.table.get(keys.org(orgId), { consistent: true });
      if (item && typeof item.slug === 'string' && typeof item.name === 'string') orgs.set(orgId, { id: orgId, slug: item.slug, name: item.name, suspended: item.suspended === true });
    }
    return buildOpenTournaments(listed, orgs);
  }

  /**
   * One request per org that changed, for a tournament of that org (any one: every tournament rebuild writes the org
   * files). An org without tournaments has no public files to refresh. An entitlements change rebuilds all of them.
   */
  private async orgRequests(changes: readonly TableChange[], skip: readonly ProjectionRequest[] = []): Promise<ProjectionRequest[]> {
    const orgIds = new Set(changes.map(orgIdOf).filter((id): id is string => id !== null));
    if (orgIds.size === 0) return [];
    const allOf = new Set(changes.filter((c) => orgIdOf(c) !== null && entitlementsChanged(c)).map(orgIdOf));
    const tournaments = new TournamentRepository(this.options.table);
    const out: ProjectionRequest[] = [];
    for (const orgId of orgIds) {
      const owned = await tournaments.listByOrg(orgId);
      if (allOf.has(orgId)) {
        for (const t of owned) if (!skip.some((r) => r.tournamentId === t.id)) out.push({ tournamentId: t.id, snapshot: false });
        continue;
      }
      // A tournament already in the batch rebuilds the org files anyway.
      if (owned.length === 0 || owned.some((t) => skip.some((r) => r.tournamentId === t.id))) continue;
      const first = [...owned].sort((a, b) => a.id.localeCompare(b.id))[0];
      out.push({ tournamentId: first.id, snapshot: false });
    }
    return out;
  }

  /** A court change under a venue rebuilds every tournament using the venue that the batch does not already rebuild. */
  private async venueRequests(changes: readonly TableChange[], skip: readonly ProjectionRequest[]): Promise<ProjectionRequest[]> {
    const venueIds = [...new Set(changes.map(venueCourtChangeOf).filter((v): v is string => v !== null))];
    if (venueIds.length === 0) return [];
    const venues = new VenueRepository(this.options.table);
    const seen = new Set(skip.map((r) => r.tournamentId));
    const out: ProjectionRequest[] = [];
    for (const venueId of venueIds) {
      for (const tournamentId of await venues.tournamentIds(venueId)) {
        if (seen.has(tournamentId)) continue;
        seen.add(tournamentId);
        out.push({ tournamentId, snapshot: false });
      }
    }
    return out;
  }

  /** Tournament changes, then the tournaments reached through a venue or an org. */
  private async expandedRequests(changes: readonly TableChange[]): Promise<{ requests: ProjectionRequest[]; venue: ProjectionRequest[]; org: ProjectionRequest[] }> {
    const requests = coalesceRequests(changes);
    const venue = await this.venueRequests(changes, requests);
    const org = await this.orgRequests(changes, [...requests, ...venue]);
    // An org change (suspension, rename, new slug) changes the cross-org open list too. The list is global, so any
    // rebuild in the batch can carry it.
    if (changes.some((c) => orgIdOf(c) !== null) && ![...requests, ...venue, ...org].some((r) => r.openList === true)) {
      const carrier = org[0] ? org : requests[0] ? requests : venue;
      if (carrier[0]) carrier[0] = { ...carrier[0], openList: true };
    }
    return { requests, venue, org };
  }

  private async requestsFor(changes: readonly TableChange[]): Promise<ProjectionRequest[]> {
    const { requests, venue, org } = await this.expandedRequests(changes);
    return [...requests, ...venue, ...org];
  }

  /** Lambda path: one rebuild per tournament in the batch (the stream batching window does the coalescing). */
  async handleBatch(changes: readonly TableChange[]): Promise<RebuildResult[]> {
    await writeOrgEvents(this.options.table, changes, this.now());
    const out: RebuildResult[] = [];
    for (const request of await this.requestsFor(changes)) out.push(await this.rebuild(request));
    return out;
  }

  /**
   * Lambda path with failure isolation (CP-128): a tournament whose rebuild throws does not hold back the others in
   * the batch; its changes come back in `failed` so the handler can report them as batch item failures.
   */
  async handleBatchIsolated(changes: readonly TableChange[]): Promise<{ results: RebuildResult[]; failed: TableChange[] }> {
    // The org change feed (ARCH-09) comes first: if it cannot be written the whole batch is redelivered (its items
    // are keyed by the stream record, so a retry rewrites the same events), and rebuilds are idempotent.
    try {
      await writeOrgEvents(this.options.table, changes, this.now());
    } catch (err) {
      this.options.logger?.error('org event write failed', { error: (err as Error).message });
      return { results: [], failed: [...changes] };
    }
    const results: RebuildResult[] = [];
    const failedTournaments = new Set<string>();
    const { requests, venue: venueRequests, org: orgRequests } = await this.expandedRequests(changes);
    for (const request of [...requests, ...venueRequests, ...orgRequests]) {
      try {
        results.push(await this.rebuild(request));
      } catch (err) {
        failedTournaments.add(request.tournamentId);
        this.options.logger?.error('projector rebuild failed', { tournamentId: request.tournamentId, error: (err as Error).message });
      }
    }
    const orgFailed = orgRequests.some((r) => failedTournaments.has(r.tournamentId));
    const venueFailed = venueRequests.some((r) => failedTournaments.has(r.tournamentId));
    const failed = changes.filter((c) => {
      if (orgFailed && orgIdOf(c) !== null) return true;
      if (venueFailed && venueCourtChangeOf(c) !== null) return true;
      const request = projectionRequestOf(c);
      return request !== null && failedTournaments.has(request.tournamentId);
    });
    return { results, failed };
  }

  /** Org lookups started by notify() that flush() waits for. */
  private readonly expanding = new Set<Promise<void>>();

  /** Local path: debounced, coalesced per tournament. */
  notify(changes: readonly TableChange[]): void {
    const events: Promise<void> = writeOrgEvents(this.options.table, changes, this.now())
      .then(() => undefined)
      .catch((err: unknown) => this.options.logger?.error('org event write failed', { error: (err as Error).message }))
      .finally(() => this.expanding.delete(events));
    this.expanding.add(events);
    const requests = coalesceRequests(changes);
    for (const request of requests) this.schedule(request);
    if (!changes.some((c) => orgIdOf(c) !== null || venueCourtChangeOf(c) !== null)) return;
    const expanding: Promise<void> = this.expandedRequests(changes)
      .then(({ venue, org }) => [...venue, ...org].forEach((r) => this.schedule(r)))
      .catch((err: unknown) => this.options.logger?.error('projector org lookup failed', { error: (err as Error).message }))
      .finally(() => this.expanding.delete(expanding));
    this.expanding.add(expanding);
  }

  private schedule(request: ProjectionRequest): void {
    const entry = this.pending.get(request.tournamentId) ?? { snapshot: false, openList: false, timer: null, running: null, again: false };
    entry.snapshot = entry.snapshot || request.snapshot;
    entry.openList = entry.openList || request.openList === true;
    this.pending.set(request.tournamentId, entry);
    if (entry.running) {
      entry.again = true;
      return;
    }
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.run(request.tournamentId), this.options.debounceMs ?? 250);
  }

  private run(tournamentId: string): void {
    const entry = this.pending.get(tournamentId);
    if (!entry) return;
    entry.timer = null;
    const { snapshot, openList } = entry;
    entry.snapshot = false;
    entry.openList = false;
    entry.running = this.rebuild({ tournamentId, snapshot, ...(openList ? { openList } : {}) })
      .then(() => undefined)
      .catch((err: unknown) => this.options.logger?.error('projector rebuild failed', { tournamentId, error: (err as Error).message }))
      .finally(() => {
        entry.running = null;
        if (entry.again) {
          entry.again = false;
          this.schedule({ tournamentId, snapshot: entry.snapshot, openList: entry.openList });
        } else if (!entry.timer) this.pending.delete(tournamentId);
      });
  }

  /** Runs every pending rebuild now and waits for them (tests, shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.expanding]);
    for (let round = 0; round < 10 && this.pending.size > 0; round += 1) {
      const entries = [...this.pending.entries()];
      for (const [tournamentId, entry] of entries) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          this.run(tournamentId);
        }
      }
      await Promise.all(entries.map(([, e]) => e.running ?? Promise.resolve()));
    }
  }
}

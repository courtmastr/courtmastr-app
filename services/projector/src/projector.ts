// The projector (DDB section 8): turns table changes into public read-model rebuilds. Changes are mapped to their
// tournament, coalesced per tournament and debounced (one rebuild per tournament per window, however many records
// arrive), and a change that arrives during a rebuild schedules exactly one more. Each rebuild reads the current
// state, builds every file with the allow-list serializers, validates them and writes only valid, changed files.
import { createHash } from 'node:crypto';
import { TournamentRepository, type AppLogger, type Table } from '@courtmastr/services-api';
import { buildReadModels, serializeReadModel, validateReadModels, type ValidationFailure } from './build';
import { writeOrgEvents } from './org-events';
import { loadTournamentSource } from './source';
import type { PublicObjectStore } from './store';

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
export const PROJECTED_TYPES: ReadonlySet<string> = new Set(['Tournament', 'Category', 'Level', 'Court', 'MatchState', 'TbdEntry', 'Announcement', 'Registration', 'TournamentPlayer', 'Org']);

export interface ProjectionRequest {
  readonly tournamentId: string;
  /** The organizer pushed to public (publicSnapshot.version went up). Every rebuild writes snapshot.json (#282). */
  readonly snapshot: boolean;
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
  return { tournamentId: match[1], snapshot };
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

/** Coalesces changes to one request per tournament (snapshot if any change asked for it). */
export const coalesceRequests = (changes: readonly TableChange[]): ProjectionRequest[] => {
  const byTournament = new Map<string, ProjectionRequest>();
  for (const change of changes) {
    const request = projectionRequestOf(change);
    if (!request) continue;
    const previous = byTournament.get(request.tournamentId);
    byTournament.set(request.tournamentId, { tournamentId: request.tournamentId, snapshot: (previous?.snapshot ?? false) || request.snapshot });
  }
  return [...byTournament.values()];
};

export interface RebuildResult {
  readonly tournamentId: string;
  readonly written: string[];
  readonly unchanged: number;
  readonly failures: ValidationFailure[];
}

export interface ProjectorOptions {
  readonly table: Table;
  readonly store: PublicObjectStore;
  readonly logger?: AppLogger;
  readonly clock?: { now(): Date };
  /** Debounce window per tournament for notify() (ms). The Lambda path rebuilds per batch instead. */
  readonly debounceMs?: number;
}

interface Pending {
  snapshot: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
  again: boolean;
}

export class Projector {
  private readonly pending = new Map<string, Pending>();
  /** Content hash of the last body written per key (skips rewriting identical files). */
  private readonly lastWritten = new Map<string, string>();
  readonly results: RebuildResult[] = [];

  constructor(private readonly options: ProjectorOptions) {}

  private now(): Date {
    return this.options.clock?.now() ?? new Date();
  }

  /** Rebuilds one tournament now. */
  async rebuild(request: ProjectionRequest): Promise<RebuildResult> {
    const source = await loadTournamentSource(this.options.table, request.tournamentId);
    if (!source) return { tournamentId: request.tournamentId, written: [], unchanged: 0, failures: [] };
    const files = buildReadModels(source, { now: this.now() });
    const failures = validateReadModels(files);
    const invalid = new Set(failures.map((f) => f.key));
    for (const failure of failures) this.options.logger?.error('read model failed validation; not written', { key: failure.key, operationId: failure.operationId, errors: failure.errors });
    const written: string[] = [];
    let unchanged = 0;
    for (const f of files) {
      if (invalid.has(f.key)) continue;
      const body = serializeReadModel(f);
      const hash = createHash('sha256').update(f.cacheControl).update(body).digest('base64url');
      if (this.lastWritten.get(f.key) === hash) {
        unchanged += 1;
        continue;
      }
      await this.options.store.put({ key: f.key, body, cacheControl: f.cacheControl, contentType: f.contentType });
      this.lastWritten.set(f.key, hash);
      written.push(f.key);
    }
    const result = { tournamentId: request.tournamentId, written, unchanged, failures };
    this.results.push(result);
    return result;
  }

  /**
   * One request per org that changed, for a tournament of that org (any one: every tournament rebuild writes the org
   * files). An org without tournaments has no public files to refresh.
   */
  private async orgRequests(changes: readonly TableChange[], skip: readonly ProjectionRequest[] = []): Promise<ProjectionRequest[]> {
    const orgIds = new Set(changes.map(orgIdOf).filter((id): id is string => id !== null));
    if (orgIds.size === 0) return [];
    const tournaments = new TournamentRepository(this.options.table);
    const out: ProjectionRequest[] = [];
    for (const orgId of orgIds) {
      const owned = await tournaments.listByOrg(orgId);
      // A tournament already in the batch rebuilds the org files anyway.
      if (owned.length === 0 || owned.some((t) => skip.some((r) => r.tournamentId === t.id))) continue;
      const first = [...owned].sort((a, b) => a.id.localeCompare(b.id))[0];
      out.push({ tournamentId: first.id, snapshot: false });
    }
    return out;
  }

  private async requestsFor(changes: readonly TableChange[]): Promise<ProjectionRequest[]> {
    const requests = coalesceRequests(changes);
    return [...requests, ...(await this.orgRequests(changes, requests))];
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
    const orgRequests = await this.orgRequests(changes, coalesceRequests(changes));
    for (const request of [...coalesceRequests(changes), ...orgRequests]) {
      try {
        results.push(await this.rebuild(request));
      } catch (err) {
        failedTournaments.add(request.tournamentId);
        this.options.logger?.error('projector rebuild failed', { tournamentId: request.tournamentId, error: (err as Error).message });
      }
    }
    const orgFailed = orgRequests.some((r) => failedTournaments.has(r.tournamentId));
    const failed = changes.filter((c) => {
      if (orgFailed && orgIdOf(c) !== null) return true;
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
    if (!changes.some((c) => orgIdOf(c) !== null)) return;
    const expanding: Promise<void> = this.orgRequests(changes, requests)
      .then((orgRequests) => orgRequests.forEach((r) => this.schedule(r)))
      .catch((err: unknown) => this.options.logger?.error('projector org lookup failed', { error: (err as Error).message }))
      .finally(() => this.expanding.delete(expanding));
    this.expanding.add(expanding);
  }

  private schedule(request: ProjectionRequest): void {
    const entry = this.pending.get(request.tournamentId) ?? { snapshot: false, timer: null, running: null, again: false };
    entry.snapshot = entry.snapshot || request.snapshot;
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
    const snapshot = entry.snapshot;
    entry.snapshot = false;
    entry.running = this.rebuild({ tournamentId, snapshot })
      .then(() => undefined)
      .catch((err: unknown) => this.options.logger?.error('projector rebuild failed', { tournamentId, error: (err as Error).message }))
      .finally(() => {
        entry.running = null;
        if (entry.again) {
          entry.again = false;
          this.schedule({ tournamentId, snapshot: entry.snapshot });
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

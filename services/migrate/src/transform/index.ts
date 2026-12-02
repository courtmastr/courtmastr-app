// The transform (DDB 10.2 step 4): a pure function from an extract snapshot to the single-table items, plus the
// reports the dry run prints. Order matters: users and orgs first (tournaments check their references), global
// players before tournaments (roster links), then the user-scoped collections and the platform counters.
import { keys, type Item } from '@courtmastr/services-api';
import { collectionPattern } from '../extract';
import type { Snapshot } from '../snapshot';
import { buildStorageManifest, type ManifestEntry, type UrlRewrite } from '../storage';
import { TransformState, type Finding, type Outcome, type Reject, type TransformOptions } from './common';
import {
  roleReport,
  transformBugReports,
  transformGlobalPlayers,
  transformMergeRequests,
  transformNotifications,
  transformOrgs,
  transformReviews,
  transformUsers,
  urlRewrites,
  type RoleReport,
} from './identity';
import { indexSnapshot } from './source-index';
import { transformTournament, type TournamentSummary } from './tournaments';

export interface TransformResult {
  /** Items sorted by PK then SK, so two runs over the same snapshot write byte-identical files. */
  readonly items: Item[];
  readonly outcomes: ReadonlyMap<string, Outcome>;
  readonly rejects: readonly Reject[];
  readonly warnings: readonly Finding[];
  readonly roles: RoleReport;
  readonly urlRewrites: readonly UrlRewrite[];
  readonly storageManifest: readonly ManifestEntry[];
  readonly tournaments: readonly TournamentSummary[];
  /** Named report sections (slugs, org-less tournaments, PIN outcomes, legacy roots, index divergence). */
  readonly sections: Readonly<Record<string, unknown>>;
  readonly sourceDocs: number;
}

const DAY_MS = 86_400_000;

/**
 * PLATFORM/COUNTERS: the stream consumer maintains it with ADD after cutover; the import seeds the absolute values.
 * updatedAt is the newest counted item's timestamp, not the run time, so a rerun on the same data loads as unchanged.
 */
const platformCounters = (state: TransformState): Item => {
  let orgs = 0;
  let users = 0;
  let tournaments = 0;
  let players = 0;
  let recent = 0;
  let newest = '';
  const since = Date.parse(state.options.runAt) - 30 * DAY_MS;
  for (const item of state.items.values()) {
    if (['Org', 'User', 'GlobalPlayer', 'Tournament'].includes(String(item.type))) {
      const at = String(item.updatedAt ?? item.createdAt ?? '');
      if (at > newest) newest = at;
    }
    if (item.type === 'Org') orgs += 1;
    else if (item.type === 'User') users += 1;
    else if (item.type === 'GlobalPlayer') players += 1;
    else if (item.type === 'Tournament') {
      tournaments += 1;
      if (Date.parse(String(item.createdAt)) >= since) recent += 1;
    }
  }
  return { ...keys.platformCounters, type: 'PlatformCounters', orgs, users, tournaments, players, tournamentsCreatedLast30d: recent, updatedAt: newest || state.options.runAt };
};

export const transform = (snapshot: Snapshot, options: TransformOptions): TransformResult => {
  const state = new TransformState(options);
  const index = indexSnapshot(snapshot.docs);

  const userIds = transformUsers(index, snapshot.auth, state);
  const orgIds = transformOrgs(index, userIds, state);
  transformGlobalPlayers(index, userIds, snapshot.auth, state);
  const tournaments: TournamentSummary[] = [];
  for (const t of [...index.tournaments.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const summary = transformTournament(t, index, userIds, orgIds, state);
    if (summary) tournaments.push(summary);
  }
  transformMergeRequests(index, state);
  transformNotifications(index, state);
  transformReviews(index, state);
  transformBugReports(index, state);
  const counters = platformCounters(state);
  state.add(counters, 'PLATFORM/COUNTERS');

  const unmappedPatterns: Record<string, number> = {};
  for (const doc of index.unmapped) {
    const pattern = collectionPattern(doc.path);
    unmappedPatterns[pattern] = (unmappedPatterns[pattern] ?? 0) + 1;
    if (doc.data === null) state.mark(doc.path, 'ignored');
    else state.reject(doc.path, 'Unmapped', 'unmapped', pattern);
  }
  if (Object.keys(unmappedPatterns).length > 0) state.section('unmapped', () => unmappedPatterns);

  // Missing parents (`data: null`) that no rule claimed exist only because of their subcollections.
  for (const doc of snapshot.docs) if (doc.data === null && !state.outcomes.has(doc.path)) state.mark(doc.path, 'ignored');

  const items = [...state.items.values()].sort((a, b) => {
    const pk = String(a.PK).localeCompare(String(b.PK));
    return pk !== 0 ? pk : String(a.SK).localeCompare(String(b.SK));
  });
  return {
    items,
    outcomes: state.outcomes,
    rejects: state.rejects,
    warnings: state.warnings,
    roles: roleReport(state),
    urlRewrites: urlRewrites(state),
    storageManifest: buildStorageManifest(snapshot.storage),
    tournaments,
    sections: state.sections,
    sourceDocs: snapshot.docs.length,
  };
};

export { TransformState, type TransformOptions } from './common';

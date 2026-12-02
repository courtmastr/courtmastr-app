// One rebuild of a tournament's public read models: every object of DDB section 8 that has a spec route
// (READ_MODEL_ROUTES objectKey), the id -> slug pointer and the org files. Each body is validated against the spec
// response schema before it may be written; an invalid file is reported and never written.
import { READ_MODEL_ROUTES, type ReadModelOperationId, type ReadModelRoute } from '@courtmastr/api-schema';
import { readModelValidators } from '@courtmastr/api-schema/readmodel-validators';
import { isPubliclyVisible, type TournamentRecord } from '@courtmastr/services-api';
import {
  indexSource,
  publicRegistrations,
  scopesOf,
  toAnnouncements,
  toChampions,
  toCourtBoard,
  toLiveMatches,
  toParticipantPage,
  toParticipantSchedule,
  toPublicBracket,
  toPublicMatch,
  toPublicOrganization,
  toPublicSchedule,
  toPublicStandings,
  toPublicTournament,
  toSnapshot,
  toTournamentSummary,
  visibleMatches,
} from './serializers';
import { toPublicLeagueStandings } from './league';
import type { TournamentSource } from './source';

export interface ReadModelFile {
  /** `public/...` object key. */
  readonly key: string;
  readonly body: unknown;
  readonly cacheControl: string;
  /** The spec operation whose response schema validated the body (null: no spec route, e.g. public/tid/*). */
  readonly operationId: ReadModelOperationId | null;
  /** Org-level file (public/o/*): ordered by the org's generation counter, not the tournament's. */
  readonly orgLevel?: true;
  /** The cross-org open-for-registration list: ordered by its own generation counter. */
  readonly openList?: true;
}

export interface ValidationFailure {
  readonly key: string;
  readonly operationId: ReadModelOperationId;
  readonly errors: string[];
}

const routes = READ_MODEL_ROUTES as Record<ReadModelOperationId, ReadModelRoute>;

export const cacheControlFor = (operationId: ReadModelOperationId): string => {
  const route = routes[operationId];
  return `public, max-age=${route.maxAgeSeconds}, stale-while-revalidate=${route.staleWhileRevalidateSeconds}`;
};

/**
 * The object key of a read-model request, as the CloudFront Function computes it: `{param}` from the path or the
 * selecting query parameter, `[-{q}]` only when q is present. Returns null when a value is missing or not key-safe.
 */
export const objectKeyFor = (operationId: ReadModelOperationId, params: Record<string, string | undefined>): string | null => {
  let key = routes[operationId].objectKey.replace(/\[-\{([A-Za-z]+)\}\]/g, (_m, name: string) => (params[name] ? `-{${name}}` : ''));
  let missing = false;
  key = key.replace(/\{([A-Za-z]+)\}/g, (_m, name: string) => {
    const value = params[name];
    if (!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) missing = true;
    return value ?? '';
  });
  return missing ? null : key;
};

/** `when` lists of an org (listPublicOrgTournaments). */
export const ORG_LIST_WHEN = ['upcoming', 'past', 'all'] as const;

const file = (operationId: ReadModelOperationId, params: Record<string, string>, body: unknown): ReadModelFile => {
  const key = objectKeyFor(operationId, params);
  if (!key) throw new Error(`Cannot build the ${operationId} key from ${JSON.stringify(params)}`);
  return { key, body, cacheControl: cacheControlFor(operationId), operationId };
};

const orgFiles = (source: TournamentSource, nowIso: string): ReadModelFile[] => {
  const org = source.org;
  if (!org) return [];
  const visible = source.orgTournaments.filter(isPubliclyVisible).sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id));
  const today = nowIso.slice(0, 10);
  const upcoming = visible.filter((t) => t.endDate.slice(0, 10) >= today);
  const past = visible.filter((t) => t.endDate.slice(0, 10) < today).reverse();
  const lists: Record<(typeof ORG_LIST_WHEN)[number], TournamentRecord[]> = { upcoming, past, all: visible };
  return [
    file('getPublicOrganization', { orgSlug: org.slug }, toPublicOrganization(org, upcoming)),
    ...ORG_LIST_WHEN.map((when) => file('listPublicOrgTournaments', { orgSlug: org.slug, when }, { items: lists[when].map(toTournamentSummary), nextCursor: null })),
  ].map((f) => ({ ...f, orgLevel: true as const }));
};

/** The org fields the open list shows; a suspended org's tournaments are left out. */
export interface OpenListOrg {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly suspended?: boolean;
}

/**
 * Issue 261: public tournaments open for entries (REG_OPEN) across orgs, soonest first, each with its org. Leagues and
 * tournaments without an org (or of a suspended org) are left out.
 */
export const buildOpenTournaments = (tournaments: readonly TournamentRecord[], orgs: ReadonlyMap<string, OpenListOrg>): ReadModelFile => {
  const items = tournaments
    // `registration` status also covers REG_CLOSED, SEEDING and BRACKET_GENERATED: only REG_OPEN takes entries.
    .filter((t) => t.status === 'registration' && t.state === 'REG_OPEN' && isPubliclyVisible(t) && t.kind !== 'league' && Boolean(t.slug))
    .flatMap((t) => {
      const org = t.orgId ? orgs.get(t.orgId) : undefined;
      if (!org || org.suspended === true) return [];
      const { status: _status, ...summary } = toTournamentSummary(t);
      return [{ ...summary, org: { slug: org.slug, name: org.name } }];
    })
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id.localeCompare(b.id))
    .slice(0, 500);
  return { ...file('listPublicOpenTournaments', {}, { items, nextCursor: null }), openList: true };
};

/**
 * Spec 05: a league session's hidden category, its fixtures and the fixture-side registrations are never public (no
 * schedule, live, court board, bracket, match or participant file). One filter before every projection.
 */
export const withoutLeagueSessions = (source: TournamentSource): TournamentSource => {
  const hidden = new Set(source.categories.filter((c) => c.format === 'league_session').map((c) => c.id));
  if (hidden.size === 0) return source;
  return {
    ...source,
    categories: source.categories.filter((c) => !hidden.has(c.id)),
    matches: source.matches.filter((m) => !hidden.has(m.categoryId)),
    registrations: source.registrations.filter((r) => !hidden.has(r.categoryId) && r.source !== 'league_fixture'),
  };
};

export interface BuildOptions {
  readonly now: Date;
}

/**
 * Every public file of one tournament. A tournament that is not publicly visible gets no tournament files (the org
 * lists are still rebuilt, so it drops out of them); stale files of a hidden tournament are left to expire, except a
 * league's table, which is emptied.
 */
export const buildReadModels = (all: TournamentSource, options: BuildOptions): ReadModelFile[] => {
  const nowIso = options.now.toISOString();
  const files: ReadModelFile[] = [...orgFiles(all, nowIso)];
  const source = withoutLeagueSessions(all);
  const t = source.tournament;
  if (!isPubliclyVisible(t)) {
    // The league table carries real names, and stale files are otherwise left to expire: when a league stops being
    // public (back to draft, or archived) its table is overwritten with an empty one, never left readable (5c review).
    if (t.kind === 'league' && t.slug) files.push(file('getPublicLeagueStandings', { slug: t.slug }, { tournamentId: t.id, season: [], sessionsPlayed: 0, latestSession: null }));
    return files;
  }
  const index = indexSource(source);
  const slug = t.slug;
  files.push(
    file('getPublicTournament', { slug }, toPublicTournament(index)),
    file('getPublicSchedule', { slug }, toPublicSchedule(index)),
    file('getPublicCourtBoard', { slug }, toCourtBoard(index, nowIso)),
    file('getPublicLiveMatches', { slug }, toLiveMatches(index, nowIso)),
    file('listPublicParticipants', { slug }, toParticipantPage(index)),
    file('getPublicChampions', { slug }, toChampions(index)),
    file('listPublicAnnouncements', { slug }, toAnnouncements(index)),
    { key: `public/tid/${t.id}.json`, body: { slug }, cacheControl: 'public, max-age=300', operationId: null },
  );
  if (t.kind === 'league') files.push(file('getPublicLeagueStandings', { slug }, toPublicLeagueStandings(source)));
  // The snapshot follows live scoring (#282): every change of a public tournament rebuilds it, not only "Update now".
  files.push(file('getPublicSnapshot', { slug }, toSnapshot(index, nowIso)));
  for (const scope of scopesOf(index)) {
    const params = { slug, categoryId: scope.category.id, ...(scope.levelId ? { levelId: scope.levelId } : {}) };
    files.push(file('getPublicBracket', params, toPublicBracket(index, scope)), file('getPublicStandings', params, toPublicStandings(index, scope, nowIso)));
  }
  for (const ms of visibleMatches(source)) files.push(file('getPublicMatch', { slug, matchId: ms.apiMatchId }, toPublicMatch(index, ms)));
  for (const r of publicRegistrations(index)) files.push(file('getPublicParticipantSchedule', { slug, registrationId: r.id }, toParticipantSchedule(index, r.id)));
  return files;
};

/** Validates each file against its spec response schema; the failures are the files that must not be written. */
export const validateReadModels = (files: readonly ReadModelFile[]): ValidationFailure[] => {
  const failures: ValidationFailure[] = [];
  for (const f of files) {
    if (!f.operationId) continue;
    const validate = readModelValidators[f.operationId];
    if (!validate(f.body)) {
      failures.push({ key: f.key, operationId: f.operationId, errors: (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? e.keyword}`) });
    }
  }
  return failures;
};

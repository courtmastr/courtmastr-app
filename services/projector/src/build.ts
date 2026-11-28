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
import { toScheduleCalendar, toScheduleCsv } from './feeds';
import type { TournamentSource } from './source';

export interface ReadModelFile {
  /** `public/...` object key. */
  readonly key: string;
  /** JSON read models: the value to serialize. Text feeds (iCalendar, CSV): the file text. */
  readonly body: unknown;
  readonly cacheControl: string;
  /** The object's Content-Type (`application/json`, or the feed's text type with charset utf-8). */
  readonly contentType: string;
  /** The spec operation whose response schema validated the body (null: no spec route, e.g. public/tid/*). */
  readonly operationId: ReadModelOperationId | null;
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

/** The Content-Type a read model is stored with: JSON as is, a text feed with its charset. */
export const contentTypeFor = (operationId: ReadModelOperationId): string => {
  const type = (routes[operationId] as ReadModelRoute).contentType;
  return type === 'application/json' ? type : `${type}; charset=utf-8`;
};

/** The object body as stored: JSON serialized, a text feed as is. */
export const serializeReadModel = (f: ReadModelFile): string => (f.contentType === 'application/json' ? JSON.stringify(f.body) : String(f.body));

const file = (operationId: ReadModelOperationId, params: Record<string, string>, body: unknown): ReadModelFile => {
  const key = objectKeyFor(operationId, params);
  if (!key) throw new Error(`Cannot build the ${operationId} key from ${JSON.stringify(params)}`);
  return { key, body, cacheControl: cacheControlFor(operationId), contentType: contentTypeFor(operationId), operationId };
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
  ];
};

export interface BuildOptions {
  readonly now: Date;
}

/**
 * Every public file of one tournament. A tournament that is not publicly visible gets no tournament files (the org
 * lists are still rebuilt, so it drops out of them); stale files of a hidden tournament are left to expire.
 */
export const buildReadModels = (source: TournamentSource, options: BuildOptions): ReadModelFile[] => {
  const nowIso = options.now.toISOString();
  const files: ReadModelFile[] = [...orgFiles(source, nowIso)];
  const t = source.tournament;
  if (!isPubliclyVisible(t)) return files;
  const index = indexSource(source);
  const slug = t.slug;
  const schedule = toPublicSchedule(index);
  files.push(
    file('getPublicTournament', { slug }, toPublicTournament(index)),
    file('getPublicSchedule', { slug }, schedule),
    file('getPublicCourtBoard', { slug }, toCourtBoard(index, nowIso)),
    file('getPublicLiveMatches', { slug }, toLiveMatches(index, nowIso)),
    file('listPublicParticipants', { slug }, toParticipantPage(index)),
    file('getPublicChampions', { slug }, toChampions(index)),
    file('listPublicAnnouncements', { slug }, toAnnouncements(index)),
    { key: `public/tid/${t.id}.json`, body: { slug }, cacheControl: 'public, max-age=300', contentType: 'application/json', operationId: null },
  );
  // Schedule feeds (#230) from the same published items as schedule.json: the tournament, then each court (a court
  // without matches gets an empty feed, so a subscription keeps working).
  const feeds: { params: Record<string, string>; name: string; matches: typeof schedule.items }[] = [{ params: { slug }, name: t.name, matches: schedule.items }];
  for (const court of [...index.source.courts].sort((a, b) => a.number - b.number || a.id.localeCompare(b.id))) {
    feeds.push({ params: { slug, courtId: court.id }, name: `${t.name} - ${court.name}`, matches: schedule.items.filter((m) => m.courtId === court.id) });
  }
  for (const feed of feeds) {
    files.push(file('getPublicScheduleCalendar', feed.params, toScheduleCalendar(feed)), file('getPublicScheduleCsv', feed.params, toScheduleCsv(feed)));
  }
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

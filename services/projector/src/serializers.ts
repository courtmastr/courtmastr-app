// Allow-list serializers for the public read models (DDB section 8, SEC-09, SEC-11). Each function names every field
// it writes, taken from the spec's Public* schemas (additionalProperties: false); nothing is ever spread from a raw
// record. Players appear as display names only: no emails, phones, user ids, payment notes or check-in data.
import type { Schema } from '@courtmastr/api-types';
import { formatResultLine, servingSideOf } from '@courtmastr/domain';
import { computeStandings, heldElsewhere, holderNameOf, holderOf, visibleHolderNames, liveScoresEnabled, outcomeOf, registrationName, type CategoryRecord, type MatchStateRecord, type TournamentRecord } from '@courtmastr/services-api';
import type { OrgSource, TbdSource, TournamentSource } from './source';

type PublicMatch = Schema<'PublicMatch'>;
type MatchSnapshot = Schema<'MatchSnapshot'>;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
export const isUri = (value: unknown): value is string => {
  // The length matches the spec's maxLength on link fields, so a stored link can never fail a read model.
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    // Web links only: a `javascript:` or `data:` URL must never reach a public page or a partner site.
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};
const isoDateTime = (value: string): string => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
};
const optional = <K extends string, V>(key: K, value: V | null | undefined): Partial<Record<K, V>> => (value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>));

/** Index of what the serializers look up by id. */
export interface ProjectionIndex {
  readonly source: TournamentSource;
  readonly categories: ReadonlyMap<string, CategoryRecord>;
  readonly courts: ReadonlyMap<string, TournamentSource['courts'][number]>;
  readonly registrations: ReadonlyMap<string, TournamentSource['registrations'][number]>;
  readonly players: ReadonlyMap<string, TournamentSource['players'][number]>;
  /** "Pool A", "Pool B", ... per `${scope}|${groupId}` of pool stages. */
  readonly poolLabels: ReadonlyMap<string, string>;
}

const poolLabel = (index: number): string => {
  let n = index;
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Pool ${label}`;
};

const isPoolMatch = (category: CategoryRecord | undefined, ms: MatchStateRecord): boolean =>
  Boolean(category) && ms.groupId !== null && (category?.format === 'round_robin' || (category?.format === 'pool_to_elimination' && ms.stageId === category.poolStageId));

export const indexSource = (source: TournamentSource): ProjectionIndex => {
  const categories = new Map(source.categories.map((c) => [c.id, c]));
  const poolLabels = new Map<string, string>();
  const groupsByScope = new Map<string, Set<string>>();
  for (const ms of source.matches) {
    if (!isPoolMatch(categories.get(ms.categoryId), ms)) continue;
    const set = groupsByScope.get(ms.scope) ?? new Set<string>();
    set.add(String(ms.groupId));
    groupsByScope.set(ms.scope, set);
  }
  for (const [scope, groups] of groupsByScope) {
    [...groups].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).forEach((g, i) => poolLabels.set(`${scope}|${g}`, poolLabel(i)));
  }
  return {
    source,
    categories,
    courts: new Map(source.courts.map((c) => [c.id, c])),
    registrations: new Map(source.registrations.map((r) => [r.id, r])),
    players: new Map(source.players.map((p) => [p.id, p])),
    poolLabels,
  };
};

export const displayName = (index: ProjectionIndex, registrationId: string | null): string =>
  registrationId ? registrationName(index.registrations.get(registrationId), index.players) : 'TBD';

const publicStatus = (ms: MatchStateRecord): PublicMatch['status'] =>
  ms.status === 'in_progress' ? 'in_progress' : ms.status === 'completed' || ms.status === 'walkover' ? 'completed' : 'upcoming';

const BRACKET_ORDER: Record<MatchStateRecord['bracket'], number> = { winners: 0, losers: 1, finals: 2 };

const roundLabel = (ms: MatchStateRecord): string => (ms.bracket === 'losers' ? `Losers round ${ms.round}` : ms.bracket === 'finals' ? 'Grand final' : `Round ${ms.round}`);

/** Only a published planned time is public; a draft schedule stays private until publishSchedule. */
// A published plan is public as planned (ledger and legacy writers alike). A draft re-plan of a ledger slot keeps the
// separate published copy (spec 03), so it never moves what the public already saw.
const publishedSlot = (ms: MatchStateRecord): { start?: string; end?: string; courtId?: string } => {
  if (ms.scheduleStatus === 'published') return { start: ms.plannedStartAt, end: ms.plannedEndAt, courtId: ms.plannedCourtId };
  return ms.publishedStartAt ? { start: ms.publishedStartAt, end: ms.publishedEndAt, courtId: ms.publishedCourtId } : {};
};

export const toPublicMatch = (index: ProjectionIndex, ms: MatchStateRecord): PublicMatch => {
  const slot = publishedSlot(ms);
  const courtId = ms.courtId ?? slot.courtId ?? null;
  const court = courtId ? index.courts.get(courtId) : undefined;
  const category = index.categories.get(ms.categoryId);
  // "21-18, 11-9 ret." for a retirement and "W/O" for a walkover (Item 5); the plain score line otherwise.
  const score = formatResultLine(ms.scores, outcomeOf(ms));
  const pool = ms.groupId !== null ? index.poolLabels.get(`${ms.scope}|${ms.groupId}`) : undefined;
  const status = publicStatus(ms);
  // The server dot: who serves now, only while the match is in play and the server can tell.
  const servingSide = status === 'in_progress' ? servingSideOf(ms.scores, ms.serve) : null;
  return {
    id: ms.apiMatchId,
    ...optional('time', slot.start),
    ...optional('endTime', slot.end),
    ...optional('court', court?.name),
    player1: displayName(index, ms.participant1Id),
    player2: displayName(index, ms.participant2Id),
    status,
    ...(score ? { score } : {}),
    ...(ms.winnerId && ID.test(ms.winnerId) ? { winnerId: ms.winnerId } : {}),
    ...optional('poolLabel', pool),
    round: roundLabel(ms),
    categoryId: ms.categoryId,
    ...optional('categoryName', category?.name),
    courtId: court ? court.id : null,
    games: ms.scores.map((g) => ({
      gameNumber: g.gameNumber,
      score1: g.score1,
      score2: g.score2,
      isComplete: g.isComplete,
      ...(g.winnerId && ID.test(g.winnerId) ? { winnerId: g.winnerId } : {}),
    })),
    ...(servingSide ? { servingSide } : {}),
    updatedAt: isoDateTime(ms.updatedAt),
    version: ms.ver,
  };
};

/** The MatchSnapshot subset of a PublicMatch (snapshot, bracket and pool files). */
export const toMatchSnapshot = (m: PublicMatch): MatchSnapshot => ({
  id: m.id,
  ...optional('time', m.time),
  ...optional('endTime', m.endTime),
  ...optional('court', m.court),
  player1: m.player1,
  player2: m.player2,
  status: m.status,
  ...optional('score', m.score),
  ...optional('winnerId', m.winnerId),
  ...optional('poolLabel', m.poolLabel),
  ...optional('round', m.round),
  ...optional('servingSide', m.servingSide),
  ...optional('version', m.version),
});

/** Matches a viewer can see: not BYEs, not cancelled. */
export const visibleMatches = (source: TournamentSource): MatchStateRecord[] => source.matches.filter((ms) => !ms.bye && ms.status !== 'cancelled');

const byPlay = (a: MatchStateRecord, b: MatchStateRecord): number =>
  a.scope.localeCompare(b.scope) || a.round - b.round || a.matchNumber - b.matchNumber || a.apiMatchId.localeCompare(b.apiMatchId);

// ------------------------------------------------------------------ tournament and org

const sponsorsOf = (sponsors: readonly { name: string; logoUrl: string; website?: string; displayOrder: number }[] | undefined) =>
  [...(sponsors ?? [])]
    .filter((s) => isUri(s.logoUrl))
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .map((s) => ({ name: s.name, logoUrl: s.logoUrl, ...(isUri(s.website) ? { website: s.website } : {}), displayOrder: s.displayOrder }));

const TOURNAMENT_FORMATS = new Set(['single_elimination', 'double_elimination', 'round_robin', 'pool_to_elimination']);
const CATEGORY_TYPES = new Set(['singles', 'doubles', 'mixed_doubles']);

/** A league session's hidden category is not a public division (spec 05). */
const isPublicCategory = <C extends { format: string }>(c: C): c is C & { format: Exclude<C['format'], 'league_session'> } => c.format !== 'league_session';

export const toPublicTournament = (index: ProjectionIndex): Schema<'PublicTournament'> => {
  const { tournament: t, org } = index.source;
  return {
    id: t.id,
    slug: t.slug,
    name: t.name,
    sport: t.sport ?? null,
    ...(TOURNAMENT_FORMATS.has(t.format) ? { format: t.format as Schema<'TournamentFormat'> } : {}),
    ...(t.kind === 'league' ? { kind: 'league' as const } : {}),
    status: t.status,
    startDate: isoDateTime(t.startDate),
    endDate: isoDateTime(t.endDate),
    ...optional('location', t.location),
    logoUrl: isUri(t.tournamentLogo?.url) ? (t.tournamentLogo?.url ?? null) : null,
    sponsors: sponsorsOf(t.sponsors),
    org: org ? { name: org.name, slug: org.slug, logoUrl: isUri(org.logo?.url) ? (org.logo?.url ?? null) : null } : null,
    categories: index.source.categories.filter(isPublicCategory)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name))
      .map((c) => ({
        id: c.id,
        name: c.name,
        ...(CATEGORY_TYPES.has(c.type) ? { type: c.type as Schema<'CategoryType'> } : {}),
        format: c.format,
        status: c.status,
      })),
    lastPublishedAt: t.publicSnapshot?.pushedAt ? isoDateTime(t.publicSnapshot.pushedAt) : null,
    registrationDeadline: t.registrationDeadline ? isoDateTime(t.registrationDeadline) : null,
    liveScores: liveScoresEnabled(t, org),
  };
};

export const toTournamentSummary = (t: TournamentRecord): Schema<'PublicTournamentSummary'> => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: t.status,
  startDate: isoDateTime(t.startDate),
  endDate: isoDateTime(t.endDate),
  ...optional('location', t.location),
  logoUrl: isUri(t.tournamentLogo?.url) ? (t.tournamentLogo?.url ?? null) : null,
});

const SOCIAL = ['instagram', 'facebook', 'youtube', 'twitter'] as const;

export const toPublicOrganization = (org: OrgSource, upcoming: readonly TournamentRecord[]): Schema<'PublicOrganization'> => ({
  name: org.name,
  slug: org.slug,
  logoUrl: isUri(org.logo?.url) ? (org.logo?.url ?? null) : null,
  bannerUrl: isUri(org.banner?.url) ? (org.banner?.url ?? null) : null,
  about: org.about ?? null,
  website: isUri(org.website) ? org.website : null,
  city: org.city ?? null,
  foundedYear: typeof org.foundedYear === 'number' ? org.foundedYear : null,
  socialLinks: org.socialLinks ? Object.fromEntries(SOCIAL.map((k) => [k, isUri(org.socialLinks?.[k]) ? (org.socialLinks?.[k] ?? null) : null])) : null,
  sponsors: sponsorsOf(org.sponsors),
  upcomingTournaments: upcoming.slice(0, 20).map(toTournamentSummary),
});

// ------------------------------------------------------------------ schedule, courts, live, participants

const toTbdEntry = (e: TbdSource): Schema<'TbdScheduleEntry'> => ({
  id: e.id,
  categoryId: e.categoryId,
  roundLabel: e.roundLabel,
  startTime: e.startTime,
  endTime: e.endTime,
  ...optional('court', e.court),
  ...(e.createdAt ? { createdAt: isoDateTime(e.createdAt) } : {}),
});

/** Published matches in start order, plus the TBD rows (DDB section 8 schedule.json). */
export const toPublicSchedule = (index: ProjectionIndex): Schema<'PublicSchedule'> => {
  const published = visibleMatches(index.source)
    .filter((ms) => ms.scheduleStatus === 'published' && ms.plannedStartAt)
    .sort((a, b) => (a.plannedStartAt ?? '').localeCompare(b.plannedStartAt ?? '') || byPlay(a, b));
  return {
    tournamentId: index.source.tournament.id,
    items: published.map((ms) => toPublicMatch(index, ms)),
    tbd: [...index.source.tbd].sort((a, b) => a.startTime.localeCompare(b.startTime) || a.id.localeCompare(b.id)).map(toTbdEntry),
    nextCursor: null,
  };
};

const onCourt = (ms: MatchStateRecord): boolean => Boolean(ms.courtId) && (ms.status === 'ready' || ms.status === 'in_progress');

export const toCourtBoard = (index: ProjectionIndex, updatedAt: string): Schema<'PublicCourtBoard'> => {
  const matches = visibleMatches(index.source);
  const byApiId = new Map(matches.map((ms) => [ms.apiMatchId, ms]));
  const tournamentId = index.source.tournament.id;
  const holderNames = visibleHolderNames(index.source.orgTournaments);
  return {
    courts: [...index.source.courts]
      .sort((a, b) => a.number - b.number || a.name.localeCompare(b.name))
      .map((court) => {
        // Another event's refs on a shared venue court: show the court busy with its holder's name, never its match.
        const own = (ref: typeof court.currentMatch): ref is NonNullable<typeof court.currentMatch> => ref !== undefined && (holderOf(ref, court) ?? tournamentId) === tournamentId;
        const foreign = heldElsewhere(court, tournamentId);
        const current = own(court.currentMatch) ? byApiId.get(court.currentMatch.matchId) : undefined;
        const onDeck = own(court.onDeck) ? byApiId.get(court.onDeck.matchId) : undefined;
        const next = matches
          .filter((ms) => ms.status === 'scheduled' && publishedSlot(ms).courtId === court.id && publishedSlot(ms).start)
          .sort((a, b) => (publishedSlot(a).start ?? '').localeCompare(publishedSlot(b).start ?? ''))[0];
        return {
          id: court.id,
          name: court.name,
          number: court.number,
          // Same rule as courtToApi: a court another event holds reads in_use, whatever its stored status.
          status: foreign && court.status !== 'maintenance' ? 'in_use' : court.status,
          currentMatch: current ? toPublicMatch(index, current) : null,
          nextMatch: next ? toPublicMatch(index, next) : null,
          onDeckMatch: onDeck ? toPublicMatch(index, onDeck) : null,
          calledAt: onDeck ? (court.onDeck?.calledAt ?? null) : null,
          ...(foreign ? { heldBy: { holderName: holderNameOf(foreign, court, holderNames) } } : {}),
        };
      }),
    updatedAt,
  };
};

/** live.json: matches on a court (ready or in progress) with their current scores. */
export const toLiveMatches = (index: ProjectionIndex, updatedAt: string): { items: PublicMatch[]; updatedAt: string } => ({
  items: visibleMatches(index.source)
    .filter(onCourt)
    .sort(byPlay)
    .map((ms) => toPublicMatch(index, ms)),
  updatedAt,
});

const PUBLIC_REGISTRATION = new Set(['approved', 'checked_in']);

export const publicRegistrations = (index: ProjectionIndex): TournamentSource['registrations'][number][] =>
  index.source.registrations.filter((r) => PUBLIC_REGISTRATION.has(r.status) && index.categories.has(r.categoryId));

export const toPublicParticipant = (index: ProjectionIndex, registrationId: string): Schema<'PublicParticipant'> => {
  const registration = index.registrations.get(registrationId);
  const category = registration ? index.categories.get(registration.categoryId) : undefined;
  return {
    registrationId,
    displayName: displayName(index, registrationId),
    categoryId: registration?.categoryId ?? '',
    ...optional('categoryName', category?.name),
  };
};

export const toParticipantPage = (index: ProjectionIndex): Schema<'PublicParticipantPage'> => ({
  items: publicRegistrations(index)
    .map((r) => toPublicParticipant(index, r.id))
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.registrationId.localeCompare(b.registrationId)),
  nextCursor: null,
});

export const toParticipantSchedule = (index: ProjectionIndex, registrationId: string): Schema<'PublicParticipantSchedule'> => ({
  participant: toPublicParticipant(index, registrationId),
  matches: visibleMatches(index.source)
    .filter((ms) => ms.participant1Id === registrationId || ms.participant2Id === registrationId)
    .sort((a, b) => (a.plannedStartAt ?? '~').localeCompare(b.plannedStartAt ?? '~') || byPlay(a, b))
    .map((ms) => toPublicMatch(index, ms)),
});

export const toAnnouncements = (index: ProjectionIndex): { items: Schema<'PublicAnnouncement'>[] } => ({
  items: index.source.announcements
    .filter((a) => a.isActive)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((a) => ({ id: a.id, text: a.text, order: a.order })),
});

// ------------------------------------------------------------------ brackets, standings, champions

export interface Scope {
  readonly category: CategoryRecord;
  readonly levelId: string | null;
}

/** Every bracket scope that has matches: the category's own scope and each level's. */
export const scopesOf = (index: ProjectionIndex): Scope[] => {
  const seen = new Map<string, Scope>();
  for (const ms of index.source.matches) {
    const category = index.categories.get(ms.categoryId);
    if (!category) continue;
    const key = `${ms.categoryId}|${ms.levelId ?? ''}`;
    if (!seen.has(key)) seen.set(key, { category, levelId: ms.levelId ?? null });
  }
  return [...seen.values()];
};

const inScope = (scope: Scope) => (ms: MatchStateRecord): boolean => ms.categoryId === scope.category.id && (ms.levelId ?? null) === scope.levelId;

const scopeMatches = (index: ProjectionIndex, scope: Scope): MatchStateRecord[] => visibleMatches(index.source).filter(inScope(scope)).sort(byPlay);

/** A BYE that moved a player on (the other side is empty): the public bracket shows it as "Bye" (#284). */
const isAdvancingBye = (ms: MatchStateRecord): boolean => ms.bye === true && ms.status === 'walkover' && Boolean(ms.participant1Id ?? ms.participant2Id);

/** A bracket box: the match with its number in the round, and a BYE without its walkover score line. */
const toBracketSnapshot = (index: ProjectionIndex, ms: MatchStateRecord): MatchSnapshot => {
  const match = toMatchSnapshot(toPublicMatch(index, ms));
  if (!ms.bye) return { ...match, matchNumber: ms.matchNumber };
  const { score: _walkover, ...rest } = match;
  return { ...rest, matchNumber: ms.matchNumber, bye: true };
};

export const toPublicBracket = (index: ProjectionIndex, scope: Scope): Schema<'PublicBracket'> => {
  const matches = scopeMatches(index, scope);
  const pools = new Map<string, MatchSnapshot[]>();
  const rounds = new Map<string, { bracket: MatchStateRecord['bracket']; round: number; matches: MatchSnapshot[] }>();
  for (const ms of matches) {
    if (!isPoolMatch(scope.category, ms)) continue;
    const label = index.poolLabels.get(`${ms.scope}|${ms.groupId}`) ?? 'Pool';
    pools.set(label, [...(pools.get(label) ?? []), toMatchSnapshot(toPublicMatch(index, ms))]);
  }
  // Knockout rounds also hold the BYEs that moved a player on, so every round keeps its full size and slot order.
  const knockout = index.source.matches.filter((ms) => inScope(scope)(ms) && (ms.bye ? isAdvancingBye(ms) : ms.status !== 'cancelled'));
  for (const ms of knockout.filter((m) => !isPoolMatch(scope.category, m)).sort(byPlay)) {
    const label = roundLabel(ms);
    const entry = rounds.get(label) ?? { bracket: ms.bracket, round: ms.round, matches: [] };
    rounds.set(label, { ...entry, round: Math.min(entry.round, ms.round), matches: [...entry.matches, toBracketSnapshot(index, ms)] });
  }
  // Explicit order (#122): winners, then losers, then finals, then round number; never the match sort's interleaving.
  const orderedRounds = [...rounds.entries()].sort(
    ([la, a], [lb, b]) => BRACKET_ORDER[a.bracket] - BRACKET_ORDER[b.bracket] || a.round - b.round || la.localeCompare(lb),
  );
  return {
    categoryId: scope.category.id,
    levelId: scope.levelId,
    pools: [...pools.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, list]) => ({ label, matches: list })),
    bracket: rounds.size > 0 ? { rounds: orderedRounds.map(([label, entry]) => ({ label, matches: entry.matches })) } : null,
  };
};

/**
 * PlayerStanding rows: the staff standings without registration ids. Only this category's matches go in:
 * computeStandings ranks everyone who plays in the matches it is given (#251). A pool_to_elimination category
 * publishes its pool tables (R-02): pool-stage matches only, so "P" in a four-team pool is at most 3 and the knockout
 * results never change the pool order. The knockout is published as the bracket.
 */
export const toPlayerStandings = (index: ProjectionIndex, scope: Scope): Schema<'PlayerStanding'>[] =>
  computeStandings({
    category: scope.category,
    levelId: scope.levelId,
    phase: scope.category.format === 'pool_to_elimination' ? 'pool' : null,
    matches: index.source.matches.filter((ms) => ms.categoryId === scope.category.id),
    registrations: index.source.registrations,
    players: index.players,
  }).rows.map((r) => ({
    rank: r.rank,
    ...(r.sharedRank !== undefined ? { sharedRank: r.sharedRank } : {}),
    name: r.name,
    mp: r.mp,
    wins: r.wins,
    losses: r.losses,
    setWins: r.setWins,
    setLosses: r.setLosses,
    ptsFor: r.ptsFor,
    ptsAgainst: r.ptsAgainst,
    pointsDiff: r.pointsDiff,
    ...(r.poolLabel ? { poolLabel: r.poolLabel } : {}),
  }));

export const toPublicStandings = (index: ProjectionIndex, scope: Scope, computedAt: string): Schema<'PublicStandings'> => ({
  categoryId: scope.category.id,
  levelId: scope.levelId,
  standings: toPlayerStandings(index, scope),
  computedAt,
});

/** Champion and runner-up of a finished scope: the last elimination final, or the top two of a finished round robin. */
const championOf = (index: ProjectionIndex, scope: Scope): { champion: string | null; runnerUp: string | null } => {
  const matches = scopeMatches(index, scope);
  const elimination = matches.filter((ms) => !isPoolMatch(scope.category, ms));
  if (elimination.length > 0) {
    const finals = elimination.filter((ms) => ms.bracket === 'finals');
    const pool = finals.length > 0 ? finals : elimination.filter((ms) => ms.bracket !== 'losers');
    let last = [...pool].sort((a, b) => b.round - a.round || b.matchNumber - a.matchNumber)[0];
    // Double grand final (B-02): the reset (GF2) decides only when the losers-bracket champion won GF1
    // (brackets-manager getGrandFinalDecisiveMatch); when the winners-bracket champion (participant 1) won GF1, GF1 decides.
    const grandFinal1 = finals.length > 1 ? [...finals].sort((a, b) => a.round - b.round || a.matchNumber - b.matchNumber)[0] : undefined;
    if (grandFinal1 && (grandFinal1.status === 'completed' || grandFinal1.status === 'walkover') && grandFinal1.winnerId !== null && grandFinal1.winnerId === grandFinal1.participant1Id) {
      last = grandFinal1;
    }
    if (!last || !last.winnerId || (last.status !== 'completed' && last.status !== 'walkover')) return { champion: null, runnerUp: null };
    const loser = last.winnerId === last.participant1Id ? last.participant2Id : last.participant1Id;
    return { champion: displayName(index, last.winnerId), runnerUp: loser ? displayName(index, loser) : null };
  }
  if (matches.length === 0 || matches.some((ms) => ms.status !== 'completed' && ms.status !== 'walkover')) return { champion: null, runnerUp: null };
  const standings = toPlayerStandings(index, scope);
  return { champion: standings[0]?.name ?? null, runnerUp: standings[1]?.name ?? null };
};

export const toChampions = (index: ProjectionIndex): Schema<'PublicChampions'> => {
  const levels = new Map(index.source.levels.map((l) => [l.id, l]));
  return {
    tournamentId: index.source.tournament.id,
    categories: scopesOf(index)
      .sort((a, b) => a.category.name.localeCompare(b.category.name) || (a.levelId ?? '').localeCompare(b.levelId ?? ''))
      .map((scope) => ({
        categoryId: scope.category.id,
        categoryName: scope.category.name,
        levelName: scope.levelId ? (levels.get(scope.levelId)?.name ?? null) : null,
        ...championOf(index, scope),
      })),
  };
};

// ------------------------------------------------------------------ snapshot (rebuilt on every change, #282)

/** `builtAt` is when this rebuild ran: the public page's "Updated" time is when the snapshot last changed. */
export const toSnapshot = (index: ProjectionIndex, builtAt: string): Schema<'TournamentSnapshot'> => {
  const t = index.source.tournament;
  const logoUrl = isUri(t.tournamentLogo?.url) ? t.tournamentLogo?.url : undefined;
  return {
    meta: {
      tournamentId: t.id,
      slug: t.slug,
      name: t.name,
      ...optional('sport', t.sport),
      startDate: t.startDate,
      endDate: t.endDate,
      ...optional('location', t.location),
      ...optional('logoUrl', logoUrl),
      pushedAt: builtAt,
    },
    categories: index.source.categories.filter(isPublicCategory)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name))
      .map((category) => {
        const scope: Scope = { category, levelId: null };
        const bracket = toPublicBracket(index, scope);
        const schedule = scopeMatches(index, scope).map((ms) => toMatchSnapshot(toPublicMatch(index, ms)));
        return {
          id: category.id,
          name: category.name,
          format: category.format,
          schedule,
          pools: bracket.pools ?? [],
          standings: toPlayerStandings(index, scope),
          ...(bracket.bracket ? { bracket: bracket.bracket } : {}),
        };
      }),
  };
};

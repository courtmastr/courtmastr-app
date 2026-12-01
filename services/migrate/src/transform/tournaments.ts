// One tournament subtree -> the TOURN#t, TOURN#t#BRKT and TOURN#t#LOG partitions (DDB section 1 and 10.1).
import { formatCheckInDateKey, resolveMatchScoringConfig, type CategoryScoringSource, type ScoringConfig } from '@courtmastr/domain';
import {
  auditItem,
  categoryItem,
  globalPlayerItem,
  gsiKeys,
  keys,
  LevelRepository,
  normalizeEmail,
  rosterItem,
  SLUG_PATTERN,
  Table,
  tournamentIndexKeys,
  tournamentMemberItem,
  type CategoryRecord,
  type CourtRecord,
  type Item,
  type MatchStateRecord,
  type RegistrationRecord,
  type TournamentPlayerRecord,
  venueItems,
} from '@courtmastr/services-api';
import { createHash } from 'node:crypto';
import type { SourceData, SourceDoc } from '../snapshot';
import { transformBrackets } from './brackets';
import { transformLedger } from './ledger';
import { bool, createdAtOf, dataOf, defined, idString, isValidId, iso, MIGRATION_ACTOR, num, plain, record, str, updatedAtOf, type TransformState } from './common';
import { authAccounts, normalizedName, playerMerges, rosterAliases, roleReport, sponsorsOf, trustedGlobalLinks, trustedLink, untrustedLinks, urlRewrites, type UntrustedLinkReason } from './identity';
import { rewriteAssetUrl } from '../storage';
import type { SourceIndex, TournamentSource } from './source-index';
import { transformVolunteerAccess } from './volunteer';

const STATUSES = new Set(['draft', 'registration', 'active', 'completed', 'cancelled']);
const FORMATS = new Set(['single_elimination', 'double_elimination', 'round_robin', 'pool_to_elimination']);
const STATE_FOR_STATUS: Record<string, string> = { draft: 'DRAFT', registration: 'REG_OPEN', active: 'LIVE', completed: 'COMPLETED', cancelled: 'COMPLETED' };
const REGISTRATION_STATUSES = new Set(['pending', 'approved', 'rejected', 'withdrawn', 'checked_in', 'no_show']);
const COURT_STATUSES = new Set(['available', 'in_use', 'maintenance']);
const CHECKIN_SOURCES = new Set(['admin', 'kiosk', 'volunteer']);
/** The SPA's "All Divisions" placeholder category of a TBD schedule row. */
export const TBD_ALL_CATEGORIES = '__all__';
const DAY_MS = 86_400_000;
export const DEFAULT_STALE_SCORE_EVENT_DAYS = 7;

/** Level items are pure builders on LevelRepository; no table is touched. */
const levelBuilders = new LevelRepository(new Table({ send: async () => Promise.reject(new Error('the ETL never queries')) }, 'etl'));

export interface SlugReport {
  readonly generated: { tournamentId: string; slug: string }[];
}

export const slugReport = (state: TransformState): SlugReport => state.section<SlugReport>('slugs', () => ({ generated: [] }));
export const orglessReport = (state: TransformState): string[] => state.section<string[]>('orgless', () => []);

/** name -> slug, with a short deterministic suffix from the id (DDB 10.1: a tournament without a slug has no public page). */
export const generateSlug = (name: string, tournamentId: string): string => {
  const base = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  const suffix = createHash('sha256').update(tournamentId).digest('hex').slice(0, 6);
  return `${base || 'tournament'}-${suffix}`;
};

/** Legacy top-level scoring fields fold into scoringConfig when it is absent (DDB 10.1). */
const scoringConfigOf = (data: SourceData): Item | null | undefined => {
  const existing = record(data.scoringConfig);
  if (existing) return plain(existing) as Item;
  const legacy = defined({ gamesPerMatch: num(data.gamesPerMatch), pointsToWin: num(data.pointsToWin), mustWinBy: num(data.mustWinBy), maxPoints: num(data.maxPoints) });
  if (Object.keys(legacy).length > 0) return legacy;
  return data.scoringConfig === null ? null : undefined;
};

const stageRef = (value: unknown): string | null | undefined => (value === null ? null : idString(value));

const transformCategory = (tournamentId: string, doc: SourceDoc, state: TransformState): CategoryRecord | null => {
  const id = doc.path.split('/')[3];
  if (!isValidId(id)) {
    state.reject(doc.path, 'Category', 'invalid_id', id);
    return null;
  }
  const data = dataOf(doc);
  const createdAt = createdAtOf(doc, state);
  const format = FORMATS.has(String(data.format)) ? (data.format as CategoryRecord['format']) : 'single_elimination';
  if (format !== data.format) state.warn('category_format_defaulted', `category ${id} has format ${JSON.stringify(data.format)}; imported as single_elimination`, doc.path);
  const rec = defined({
    id,
    tournamentId,
    name: str(data.name) ?? id,
    type: str(data.type) ?? 'singles',
    gender: str(data.gender) ?? 'open',
    ageGroup: str(data.ageGroup) ?? 'open',
    format,
    seedingEnabled: data.seedingEnabled !== false,
    status: (['setup', 'registration', 'active', 'completed'].includes(String(data.status)) ? data.status : 'setup') as CategoryRecord['status'],
    order: num(data.order),
    maxParticipants: num(data.maxParticipants),
    minParticipants: num(data.minParticipants),
    minGamesGuaranteed: num(data.minGamesGuaranteed),
    scoringOverrideEnabled: bool(data.scoringOverrideEnabled),
    scoringConfig: scoringConfigOf(data),
    eliminationScoringEnabled: bool(data.eliminationScoringEnabled),
    eliminationScoringConfig: record(data.eliminationScoringConfig) ? (plain(data.eliminationScoringConfig ?? null) as Item) : data.eliminationScoringConfig === null ? null : undefined,
    teamsPerPool: num(data.teamsPerPool) ?? (data.teamsPerPool === null ? null : undefined),
    poolGroupCount: num(data.poolGroupCount) ?? (data.poolGroupCount === null ? null : undefined),
    poolQualifiersPerGroup: num(data.poolQualifiersPerGroup) ?? (data.poolQualifiersPerGroup === null ? null : undefined),
    qualifierCount: num(data.qualifierCount) ?? (data.qualifierCount === null ? null : undefined),
    qualifierCutMode: str(data.qualifierCutMode) as CategoryRecord['qualifierCutMode'],
    poolSeedingMethod: str(data.poolSeedingMethod) as CategoryRecord['poolSeedingMethod'],
    stageId: stageRef(data.stageId),
    poolStageId: stageRef(data.poolStageId),
    eliminationStageId: stageRef(data.eliminationStageId),
    poolPhase: str(data.poolPhase) as CategoryRecord['poolPhase'],
    poolQualifiedRegistrationIds: Array.isArray(data.poolQualifiedRegistrationIds) ? data.poolQualifiedRegistrationIds.filter(isValidId) : undefined,
    poolCompletedAt: iso(data.poolCompletedAt) ?? (data.poolCompletedAt === null ? null : undefined),
    levelingEnabled: bool(data.levelingEnabled),
    levelingStatus: str(data.levelingStatus) as CategoryRecord['levelingStatus'],
    selectedLevelMode: str(data.selectedLevelMode) as CategoryRecord['selectedLevelMode'],
    recommendedLevelMode: str(data.recommendedLevelMode) as CategoryRecord['recommendedLevelMode'],
    levelCount: num(data.levelCount),
    levelsVersion: num(data.levelsVersion),
    rankingPresetOverride: str(data.rankingPresetOverride),
    progressionModeOverride: str(data.progressionModeOverride),
    checkInOpen: bool(data.checkInOpen),
    checkInClosedAt: iso(data.checkInClosedAt),
    bracketGeneratedAt: iso(data.bracketGeneratedAt),
    ver: 1,
    createdAt,
    updatedAt: updatedAtOf(doc, createdAt),
  }) as CategoryRecord;
  state.add({ ...keys.category(tournamentId, id), ...categoryItem(rec) }, doc.path);
  state.mark(doc.path, 'mapped');
  return rec;
};

const transformLevels = (t: TournamentSource, categoryId: string, state: TransformState): void => {
  const c = t.categories.get(categoryId);
  if (!c) return;
  for (const [levelId, doc] of c.levels) {
    if (!isValidId(levelId)) {
      state.reject(doc.path, 'Level', 'invalid_id', levelId);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    const format = ['single_elimination', 'double_elimination', 'playoff_8'].includes(String(data.eliminationFormat)) ? data.eliminationFormat : 'single_elimination';
    state.add(
      levelBuilders.levelItem(
        defined({
          id: levelId,
          tournamentId: t.id,
          categoryId,
          name: str(data.name) ?? levelId,
          order: num(data.order) ?? 0,
          eliminationFormat: format as 'single_elimination',
          participantCount: num(data.participantCount) ?? 0,
          stageId: stageRef(data.stageId),
          createdAt,
          updatedAt: updatedAtOf(doc, createdAt),
        }),
      ),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  for (const doc of c.levelAssignments) {
    const registrationId = doc.path.split('/')[5];
    const data = dataOf(doc);
    if (!isValidId(registrationId) || !isValidId(data.levelId)) {
      state.reject(doc.path, 'LevelAssignment', 'invalid_id', `${registrationId} -> ${String(data.levelId)}`);
      continue;
    }
    const createdAt = createdAtOf(doc, state);
    state.add(
      levelBuilders.assignmentItem(
        defined({
          id: registrationId,
          tournamentId: t.id,
          categoryId,
          registrationId,
          levelId: data.levelId,
          levelName: str(data.levelName) ?? data.levelId,
          sourceMode: data.sourceMode === 'global_bands' ? 'global_bands' : 'pool_position',
          poolId: str(data.poolId),
          poolLabel: str(data.poolLabel),
          poolRank: num(data.poolRank),
          globalRank: num(data.globalRank),
          levelSeed: num(data.levelSeed) ?? null,
          overridden: data.overridden === true,
          createdAt,
          updatedAt: updatedAtOf(doc, createdAt),
        }),
      ),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  if (c.levelConfig?.data) {
    const data = c.levelConfig.data;
    const createdAt = createdAtOf(c.levelConfig, state);
    state.add(
      levelBuilders.configItem(
        t.id,
        categoryId,
        defined({
          mode: data.mode === 'global_bands' ? 'global_bands' : 'pool_position',
          levelCount: num(data.levelCount) ?? 0,
          levelNames: Array.isArray(data.levelNames) ? data.levelNames.map(String) : [],
          recommendedMode: data.recommendedMode === 'global_bands' ? 'global_bands' : data.recommendedMode === 'pool_position' ? 'pool_position' : undefined,
          poolMappings: Array.isArray(data.poolMappings) ? (plain(data.poolMappings) as { poolId: string; rank1LevelId: string; rank2LevelId: string; rank3PlusLevelId: string }[]) : undefined,
          globalBands: Array.isArray(data.globalBands) ? data.globalBands.filter((n): n is number => typeof n === 'number') : undefined,
          createdBy: str(data.createdBy),
          createdAt,
          updatedAt: updatedAtOf(c.levelConfig, createdAt),
        }),
      ),
      c.levelConfig.path,
    );
    state.mark(c.levelConfig.path, 'mapped');
  }
};

const globalIdOf = (doc: SourceDoc): string | undefined => (isValidId(doc.data?.globalPlayerId) ? doc.data?.globalPlayerId : undefined);

/** Report section "People" (spec 07 decision 2): ids only, never names or emails. */
export interface PeopleReport {
  created: number;
  shared: number;
  possible_duplicate: { personId: string; otherPersonId: string }[];
}
const peopleReport = (state: TransformState): PeopleReport =>
  state.section<PeopleReport>('people', () => ({ created: 0, shared: 0, possible_duplicate: [] }));
/** org|email|name -> person id, and org|email -> {name -> person id}, across every tournament of the run. */
const rosterPeople = (state: TransformState): { byIdentity: Map<string, string>; byEmail: Map<string, Map<string, string>> } =>
  state.section('rosterPeople', () => ({ byIdentity: new Map<string, string>(), byEmail: new Map<string, Map<string, string>>() }));
const personIdFor = (seed: string): string => `gp_${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;

/**
 * Decision 2 (R3 closed): a roster row with no global player gets a new, unclaimed one. Rows of one org with the same
 * normalized email and the same normalized name share it; the same email with different names stays separate people,
 * listed as possible_duplicate. Never merged on name alone, and never across orgs.
 */
const personForRow = (t: TournamentSource, orgId: string | undefined, rowId: string, data: SourceData, createdAt: string, state: TransformState): string => {
  const email = str(data.email) ? normalizeEmail(str(data.email) as string) : undefined;
  const name = normalizedName(data.firstName, data.lastName);
  const people = rosterPeople(state);
  const report = peopleReport(state);
  const scope = orgId ?? `t:${t.id}`;
  const identity = email && name ? `${scope}|${email}|${name}` : undefined;
  const existing = identity ? people.byIdentity.get(identity) : undefined;
  if (existing) {
    report.shared += 1;
    return existing;
  }
  const personId = personIdFor(identity ?? `row|${t.id}|${rowId}`);
  if (identity) {
    people.byIdentity.set(identity, personId);
    const emailKey = `${scope}|${email}`;
    const names = people.byEmail.get(emailKey) ?? new Map<string, string>();
    for (const [, other] of names) report.possible_duplicate.push({ personId, otherPersonId: other });
    names.set(name, personId);
    people.byEmail.set(emailKey, names);
  }
  report.created += 1;
  state.add(
    globalPlayerItem(
      defined({
        id: personId,
        firstName: str(data.firstName) ?? '',
        lastName: str(data.lastName) ?? '',
        skillLevel: num(data.skillLevel) ?? null,
        userId: null,
        isActive: true,
        isVerified: false,
        identityStatus: 'active',
        mergedIntoPlayerId: null,
        createdBy: MIGRATION_ACTOR,
        ver: 1,
        createdAt,
        updatedAt: createdAt,
      }),
    ),
    `tournaments/${t.id}/players/${rowId}`,
  );
  return personId;
};

/**
 * The user a legacy roster row may stay linked to (#318). Legacy rules let any signed-in user create roster rows, so the
 * link is kept only when proven. A row of a legacy global player keeps it only when that player imports with the same
 * proven link: the row's own email never overrides the person it belongs to. A row with no legacy global player keeps
 * it when Firebase Auth proves the user owns the row's email (trustedLink). Anything else is dropped and listed under
 * untrustedPlayerLinks with the tournament; the owner relinks by verified email on AWS.
 */
const rosterLink = (tournamentId: string, rowId: string, data: SourceData, globalPlayerId: string, legacyGlobal: boolean, state: TransformState, path: string): string | undefined => {
  const raw = isValidId(data.userId) ? data.userId : undefined;
  if (!raw) return undefined;
  if (trustedGlobalLinks(state).get(globalPlayerId) === raw) return raw;
  let reason: UntrustedLinkReason = 'global_player_unproven';
  if (!legacyGlobal) {
    const email = str(data.email) ? normalizeEmail(str(data.email) as string) : undefined;
    const link = trustedLink(raw, email, authAccounts(state));
    if (link.userId) return link.userId;
    reason = link.reason ?? 'no_email';
  }
  dropRosterLink(tournamentId, rowId, raw, reason, state, path);
  return undefined;
};

const dropRosterLink = (tournamentId: string, rowId: string, userId: string, reason: UntrustedLinkReason, state: TransformState, path: string): void => {
  untrustedLinks(state).push({ playerId: rowId, userId, reason, tournamentId });
  state.warn('roster_link_untrusted', `roster row ${tournamentId}/${rowId} drops its link to user ${userId}: ${reason}`, path);
};

/** Roster row id -> person id (the global player; a row without one gets a new person, decision 2). */
const transformPlayers = (t: TournamentSource, orgId: string | undefined, state: TransformState): Map<string, string> => {
  const ids = new Map<string, string>();
  const merges = playerMerges(state);
  const aliases = rosterAliases(state);
  for (const doc of t.players) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'TournamentPlayer', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const sourceGlobalId = globalIdOf(doc);
    const merge = sourceGlobalId ? merges.get(sourceGlobalId) : undefined;
    if (merge) {
      // One person, one row per tournament: the loser's row folds into the survivor's row when there is one.
      const survivorRow = t.players
        .filter((d) => d !== doc && d.data !== null && globalIdOf(d) === merge.survivorId && isValidId(d.path.split('/')[3]))
        .map((d) => d.path.split('/')[3])
        .sort()[0];
      if (survivorRow) {
        aliases.set(`${t.id}/${id}`, { survivorRowId: survivorRow, merge });
        merge.tournamentRows.push({ tournamentId: t.id, loserRowId: id, survivorRowId: survivorRow });
        merge.repointed.tournamentPlayersMerged += 1;
        // The folded row's own link is not carried over; report it unless the survivor holds the same proven link.
        if (isValidId(data.userId) && trustedGlobalLinks(state).get(merge.survivorId) !== data.userId) dropRosterLink(t.id, id, data.userId, 'row_merged', state, doc.path);
        state.mark(doc.path, 'merged');
        continue;
      }
      merge.repointed.tournamentPlayers += 1;
    }
    const createdAt = createdAtOf(doc, state);
    const globalPlayerId = merge ? merge.survivorId : (sourceGlobalId ?? personForRow(t, orgId, id, data, createdAt, state));
    const userId = rosterLink(t.id, id, data, globalPlayerId, Boolean(sourceGlobalId), state, doc.path);
    const rec: TournamentPlayerRecord = defined({
      id,
      tournamentId: t.id,
      firstName: str(data.firstName) ?? '',
      lastName: str(data.lastName) ?? '',
      skillLevel: num(data.skillLevel),
      globalPlayerId,
      userId,
      createdAt,
      updatedAt: updatedAtOf(doc, createdAt),
    });
    state.add(rosterItem(rec), doc.path);
    const email = str(data.email);
    const phone = str(data.phone);
    // Contact data lives only in the PII# item (SEC-09).
    if (email || phone) state.add(defined({ ...keys.playerContact(t.id, id), type: 'TournamentPlayerContact', email: email ? normalizeEmail(email) : undefined, phone }), doc.path);
    if (userId) state.add({ ...keys.userTournamentPlayer(userId, t.id, id), type: 'UserTournamentPlayer', userId, tournamentId: t.id, playerId: id, linkedAt: createdAt }, doc.path);
    state.mark(doc.path, 'mapped');
    ids.set(id, rec.globalPlayerId ?? id);
  }
  return ids;
};

interface RegistrationOutput {
  readonly ids: Set<string>;
  /** Registration id -> the people on it (revision sides, decision 3). */
  readonly persons: Map<string, string[]>;
}

const transformRegistrations = (t: TournamentSource, categories: ReadonlySet<string>, players: ReadonlyMap<string, string>, timezone: string, state: TransformState): RegistrationOutput => {
  const ids = new Set<string>();
  const persons = new Map<string, string[]>();
  // Slice 2a: check-ins become attendance per person per day and bibs become person bibs (the only authorities).
  const attendance = new Map<string, Item>();
  const bibs = new Map<number, string>();
  const personBibs = new Map<string, number>();
  const aliases = rosterAliases(state);
  for (const doc of t.registrations) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Registration', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const categoryId = str(data.categoryId);
    // Rows of a merged duplicate point at the survivor's row in this tournament.
    const renamed = new Map<string, string>();
    const aliased = (value: string | undefined): string | undefined => {
      const alias = value ? aliases.get(`${t.id}/${value}`) : undefined;
      if (!value || !alias) return value;
      renamed.set(alias.survivorRowId, value);
      return alias.survivorRowId;
    };
    const playerId = aliased(str(data.playerId));
    const partnerPlayerId = aliased(str(data.partnerPlayerId));
    if (!categoryId || !categories.has(categoryId)) {
      state.reject(doc.path, 'Registration', 'unknown_category', `category ${categoryId ?? '(missing)'} was not imported`);
      continue;
    }
    if (!playerId || !isValidId(playerId) || (partnerPlayerId !== undefined && !isValidId(partnerPlayerId))) {
      state.reject(doc.path, 'Registration', 'invalid_id', `playerId ${playerId ?? '(missing)'}`);
      continue;
    }
    const missing = [playerId, partnerPlayerId].filter((p): p is string => Boolean(p) && !players.has(p as string));
    if (missing.length > 0) {
      state.reject(doc.path, 'Registration', 'unknown_player', `players ${missing.join(', ')} are not on the tournament roster`);
      continue;
    }
    if (partnerPlayerId !== undefined && partnerPlayerId === playerId) {
      state.reject(doc.path, 'Registration', 'merged_players_paired', `players ${[...renamed.values()].join(', ')} merge into ${playerId} and are paired in this registration`);
      continue;
    }
    for (const before of renamed.values()) {
      const alias = aliases.get(`${t.id}/${before}`);
      if (alias) alias.merge.repointed.registrations += 1;
    }
    const createdAt = createdAtOf(doc, state);
    const registeredAt = iso(data.registeredAt) ?? createdAt;
    const legacyStatus = REGISTRATION_STATUSES.has(String(data.status)) ? String(data.status) : 'pending';
    // checked_in is derived from the day's CheckIn item in the API, never stored (workspace/registrations.ts).
    const status = (legacyStatus === 'checked_in' ? 'approved' : legacyStatus) as RegistrationRecord['status'];
    const rec: RegistrationRecord = defined({
      id,
      tournamentId: t.id,
      categoryId,
      participantType: data.participantType === 'team' || (data.participantType !== 'player' && partnerPlayerId) ? 'team' : 'player',
      playerId,
      partnerPlayerId,
      teamName: str(data.teamName),
      status,
      seed: num(data.seed) ?? (data.seed === null ? null : undefined),
      paymentStatus: str(data.paymentStatus),
      paymentNote: str(data.paymentNote),
      registeredBy: str(data.registeredBy) ?? 'migration',
      registeredAt,
      createdAt,
      approvedAt: iso(data.approvedAt),
      approvedBy: str(data.approvedBy),
      ver: 1,
    });
    state.add({ ...keys.registration(t.id, id), type: 'Registration', ...(rec.status === 'pending' ? gsiKeys.registrationPending(registeredAt, t.id, id) : {}), ...rec }, doc.path);
    persons.set(id, [playerId, partnerPlayerId].filter((x): x is string => Boolean(x)).map((p) => players.get(p) ?? p));
    for (const p of [playerId, partnerPlayerId].filter((x): x is string => Boolean(x))) {
      state.add({ ...keys.regLink(t.id, id, p), ...gsiKeys.regLinkByPlayer(p, registeredAt, t.id, id), type: 'RegLink', tournamentId: t.id, registrationId: id, playerId: p, categoryId }, doc.path);
    }
    for (const item of attendanceItems(t.id, rec, players, data, legacyStatus, timezone, doc, state, renamed)) {
      const key = String(item.SK);
      const prior = attendance.get(key);
      // A person present in any of their entries that day is present.
      if (!prior || (prior.disposition !== 'present' && item.disposition === 'present')) attendance.set(key, item);
    }
    const bib = num(data.bibNumber);
    const person = players.get(playerId) as string;
    if (bib !== undefined && bib > 0) {
      if (!Number.isInteger(bib) || bib > 99999) state.warn('bib_invalid', `registration ${id} has bib ${bib}, which is not a whole number from 1 to 99999; not imported`, doc.path);
      else if (personBibs.get(person) === bib) {
        // The same person's bib on another entry.
      } else if (personBibs.has(person) || bibs.has(bib)) state.warn('bib_conflict', `registration ${id} has bib ${bib}, which conflicts with another entry's bib; set it by hand`, doc.path);
      else {
        bibs.set(bib, person);
        personBibs.set(person, bib);
        state.add({ ...keys.bib(t.id, bib), type: 'Bib', tournamentId: t.id, bib, personId: person, playerId, updatedAt: createdAt }, doc.path);
        state.add({ ...keys.personBib(t.id, person), type: 'PersonBib', tournamentId: t.id, personId: person, bib, updatedAt: createdAt }, doc.path);
      }
    }
    state.mark(doc.path, 'mapped');
    ids.add(id);
  }
  for (const item of attendance.values()) state.add(item, `tournaments/${t.id}/registrations`);
  return { ids, persons };
};

/** dailyCheckIns.<day> (and the pre-daily fast path isCheckedIn/participantPresence) -> ATT#<day>#<person> items. */
const attendanceItems = (
  tournamentId: string,
  reg: RegistrationRecord,
  persons: ReadonlyMap<string, string>,
  data: SourceData,
  legacyStatus: string,
  timezone: string,
  doc: SourceDoc,
  state: TransformState,
  renamed: ReadonlyMap<string, string>,
): Item[] => {
  const players = [reg.playerId, reg.partnerPlayerId].filter((p): p is string => Boolean(p));
  const out: Item[] = [];
  const items = (day: string, presenceIn: Record<string, unknown> | undefined, source: unknown, checkedInAt: string): Item[] =>
    players.map((p) => {
      const personId = persons.get(p) ?? p;
      // Legacy presence is keyed by the source row id, which a player merge may have renamed.
      const present = presenceIn ? presenceIn[p] === true || presenceIn[renamed.get(p) ?? p] === true : true;
      return {
        ...keys.attendance(tournamentId, day, personId),
        type: 'Attendance',
        tournamentId,
        personId,
        playerId: p,
        dateKey: day,
        disposition: present ? 'present' : 'absent',
        source: CHECKIN_SOURCES.has(String(source)) ? source : 'admin',
        ver: 1,
        updatedAt: checkedInAt,
      };
    });
  const daily = record(data.dailyCheckIns);
  if (daily) {
    for (const [day, value] of Object.entries(daily)) {
      const entry = record(value);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !entry) {
        state.warn('checkin_day_invalid', `registration ${reg.id} has a dailyCheckIns key ${JSON.stringify(day)} that is not a day`, doc.path);
        continue;
      }
      out.push(...items(day, record(entry.presence), entry.source, iso(entry.checkedInAt) ?? iso(data.checkedInAt) ?? reg.createdAt));
    }
    return out;
  }
  const checkedInAt = iso(data.checkedInAt);
  if ((legacyStatus === 'checked_in' || data.isCheckedIn === true) && checkedInAt) {
    out.push(...items(formatCheckInDateKey(new Date(checkedInAt), timezone), record(data.participantPresence), data.checkInSource, checkedInAt));
  } else if (legacyStatus === 'checked_in') {
    state.warn('checkin_without_time', `registration ${reg.id} is checked_in without checkedInAt; imported as approved without a check-in`, doc.path);
  }
  return out;
};

const transformCourts = (t: TournamentSource, matches: readonly MatchStateRecord[], state: TransformState): void => {
  for (const doc of t.courts) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Court', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    let status = (COURT_STATUSES.has(String(data.status)) ? data.status : 'available') as CourtRecord['status'];
    // The court's current match: the live MatchState on this court (currentMatchId is a bracket id without a scope).
    const live = matches.filter((m) => m.courtId === id && (m.status === 'in_progress' || m.status === 'ready' || m.status === 'scheduled'));
    const named = str(data.currentMatchId);
    const current = live.find((m) => m.bracketMatchId === named) ?? (live.length === 1 ? live[0] : undefined);
    if (status === 'in_use' && !current) {
      state.warn('court_match_unresolved', `court ${id} is in_use but no live match is on it; imported as available`, doc.path);
      status = 'available';
    }
    const rec: CourtRecord = defined({
      id,
      tournamentId: t.id,
      venueId: t.id,
      name: str(data.name) ?? `Court ${num(data.number) ?? ''}`.trim(),
      number: num(data.number) ?? 0,
      status,
      currentMatch: status === 'in_use' && current ? { scope: current.scope, matchId: current.apiMatchId, bracketMatchId: current.bracketMatchId } : undefined,
      maintenanceReason: str(data.maintenanceReason),
      ver: 1,
      createdAt,
      updatedAt: updatedAtOf(doc, createdAt),
    });
    // The venue of a migrated tournament has the tournament's id, as transition 3a gives it (venue items: transformTournament).
    state.add({ ...keys.court(t.id, id), type: 'Court', ...rec }, doc.path);
    state.mark(doc.path, 'mapped');
  }
};

const transformFeeds = (t: TournamentSource, categories: ReadonlySet<string>, state: TransformState): void => {
  for (const doc of t.activities) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Activity', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const at = createdAtOf(doc, state);
    state.add(
      { ...keys.activity(t.id, at, id), ...gsiKeys.activityDay(at, t.id, id), type: 'Activity', id, tournamentId: t.id, kind: str(data.type) ?? str(data.kind) ?? 'info', message: str(data.message) ?? '', entityId: str(data.entityId) ?? '', createdAt: at },
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  for (const doc of t.auditLogs) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'AuditEntry', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const metadata = defined({ ...(record(data.metadata) ? (plain(data.metadata ?? null) as Item) : {}), before: data.before === undefined ? undefined : plain(data.before), after: data.after === undefined ? undefined : plain(data.after), actorName: str(data.actorName), entityName: str(data.entityName), migratedFrom: 'firestore' });
    state.add(
      auditItem({
        id,
        tournamentId: t.id,
        actorId: str(data.actorId) ?? 'unknown',
        actorRole: str(data.actorRole) ?? 'unknown',
        action: str(data.action) ?? 'unknown',
        entityType: str(data.entityType) ?? 'tournament',
        entityId: str(data.entityId) ?? t.id,
        description: str(data.description) ?? '',
        metadata,
        now: createdAtOf(doc, state),
      }),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  for (const doc of t.alerts) {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Alert', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const at = createdAtOf(doc, state);
    state.add(
      defined({
        ...keys.alert(t.id, at, id),
        type: 'Alert',
        id,
        tournamentId: t.id,
        severity: str(data.severity) ?? 'info',
        category: str(data.category) ?? 'general',
        title: str(data.title) ?? '',
        message: str(data.message),
        details: record(data.details) ? plain(data.details ?? null) : undefined,
        status: str(data.status) ?? 'active',
        createdBy: str(data.createdBy) ?? 'migration',
        ver: 1,
        createdAt: at,
        resolvedAt: iso(data.resolvedAt),
        acknowledgedAt: iso(data.acknowledgedAt),
      }),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  t.announcements.forEach((doc, i) => {
    const id = doc.path.split('/')[3];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Announcement', 'invalid_id', id);
      return;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    state.add(
      { ...keys.announcement(t.id, id), type: 'Announcement', id, tournamentId: t.id, text: str(data.text) ?? str(data.message) ?? '', order: num(data.order) ?? i, isActive: data.isActive !== false, createdBy: str(data.createdBy) ?? 'migration', ver: 1, createdAt, updatedAt: updatedAtOf(doc, createdAt) },
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  });
  for (const doc of t.tbd) {
    const id = doc.path.split('/')[3];
    const data = dataOf(doc);
    // `__all__` is the SPA's "All Divisions" row (PublicPagePanel); the target keeps it as is and the projector
    // publishes it unchanged, so it maps like a category row.
    const allCategories = data.categoryId === TBD_ALL_CATEGORIES;
    if (allCategories && isValidId(id)) state.section<{ entries: number }>('tbdAllCategories', () => ({ entries: 0 })).entries += 1;
    if (!isValidId(id) || (!allCategories && !categories.has(String(data.categoryId)))) {
      state.reject(doc.path, 'TbdEntry', isValidId(id) ? 'unknown_category' : 'invalid_id', `${id} / category ${String(data.categoryId)}`);
      continue;
    }
    const createdAt = createdAtOf(doc, state);
    state.add(
      defined({
        ...keys.tbdEntry(t.id, id),
        type: 'TbdEntry',
        id,
        tournamentId: t.id,
        categoryId: data.categoryId,
        roundLabel: str(data.roundLabel) ?? '',
        startTime: str(data.startTime) ?? '',
        endTime: str(data.endTime) ?? '',
        court: str(data.court),
        createdAt,
        createdBy: str(data.createdBy) ?? 'migration',
        updatedAt: updatedAtOf(doc, createdAt),
        ver: 1,
      }),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
};

/** Every doc of a tournament subtree, for rejecting a whole subtree at once. */
export const subtreeDocs = (t: TournamentSource): SourceDoc[] => [
  ...[...t.categories.values()].flatMap((c) => [...(c.doc ? [c.doc] : []), ...c.levels.values(), ...c.levelAssignments, ...(c.levelConfig ? [c.levelConfig] : [])]),
  ...t.courts,
  ...t.players,
  ...t.registrations,
  ...t.activities,
  ...t.auditLogs,
  ...t.alerts,
  ...t.announcements,
  ...t.tbd,
  ...t.pendingScoreEvents,
  ...[...t.brackets.values()].flatMap((b) => [...Object.values(b.tables).flat(), ...b.matchScores, ...[...b.corrections.values()].flat()]),
];

/**
 * Legacy publicSnapshot {pushedAt, pushedBy, storageUrl} -> {pushedAt, pushedBy, version}. The storageUrl names the
 * legacy JSON in Firebase Storage and is dropped (the projector regenerates the public files). Legacy pushes carry no
 * version; a published tournament gets version 1, because the projector rebuilds snapshot.json only when
 * publicSnapshot.version goes up from the old image (absent = 0).
 */
const publicSnapshotOf = (snapshot: Record<string, unknown> | undefined, updatedAt: string, state: TransformState): Item | undefined => {
  if (!snapshot) return undefined;
  const report = state.section<{ published: number; storageUrlsDropped: number }>('publicSnapshots', () => ({ published: 0, storageUrlsDropped: 0 }));
  if (str(snapshot.storageUrl)) report.storageUrlsDropped += 1;
  const version = num(snapshot.version);
  if (!iso(snapshot.pushedAt) && !str(snapshot.storageUrl) && version === undefined) return undefined;
  report.published += 1;
  return { pushedAt: iso(snapshot.pushedAt) ?? updatedAt, pushedBy: str(snapshot.pushedBy) ?? 'migration', version: version !== undefined && version >= 1 ? version : 1 };
};

export interface TournamentSummary {
  readonly id: string;
  readonly slug: string;
  readonly matchStates: number;
}

export const transformTournament = (t: TournamentSource, index: SourceIndex, userIds: ReadonlySet<string>, orgIds: ReadonlySet<string>, state: TransformState): TournamentSummary | null => {
  const doc = t.doc;
  const subtree = subtreeDocs(t);
  if (!doc || doc.data === null) {
    for (const d of subtree) state.reject(d.path, 'Tournament', 'orphan', `tournaments/${t.id} has no document`);
    if (doc) state.mark(doc.path, 'ignored');
    return null;
  }
  if (!isValidId(t.id)) {
    state.reject(doc.path, 'Tournament', 'invalid_id', t.id);
    for (const d of subtree) state.reject(d.path, 'Tournament', 'invalid_id', `parent tournament ${t.id}`);
    return null;
  }
  const data = dataOf(doc);
  const createdAt = createdAtOf(doc, state);
  const updatedAt = updatedAtOf(doc, createdAt);
  const status = STATUSES.has(String(data.status)) ? String(data.status) : 'draft';
  const startDate = iso(data.startDate) ?? createdAt;
  const endDate = iso(data.endDate) ?? startDate;
  if (!iso(data.startDate)) state.warn('tournament_start_defaulted', `tournament ${t.id} has no startDate; createdAt is used`, doc.path);
  const name = str(data.name) ?? t.id;
  let slug = str(data.slug);
  if (slug && !SLUG_PATTERN.test(slug)) {
    state.reject(doc.path, 'SlugClaim', 'invalid_slug', slug);
    return null;
  }
  if (!slug) {
    slug = generateSlug(name, t.id);
    slugReport(state).generated.push({ tournamentId: t.id, slug });
  }
  let orgId = isValidId(data.orgId) ? data.orgId : undefined;
  if (orgId && !orgIds.has(orgId)) {
    state.warn('tournament_org_missing', `tournament ${t.id} names org ${orgId}, which was not imported; imported org-less (O20)`, doc.path);
    orgId = undefined;
  }
  if (!orgId) orglessReport(state).push(t.id);

  const createdBy = isValidId(data.createdBy) ? data.createdBy : undefined;
  const organizerIds = new Set<string>(Array.isArray(data.organizerIds) ? data.organizerIds.filter(isValidId) : []);
  if (createdBy) organizerIds.add(createdBy);
  const roles = roleReport(state);
  for (const u of [...organizerIds].sort()) {
    if (!userIds.has(u)) state.warn('organizer_without_user', `tournament ${t.id} organizer ${u} has no users doc`, doc.path);
    if (u !== createdBy) roles.nonCreatorOrganizers.push({ tournamentId: t.id, userId: u });
    state.add(tournamentMemberItem({ tournamentId: t.id, userId: u, role: 'organizer', isOwner: u === createdBy, addedBy: createdBy ?? 'migration', now: createdAt }), doc.path);
  }
  if (!createdBy) state.warn('tournament_without_owner', `tournament ${t.id} has no valid createdBy; it has no owner until the owner assigns one`, doc.path);

  const logo = record(data.tournamentLogo);
  const logoUrl = logo ? str(logo.url) : undefined;
  const rewritten = logoUrl ? rewriteAssetUrl(logoUrl, state.options.assetBaseUrl, doc.path, urlRewrites(state)) : undefined;
  const snapshot = record(data.publicSnapshot);
  const meta = defined({
    id: t.id,
    name,
    description: str(data.description),
    sport: str(data.sport) ?? (data.sport === null ? null : undefined),
    format: FORMATS.has(String(data.format)) ? String(data.format) : 'single_elimination',
    status,
    state: str(data.state) ?? STATE_FOR_STATUS[status],
    startDate,
    endDate,
    registrationDeadline: iso(data.registrationDeadline),
    location: str(data.location),
    // Legacy check-in day keys were computed in America/Chicago (O17); keeping it keeps "today" stable.
    timezone: str(data.timezone) ?? state.options.defaultTimezone,
    maxParticipants: num(data.maxParticipants),
    settings: record(data.settings) ? (plain(data.settings ?? null) as Item) : {},
    orgId,
    createdBy: createdBy ?? 'migration',
    slug,
    archived: data.archived === true,
    archivedAt: iso(data.archivedAt),
    tournamentLogo: logo && rewritten ? defined({ url: rewritten.url, storagePath: rewritten.key ?? str(logo.storagePath), uploadedAt: iso(logo.uploadedAt) }) : data.tournamentLogo === null ? null : undefined,
    sponsors: sponsorsOf(state, data.sponsors, doc.path),
    publicSnapshot: publicSnapshotOf(snapshot, updatedAt, state),
    statsState: data.statsProcessed === true ? 'done' : undefined,
    organizerCount: organizerIds.size,
    ownerCount: createdBy ? 1 : 0,
    ver: 1,
    createdAt,
    updatedAt,
  });
  state.add({ ...keys.tournament(t.id), ...tournamentIndexKeys({ id: t.id, orgId, status, startDate }), type: 'Tournament', ...meta, venueId: t.id }, doc.path);
  // Transition 3a done at import: the venue has the tournament's id and its courts are written under it below, so the
  // projector and the API read them without waiting for a first court read (archived tournaments never get one).
  const venueName = str(data.location)?.trim() || `${str(data.name) ?? t.id} venue`;
  const venue = defined({ id: t.id, orgId, name: venueName, timezone: meta.timezone as string | undefined, ver: 1, createdAt, updatedAt });
  for (const item of venueItems(venue, { id: t.id, name: String(meta.name ?? venueName) })) state.add(item, doc.path);
  state.add({ ...keys.transition(t.id, '3a'), type: 'Transition', name: '3a', doneAt: createdAt, movedCourts: 0 }, doc.path);
  state.add({ ...keys.tournamentSlug(slug), type: 'SlugClaim', tournamentId: t.id, createdAt }, doc.path);
  for (const item of transformVolunteerAccess(t.id, data.volunteerAccess, updatedAt, state)) state.add(item, doc.path);
  state.mark(doc.path, 'mapped');

  // Workspace
  const categories = new Set<string>();
  for (const [id, c] of t.categories) {
    if (!c.doc || c.doc.data === null) {
      if (c.doc) state.mark(c.doc.path, 'ignored');
      continue;
    }
    if (transformCategory(t.id, c.doc, state)) categories.add(id);
  }
  for (const [id, c] of t.categories) {
    if (categories.has(id)) transformLevels(t, id, state);
    else for (const d of [...c.levels.values(), ...c.levelAssignments, ...(c.levelConfig ? [c.levelConfig] : [])]) state.reject(d.path, 'Level', 'orphan', `category ${id} was not imported`);
  }
  const players = transformPlayers(t, orgId, state);
  const { ids: registrations, persons } = transformRegistrations(t, categories, players, meta.timezone as string, state);
  // Rules for revision 1 come from the migrated tournament and category items, as the API resolves them.
  const settings = (meta.settings ?? {}) as Partial<ScoringConfig>;
  const rulesOf = (categoryId: string, stageId: string): ScoringConfig =>
    resolveMatchScoringConfig(settings, (state.items.get(`${keys.category(t.id, categoryId).PK}|${keys.category(t.id, categoryId).SK}`) ?? null) as CategoryScoringSource | null, stageId);
  const { matchStates } = transformBrackets(t, registrations, categories, createdAt, state, { personsOf: (r) => persons.get(r) ?? [], rulesOf });
  transformCourts(t, matchStates, state);
  transformLedger({ tournamentId: t.id, timeZone: meta.timezone as string, settings: meta.settings as Record<string, unknown> | undefined, matchStates, personsOf: (r) => persons.get(r) ?? [], createdAt }, state);
  // Decision 7: with no live match the slice 2a transition has nothing to repair, so it is marked done. With one live,
  // the marker is left out and the API's own repair claims the people on first load (not copied here).
  if (!matchStates.some((m) => m.status === 'in_progress')) {
    state.add({ ...keys.transition(t.id, '2a'), type: 'Transition', name: '2a', doneAt: createdAt }, doc.path);
  }
  transformFeeds(t, categories, state);
  // pending_score_events must be empty at the freeze (DDB 10.1); the validator blocks when it is not. An event that
  // failed (processingError), never completed and is older than the stale age is dead: reported, not blocking.
  const staleDays = state.options.staleScoreEventDays ?? DEFAULT_STALE_SCORE_EVENT_DAYS;
  const runAtMs = Date.parse(state.options.runAt);
  for (const d of t.pendingScoreEvents) {
    const data = dataOf(d);
    const status = str(data.status) ?? '(missing)';
    const ageDays = (runAtMs - Date.parse(createdAtOf(d, state))) / DAY_MS;
    const failed = data.processingError !== undefined && data.processingError !== null && data.processingError !== '';
    if (status !== 'completed' && failed && ageDays > staleDays) {
      state.reject(d.path, 'PendingScoreEvent', 'stale_pending_score_event', `status ${status}, ${Math.floor(ageDays)} days old, failed processing; not migrated`);
    } else state.reject(d.path, 'PendingScoreEvent', 'pending_score_event', 'the queue must be drained before the freeze');
  }
  void index;
  return { id: t.id, slug, matchStates: matchStates.length };
};

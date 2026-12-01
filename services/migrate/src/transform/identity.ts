// Users, orgs, global players and the root collections around them (DDB section 1 and 10.1).
//   users/{u}             -> User (no role, SEC-01) + UserContact (PII#CONTACT); the role goes to the O6 role report
//   organizations/{o}     -> Org (+ OrgSlugClaim rebuilt, SEC-10) and OrgMember items with adminCount in step
//   players/{p}           -> GlobalPlayer + GlobalPlayerContact + legacy STATS baseline + EmailClaim rebuilt (SEC-10)
//   mergeRequests, notifications, reviews, bugReports -> their items
//   orgSlugIndex, playerEmailIndex -> not copied (rebuilt); divergence from the rebuilt claims is reported
import {
  gsiKeys,
  globalPlayerItem,
  isClaimableEmail,
  keys,
  mergeRequestItem,
  normalizeEmail,
  orgMemberItem,
  reviewItem,
  SLUG_PATTERN,
  type GlobalPlayerRecord,
  type Item,
  type MergeRequestRecord,
  type ReviewRecord,
} from '@courtmastr/services-api';
import type { AuthAccount, SourceData, SourceDoc } from '../snapshot';
import { rewriteAssetUrl, type UrlRewrite } from '../storage';
import { bool, createdAtOf, dataOf, defined, isValidId, iso, maskEmail, MIGRATION_ACTOR, num, plain, record, str, updatedAtOf, type TransformState } from './common';
import type { OrgSource, SourceIndex } from './source-index';

export interface RoleEntry {
  readonly userId: string;
  readonly role: string;
  readonly displayName?: string;
  /** Full email: role-report.json only (kept out of git, stored in the migration bucket). */
  readonly email?: string;
  readonly createdAt?: string;
  readonly approved: boolean;
  /** Set when the role comes from the Firebase custom claims instead of users.role. */
  readonly source?: 'claims';
}

export interface RoleReport {
  readonly admins: RoleEntry[];
  readonly organizers: RoleEntry[];
  scorekeepers: number;
  readonly otherRoles: Record<string, number>;
  /** Tournament organizers that are not the creator: SEC-02 let anyone add themselves to organizerIds. */
  readonly nonCreatorOrganizers: { tournamentId: string; userId: string }[];
  readonly approvedAdminsWithoutUser: string[];
}

export const roleReport = (state: TransformState): RoleReport =>
  state.section<RoleReport>('roles', () => ({ admins: [], organizers: [], scorekeepers: 0, otherRoles: {}, nonCreatorOrganizers: [], approvedAdminsWithoutUser: [] }));

export const urlRewrites = (state: TransformState): UrlRewrite[] => state.section<UrlRewrite[]>('urlRewrites', () => []);

/** Email claims rebuilt from player data (SEC-10): normalized email -> player id. */
const emailClaims = (state: TransformState): Map<string, string> => state.section('emailClaims', () => new Map<string, string>());

// ------------------------------------------------------------------ users

const addRole = (roles: RoleReport, entry: RoleEntry): void => {
  if (entry.role === 'admin') roles.admins.push(entry);
  else if (entry.role === 'organizer') roles.organizers.push(entry);
  else if (entry.role === 'scorekeeper') roles.scorekeepers += 1;
  else roles.otherRoles[entry.role] = (roles.otherRoles[entry.role] ?? 0) + 1;
};

export const transformUsers = (index: SourceIndex, auth: readonly AuthAccount[], state: TransformState): Set<string> => {
  const accounts = new Map(auth.map((a) => [a.localId, a]));
  const approved = new Set(state.options.approvedAdmins ?? []);
  const roles = roleReport(state);
  const userIds = new Set<string>();
  for (const doc of index.users) {
    const id = doc.path.split('/')[1];
    if (!isValidId(id)) {
      state.reject(doc.path, 'User', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    const updatedAt = updatedAtOf(doc, createdAt);
    const account = accounts.get(id);
    const email = str(data.email) ?? account?.email;
    const displayName = str(data.displayName) ?? account?.displayName ?? 'CourtMastr user';
    const user: Item = defined({
      ...keys.user(id),
      ...gsiKeys.userList(createdAt, id),
      type: 'User',
      id,
      displayName,
      photoUrl: str(data.photoUrl) ?? str(data.photoURL),
      isActive: data.isActive !== false && account?.disabled !== true,
      activeOrgId: isValidId(data.activeOrgId) ? data.activeOrgId : undefined,
      lastLoginAt: iso(data.lastLoginAt),
      ver: 1,
      createdAt,
      updatedAt,
    });
    state.add(user, doc.path);
    if (email) {
      state.add(
        defined({ ...keys.userContact(id), type: 'UserContact', userId: id, email: normalizeEmail(email), phone: str(data.phone), ver: 1, createdAt, updatedAt }),
        doc.path,
      );
    } else state.warn('user_without_email', `user ${id} has no email in Firestore or Firebase Auth`, doc.path);
    state.mark(doc.path, 'mapped');
    userIds.add(id);

    const role = str(data.role) ?? 'player';
    const entry: RoleEntry = defined({ userId: id, role, displayName, email: email ? normalizeEmail(email) : undefined, createdAt, approved: approved.has(id) });
    addRole(roles, entry);
    // A role granted only by custom claims would otherwise vanish from the O6 decision.
    if (account?.claimRole && account.claimRole !== role) addRole(roles, { ...entry, role: account.claimRole, source: 'claims' });
  }
  for (const a of auth) {
    if (userIds.has(a.localId) || !a.claimRole) continue;
    addRole(roles, defined({ userId: a.localId, role: a.claimRole, displayName: a.displayName, email: a.email ? normalizeEmail(a.email) : undefined, createdAt: iso(a.createdAt && /^\d+$/.test(a.createdAt) ? Number(a.createdAt) : a.createdAt), approved: approved.has(a.localId), source: 'claims' as const }));
  }
  for (const uid of approved) if (!userIds.has(uid)) roles.approvedAdminsWithoutUser.push(uid);
  const withoutProfile = auth.filter((a) => !userIds.has(a.localId)).length;
  if (withoutProfile > 0) state.warn('auth_without_profile', `${withoutProfile} Firebase Auth accounts have no users doc (they create one with POST /me)`);
  return userIds;
};

// ------------------------------------------------------------------ orgs

const imageRef = (state: TransformState, url: unknown, path: unknown, uploadedAt: string, referencedBy: string): Item | undefined => {
  const raw = str(url);
  if (!raw) return undefined;
  const rewritten = rewriteAssetUrl(raw, state.options.assetBaseUrl, referencedBy, urlRewrites(state));
  return { url: rewritten.url, storagePath: rewritten.key ?? str(path) ?? '', uploadedAt };
};

/** Sponsor lists of orgs and tournaments: objects keep their fields (logo URL rewritten); legacy strings become names. */
export const sponsorsOf = (state: TransformState, value: unknown, referencedBy: string): Item[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  return value.map((entry, i) => {
    if (typeof entry === 'string') return { id: `sponsor-${i + 1}`, name: entry, logoUrl: '', displayOrder: i };
    const s = record(entry) ?? {};
    const logo = str(s.logoUrl);
    const rewritten = logo ? rewriteAssetUrl(logo, state.options.assetBaseUrl, referencedBy, urlRewrites(state)) : undefined;
    return defined({
      id: isValidId(s.id) ? s.id : `sponsor-${i + 1}`,
      name: str(s.name) ?? `Sponsor ${i + 1}`,
      logoUrl: rewritten?.url ?? '',
      logoPath: rewritten?.key ?? str(s.logoPath),
      website: str(s.website),
      displayOrder: num(s.displayOrder) ?? i,
    });
  });
};

const ORG_MEMBER_ROLES = new Set(['admin', 'organizer']);

const transformOrg = (org: OrgSource, userIds: ReadonlySet<string>, state: TransformState, slugs: Map<string, string>): void => {
  const doc = org.doc;
  if (!doc || doc.data === null) {
    for (const m of org.members) state.reject(m.path, 'OrgMember', 'orphan', `organizations/${org.id} has no document`);
    if (doc) state.mark(doc.path, 'ignored');
    return;
  }
  if (!isValidId(org.id)) {
    state.reject(doc.path, 'Org', 'invalid_id', org.id);
    for (const m of org.members) state.reject(m.path, 'OrgMember', 'invalid_id', `parent org ${org.id}`);
    return;
  }
  const data = dataOf(doc);
  const slug = str(data.slug);
  if (!slug || !SLUG_PATTERN.test(slug)) {
    state.reject(doc.path, 'Org', 'invalid_slug', slug ?? '(missing)');
    for (const m of org.members) state.reject(m.path, 'OrgMember', 'orphan', `org ${org.id} rejected`);
    return;
  }
  const createdAt = createdAtOf(doc, state);
  const updatedAt = updatedAtOf(doc, createdAt);
  let adminCount = 0;
  for (const m of org.members) {
    const userId = m.path.split('/')[3];
    const role = str(m.data?.role);
    if (!isValidId(userId)) {
      state.reject(m.path, 'OrgMember', 'invalid_id', userId);
      continue;
    }
    if (!role || !ORG_MEMBER_ROLES.has(role)) {
      state.reject(m.path, 'OrgMember', 'invalid_role', role ?? '(missing)');
      continue;
    }
    if (!userIds.has(userId)) state.warn('org_member_without_user', `org ${org.id} member ${userId} has no users doc`, m.path);
    if (role === 'admin') adminCount += 1;
    const joinedAt = iso(m.data?.joinedAt) ?? createdAt;
    state.add(orgMemberItem({ orgId: org.id, userId, role: role as 'admin' | 'organizer', addedBy: MIGRATION_ACTOR, now: joinedAt }), m.path);
    state.mark(m.path, 'mapped');
  }
  if (adminCount === 0) state.warn('org_without_admin', `org ${org.id} has no admin member (the owner names one before cutover)`, doc.path);
  const referencedBy = doc.path;
  const item: Item = defined({
    ...keys.org(org.id),
    ...gsiKeys.orgList(createdAt, org.id),
    type: 'Org',
    id: org.id,
    name: str(data.name) ?? slug,
    slug,
    contactEmail: str(data.contactEmail) ? normalizeEmail(String(data.contactEmail)) : undefined,
    timezone: str(data.timezone),
    about: str(data.about),
    website: str(data.website),
    city: str(data.city),
    foundedYear: num(data.foundedYear),
    socialLinks: record(data.socialLinks) ? plain(data.socialLinks ?? null) : undefined,
    logo: imageRef(state, data.logoUrl, data.logoPath, updatedAt, referencedBy),
    banner: imageRef(state, data.bannerUrl, data.bannerPath, updatedAt, referencedBy),
    sponsors: sponsorsOf(state, data.sponsors, referencedBy) ?? [],
    suspended: bool(data.suspended),
    suspendedAt: iso(data.suspendedAt),
    suspendedBy: str(data.suspendedBy),
    adminCount,
    createdBy: str(data.createdBy) ?? MIGRATION_ACTOR,
    ver: 1,
    createdAt,
    updatedAt,
  });
  state.add(item, doc.path);
  const holder = slugs.get(slug);
  if (holder) {
    state.reject(doc.path, 'OrgSlugClaim', 'slug_collision', `org slug ${slug} is used by ${holder} and ${org.id}`);
    return;
  }
  slugs.set(slug, org.id);
  state.add({ ...keys.orgSlug(slug), type: 'OrgSlugClaim', orgId: org.id, createdAt }, doc.path);
  state.mark(doc.path, 'mapped');
};

export const transformOrgs = (index: SourceIndex, userIds: ReadonlySet<string>, state: TransformState): Set<string> => {
  const slugs = new Map<string, string>();
  for (const org of [...index.orgs.values()].sort((a, b) => a.id.localeCompare(b.id))) transformOrg(org, userIds, state, slugs);
  // The legacy index is not copied (SEC-10: any signed-in user could write it); report where it disagrees.
  const divergent = index.orgSlugIndex.filter((d) => slugs.get(d.path.split('/')[1]) !== str(d.data?.orgId)).length;
  for (const d of index.orgSlugIndex) state.mark(d.path, 'rebuilt');
  state.section('orgSlugIndex', () => ({ legacyEntries: index.orgSlugIndex.length, rebuiltClaims: slugs.size, divergent }));
  return new Set(slugs.values());
};

// ------------------------------------------------------------------ global players

const IDENTITY = new Set(['active', 'merged', 'pending_merge']);

/** Reference counts moved from a merged duplicate to its survivor (reported per merge). */
export interface RepointCounts {
  tournamentPlayers: number;
  tournamentPlayersMerged: number;
  registrations: number;
  mergeRequests: number;
  mergedIntoPointers: number;
  emailIndex: number;
}

/** One duplicate global player folded into the survivor (same normalised email and name, not two users). */
export interface PlayerMerge {
  readonly survivorId: string;
  readonly loserId: string;
  /** Masked (`maskEmail`): the report may be shared. */
  readonly email?: string;
  /** Fields where the two docs disagreed; the survivor's value is kept. */
  readonly differs: string[];
  readonly repointed: RepointCounts;
  /** Tournament player rows of the loser folded into the survivor's row in the same tournament. */
  readonly tournamentRows: { tournamentId: string; loserRowId: string; survivorRowId: string }[];
}

/** Loser global player id -> its merge (internal lookup; the report shows the `mergedPlayers` list). */
export const playerMerges = (state: TransformState): Map<string, PlayerMerge> => state.section('playerAliases', () => new Map<string, PlayerMerge>());

/** `<tournamentId>/<loser row id>` -> the survivor's row in that tournament (internal lookup). */
export const rosterAliases = (state: TransformState): Map<string, { survivorRowId: string; merge: PlayerMerge }> =>
  state.section('rosterAliases', () => new Map<string, { survivorRowId: string; merge: PlayerMerge }>());

/** First and last name with case, whitespace and diacritics folded. */
export const normalizedName = (first: unknown, last: unknown): string =>
  `${str(first) ?? ''} ${str(last) ?? ''}`
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Why a legacy player-to-user link is not carried over (SEC-10 / AUD-010: any legacy user could write `userId` on a new player doc). */
export type UntrustedLinkReason = 'no_auth_account' | 'unverified_email' | 'email_mismatch' | 'no_email' | 'global_player_unproven' | 'row_merged';

export interface UntrustedPlayerLink {
  readonly playerId: string;
  readonly userId: string;
  readonly reason: UntrustedLinkReason;
  /** Set for a tournament roster row (#318); absent for a global player. */
  readonly tournamentId?: string;
}

/** Every dropped legacy link, global or roster, by id: the dry-run report lists them and counts them by reason. */
export const untrustedLinks = (state: TransformState): UntrustedPlayerLink[] => state.section<UntrustedPlayerLink[]>('untrustedPlayerLinks', () => []);
/** Internal: global player id -> the proven user link it imports with (roster rows of that player may keep the same user). */
export const trustedGlobalLinks = (state: TransformState): Map<string, string> => state.section('trustedGlobalLinks', () => new Map<string, string>());
/** Internal: Firebase Auth accounts by uid, for roster link checks. */
export const authAccounts = (state: TransformState): Map<string, AuthAccount> => state.section('authAccounts', () => new Map<string, AuthAccount>());

/**
 * The user a legacy player doc may stay linked to. Legacy rules let any signed-in user create a player doc with any
 * email and their own uid, so the link is kept only when Firebase Auth proves that user owns the player's email: the
 * account email is verified and equal, or a Google identity of the account carries it. A player without an email has
 * nothing that proves the link (#321), so it is dropped too. An unverified account email is not proof (#320): the
 * player keeps its email claim, and the owner relinks by verified email after signing in on AWS.
 */
export const trustedLink = (
  userId: string | undefined,
  playerEmail: string | undefined,
  accounts: ReadonlyMap<string, AuthAccount>,
): { readonly userId?: string; readonly reason?: UntrustedLinkReason } => {
  if (!userId) return {};
  if (!playerEmail) return { reason: 'no_email' };
  const account = accounts.get(userId);
  if (!account) return { reason: 'no_auth_account' };
  const google = (account.providerUserInfo ?? []).some((p) => p.providerId === 'google.com' && p.email !== undefined && normalizeEmail(p.email) === playerEmail);
  if (google) return { userId };
  if (!account.email || normalizeEmail(account.email) !== playerEmail) return { reason: 'email_mismatch' };
  return account.emailVerified === true ? { userId } : { reason: 'unverified_email' };
};

interface MergeCandidate {
  readonly id: string;
  readonly name: string;
  /** The proven link only (trustedLink). */
  readonly userId?: string;
  /** The raw legacy userId: never a link, only a merge blocker when two docs disagree (#319). */
  readonly rawUserId?: string;
  /** Every field the doc carries except its id, link, verified flag, email and timestamps (#319). */
  readonly fingerprint: string;
}

/** Fields left out of the merge fingerprint: the link and email are compared on their own, timestamps never decide. */
const FINGERPRINT_SKIP = new Set(['id', 'userId', 'isVerified', 'email', 'emailNormalized', 'createdAt', 'updatedAt']);

/** Key-order-independent JSON of a value. */
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

const fingerprintOf = (data: SourceData): string =>
  stableJson(Object.fromEntries(Object.entries(plain(data) as Record<string, unknown>).filter(([k, v]) => !FINGERPRINT_SKIP.has(k) && v !== undefined)));

/**
 * Duplicate global players sharing a normalised email. Legacy rules let any signed-in user write any player doc, so
 * nothing in a doc can pick a winner (#319): the email index, createdAt, registration counts and the id are client
 * written, and a proven link only shows that an account owns the email, not who wrote the doc. Duplicates merge only
 * when the choice changes nothing:
 *   - every carried field is identical (fingerprintOf: name spelling, skill, stats, phone, isActive, createdBy, ...);
 *   - at most one doc of the group has a proven link (it survives), and with none the raw legacy userIds agree (the
 *     smallest id survives, and the raw userId never becomes a link).
 * Any other duplicate keeps the blocking email_collision. Returns the claim owner per email.
 */
const planPlayerMerges = (index: SourceIndex, accounts: ReadonlyMap<string, AuthAccount>, state: TransformState): Map<string, string> => {
  const groups = new Map<string, MergeCandidate[]>();
  for (const doc of index.globalPlayers) {
    const id = doc.path.split('/')[1];
    const data = doc.data;
    if (!data || !isValidId(id) || str(data.identityStatus) === 'merged') continue;
    const email = str(data.email) ?? str(data.emailNormalized);
    const normalized = email ? normalizeEmail(email) : undefined;
    if (!normalized || !isClaimableEmail(normalized)) continue;
    const group = groups.get(normalized) ?? [];
    group.push({
      id,
      name: normalizedName(data.firstName, data.lastName),
      userId: trustedLink(isValidId(data.userId) ? data.userId : undefined, normalized, accounts).userId,
      rawUserId: isValidId(data.userId) ? data.userId : undefined,
      fingerprint: fingerprintOf(data),
    });
    groups.set(normalized, group);
  }
  const merges = playerMerges(state);
  const owners = new Map<string, string>();
  for (const [email, group] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.length < 2) continue;
    group.sort((a, b) => Number(Boolean(b.userId)) - Number(Boolean(a.userId)) || a.id.localeCompare(b.id));
    const survivor = group[0];
    owners.set(email, survivor.id);
    // Two proven docs (even for the same account) give no safe winner: all of them stay collisions.
    if (group.filter((c) => c.userId).length > 1) continue;
    const proven = Boolean(survivor.userId);
    for (const other of group.slice(1)) {
      if (other.name === '' || other.fingerprint !== survivor.fingerprint) continue;
      if (!proven && other.rawUserId !== survivor.rawUserId) continue;
      const differs: string[] = [];
      merges.set(other.id, {
        survivorId: survivor.id,
        loserId: other.id,
        ...(maskEmail(email) ? { email: maskEmail(email) } : {}),
        differs,
        repointed: { tournamentPlayers: 0, tournamentPlayersMerged: 0, registrations: 0, mergeRequests: 0, mergedIntoPointers: 0, emailIndex: 0 },
        tournamentRows: [],
      });
    }
  }
  if (merges.size > 0) state.section('mergedPlayers', () => [...merges.values()]);
  return owners;
};

/** The survivor id for a merged duplicate, the id itself otherwise. */
export const survivorOf = (state: TransformState, id: string): string => playerMerges(state).get(id)?.survivorId ?? id;

export const transformGlobalPlayers = (index: SourceIndex, userIds: ReadonlySet<string>, auth: readonly AuthAccount[], state: TransformState): Set<string> => {
  const claims = emailClaims(state);
  const accounts = authAccounts(state);
  for (const a of auth) accounts.set(a.localId, a);
  const owners = planPlayerMerges(index, accounts, state);
  const merges = playerMerges(state);
  const ids = new Set<string>();
  const sorted = [...index.globalPlayers].sort((a, b) => a.path.localeCompare(b.path));
  // Active identities claim first, so a merged duplicate never takes an email from the identity it merged into.
  sorted.sort((a, b) => Number(str(a.data?.identityStatus) === 'merged') - Number(str(b.data?.identityStatus) === 'merged'));
  for (const doc of sorted) {
    const id = doc.path.split('/')[1];
    if (!isValidId(id)) {
      state.reject(doc.path, 'GlobalPlayer', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    const updatedAt = updatedAtOf(doc, createdAt);
    const email = str(data.email) ?? str(data.emailNormalized);
    const normalized = email ? normalizeEmail(email) : undefined;
    const merge = merges.get(id);
    // A merged duplicate becomes a merged identity of its survivor (the shape the legacy merge flow left behind).
    const identityStatus = merge ? 'merged' : ((IDENTITY.has(String(data.identityStatus)) ? data.identityStatus : 'active') as GlobalPlayerRecord['identityStatus']);
    let claim: string | undefined;
    if (normalized && identityStatus !== 'merged') {
      const owner = owners.get(normalized);
      if (!isClaimableEmail(normalized)) state.warn('unclaimable_email', `player ${id} email ${maskEmail(normalized)} cannot be a claim key`, doc.path);
      else if (owner && owner !== id) {
        state.reject(doc.path, 'EmailClaim', 'email_collision', `${maskEmail(normalized)} is used by players ${owner} and ${id}`);
      } else if (claims.has(normalized)) {
        state.reject(doc.path, 'EmailClaim', 'email_collision', `${maskEmail(normalized)} is used by players ${claims.get(normalized)} and ${id}`);
      } else {
        claims.set(normalized, id);
        claim = normalized;
      }
    }
    // A merged duplicate gives up its user link: the survivor holds it (the gate allows only the same user).
    const legacyUserId = isValidId(data.userId) ? data.userId : undefined;
    const link = trustedLink(legacyUserId, normalized, accounts);
    if (legacyUserId && link.reason) {
      // Imported unlinked: the real owner claims the player on AWS with a verified email.
      untrustedLinks(state).push({ playerId: id, userId: legacyUserId, reason: link.reason });
      state.warn('player_link_untrusted', `player ${id} drops its link to user ${legacyUserId}: ${link.reason}`, doc.path);
    }
    const userId = merge ? undefined : link.userId;
    if (userId) trustedGlobalLinks(state).set(id, userId);
    const legacyMergedInto = isValidId(data.mergedIntoPlayerId) ? data.mergedIntoPlayerId : undefined;
    const pointed = legacyMergedInto ? merges.get(legacyMergedInto) : undefined;
    if (pointed) pointed.repointed.mergedIntoPointers += 1;
    const record: GlobalPlayerRecord = defined({
      id,
      firstName: str(data.firstName) ?? '',
      lastName: str(data.lastName) ?? '',
      skillLevel: num(data.skillLevel) ?? null,
      userId: userId ?? null,
      isActive: data.isActive !== false,
      // Verified means linked to a proven owner; the legacy flag alone was writable by anyone.
      isVerified: data.isVerified === true && userId !== undefined,
      identityStatus,
      mergedIntoPlayerId: merge ? merge.survivorId : legacyMergedInto ? survivorOf(state, legacyMergedInto) : null,
      emailClaim: claim,
      createdBy: str(data.createdBy) ?? MIGRATION_ACTOR,
      ver: 1,
      createdAt,
      updatedAt,
    });
    state.add(globalPlayerItem(record), doc.path);
    if (email || str(data.phone)) {
      state.add(defined({ ...keys.globalPlayerContact(id), type: 'GlobalPlayerContact', playerId: id, email: normalized, phone: str(data.phone) }), doc.path);
    }
    if (claim) state.add({ ...keys.emailClaim(claim), type: 'EmailClaim', playerId: id, claimedAt: createdAt }, doc.path);
    const stats = record_(data.stats);
    // Legacy baseline (DDB 10.1): copied once; later tournaments add TSTAT# contributions on top of it.
    state.add({ ...keys.globalPlayerStats(id), type: 'GlobalPlayerStats', playerId: id, source: 'legacy', stats: stats ?? { overall: zeroTotals() }, legacyBaseline: stats ?? { overall: zeroTotals() }, updatedAt }, doc.path);
    if (userId) {
      if (!userIds.has(userId)) state.warn('player_user_missing', `player ${id} links user ${userId}, which has no users doc`, doc.path);
      state.add({ ...keys.userPlayerLink(userId, id), type: 'UserPlayerLink', userId, playerId: id, linkedAt: updatedAt }, doc.path);
    }
    ids.add(id);
    if (state.outcomes.get(doc.path) !== 'rejected') state.mark(doc.path, merge ? 'merged' : 'mapped');
  }
  let divergent = 0;
  for (const d of index.playerEmailIndex) {
    const target = str(d.data?.playerId);
    const merge = target ? merges.get(target) : undefined;
    if (merge) merge.repointed.emailIndex += 1;
    if (claims.get(normalizeEmail(decodeURIComponent(d.path.split('/')[1]))) !== (target ? survivorOf(state, target) : target)) divergent += 1;
    state.mark(d.path, 'rebuilt');
  }
  state.section('playerEmailIndex', () => ({ legacyEntries: index.playerEmailIndex.length, rebuiltClaims: claims.size, divergent }));
  return ids;
};

const zeroTotals = (): Item => ({ wins: 0, losses: 0, gamesPlayed: 0, tournamentsPlayed: 0 });
const record_ = (value: unknown): Item | undefined => {
  const r = record(value);
  return r ? (plain(r) as Item) : undefined;
};

// ------------------------------------------------------------------ root collections

const MERGE_STATUSES = new Set(['pending', 'approved', 'rejected', 'completed']);
const MERGE_ROLES = new Set(['player', 'organizer', 'admin']);
const REVIEW_STATUSES = new Set(['pending', 'approved', 'rejected']);
const NOTIFICATION_TTL_DAYS = 90;

export const transformMergeRequests = (index: SourceIndex, state: TransformState): void => {
  for (const doc of index.mergeRequests) {
    const id = doc.path.split('/')[1];
    const data = dataOf(doc);
    const source = data.sourcePlayerId;
    const target = data.targetPlayerId;
    const requestedBy = data.requestedBy;
    if (![id, source, target, requestedBy].every(isValidId)) {
      state.reject(doc.path, 'MergeRequest', 'invalid_id', 'id, sourcePlayerId, targetPlayerId and requestedBy must be ids');
      continue;
    }
    // A request between a merged pair keeps its ids (history); any other side moves to the survivor.
    const [from, to] = [survivorOf(state, source as string), survivorOf(state, target as string)];
    const repoint = from !== to;
    for (const [before, after] of [[source, from], [target, to]] as const) {
      if (repoint && before !== after) (playerMerges(state).get(before as string) as PlayerMerge).repointed.mergeRequests += 1;
    }
    const createdAt = createdAtOf(doc, state);
    const status = MERGE_STATUSES.has(String(data.status)) ? (data.status as MergeRequestRecord['status']) : 'pending';
    const record: MergeRequestRecord = defined({
      id,
      sourcePlayerId: repoint ? from : (source as string),
      targetPlayerId: repoint ? to : (target as string),
      requestedBy: requestedBy as string,
      requestedByRole: (MERGE_ROLES.has(String(data.requestedByRole)) ? data.requestedByRole : 'player') as MergeRequestRecord['requestedByRole'],
      status,
      reason: str(data.reason) ?? null,
      reviewedBy: str(data.reviewedBy) ?? null,
      reviewedAt: iso(data.reviewedAt) ?? null,
      completedAt: iso(data.completedAt) ?? null,
      conflictingUserIds: data.conflictingUserIds === true,
      conflictOverrideConfirmed: bool(data.conflictOverrideConfirmed),
      ver: 1,
      createdAt,
      updatedAt: updatedAtOf(doc, createdAt),
    }) as MergeRequestRecord;
    state.add(mergeRequestItem(record), doc.path);
    state.add({ ...keys.userMergeRequest(requestedBy as string, createdAt, id), type: 'UserMergeRequest', userId: requestedBy, mergeRequestId: id, createdAt }, doc.path);
    state.mark(doc.path, 'mapped');
  }
};

export const transformNotifications = (index: SourceIndex, state: TransformState): void => {
  const runAtMs = Date.parse(state.options.runAt);
  let expired = 0;
  for (const doc of index.notifications) {
    const id = doc.path.split('/')[1];
    const data = dataOf(doc);
    if (!isValidId(id) || !isValidId(data.userId)) {
      state.reject(doc.path, 'Notification', 'invalid_id', 'id and userId must be ids');
      continue;
    }
    const createdAt = createdAtOf(doc, state);
    const expiresAt = Math.floor(Date.parse(createdAt) / 1000) + NOTIFICATION_TTL_DAYS * 86_400;
    if (expiresAt * 1000 < runAtMs) {
      // Past the 90-day TTL (O13): DynamoDB would delete it on arrival.
      expired += 1;
      state.mark(doc.path, 'ignored');
      continue;
    }
    state.add(
      defined({
        ...keys.notification(data.userId, createdAt, id),
        type: 'Notification',
        id,
        userId: data.userId,
        notificationType: str(data.type) ?? 'announcement',
        title: str(data.title) ?? '',
        message: str(data.message) ?? '',
        data: record(data.data) ? plain(data.data ?? null) : undefined,
        read: data.read === true,
        createdAt,
        expiresAt,
      }),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
  if (expired > 0) state.warn('notifications_expired', `${expired} notifications are older than ${NOTIFICATION_TTL_DAYS} days and were not imported`);
};

export const transformReviews = (index: SourceIndex, state: TransformState): void => {
  for (const doc of index.reviews) {
    const id = doc.path.split('/')[1];
    if (!isValidId(id)) {
      state.reject(doc.path, 'Review', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    const record = defined({
      id,
      status: REVIEW_STATUSES.has(String(data.status)) ? data.status : 'pending',
      rating: num(data.rating) ?? 5,
      quote: str(data.quote) ?? '',
      displayName: str(data.displayName) ?? 'Anonymous',
      organization: str(data.organization),
      source: data.source === 'authenticated' ? 'authenticated' : 'public',
      submitterUserId: isValidId(data.submitterUserId) ? data.submitterUserId : null,
      submitterEmail: str(data.submitterEmail) ? normalizeEmail(String(data.submitterEmail)) : null,
      tournamentId: isValidId(data.tournamentId) ? data.tournamentId : undefined,
      tournamentName: str(data.tournamentName),
      isFeatured: bool(data.isFeatured),
      moderationNote: str(data.moderationNote),
      moderatedByUserId: str(data.moderatedByUserId),
      moderatedAt: iso(data.moderatedAt),
      ver: 1,
      createdAt,
      updatedAt: updatedAtOf(doc, createdAt),
    }) as unknown as ReviewRecord;
    state.add(reviewItem(record), doc.path);
    state.mark(doc.path, 'mapped');
  }
};

export const transformBugReports = (index: SourceIndex, state: TransformState): void => {
  for (const doc of index.bugReports) {
    const id = doc.path.split('/')[1];
    if (!isValidId(id)) {
      state.reject(doc.path, 'BugReport', 'invalid_id', id);
      continue;
    }
    const data = dataOf(doc);
    const createdAt = createdAtOf(doc, state);
    const screenshot = str(data.screenshotUrl) ?? str(data.screenshotPath);
    const located = screenshot ? rewriteAssetUrl(screenshot, state.options.assetBaseUrl, doc.path, []) : undefined;
    state.add(
      defined({
        ...keys.bugReport(id),
        ...gsiKeys.bugReportList(createdAt, id),
        type: 'BugReport',
        id,
        status: str(data.status) ?? 'received',
        description: str(data.description) ?? '',
        pageUrl: str(data.pageUrl) ?? str(data.url),
        browserInfo: str(data.browserInfo) ?? str(data.userAgent),
        reporterUserId: isValidId(data.userId) ? data.userId : isValidId(data.reporterUserId) ? data.reporterUserId : undefined,
        // Screenshots are private (bug-screenshots/ prefix): only the key is kept, never a public URL.
        screenshotKey: located?.key ?? (screenshot ? screenshotKeyOf(screenshot) : undefined),
        githubIssueNumber: num(data.githubIssueNumber),
        githubIssueUrl: str(data.githubIssueUrl),
        createdAt,
        updatedAt: updatedAtOf(doc, createdAt),
      }),
      doc.path,
    );
    state.mark(doc.path, 'mapped');
  }
};

/** bug-reports/<uid>/<file> (a storage path or a download URL of one) -> bug-screenshots/<uid>/<file>. */
const screenshotKeyOf = (value: string): string | undefined => {
  const m = /bug-reports(?:%2F|\/)([A-Za-z0-9_-]+)(?:%2F|\/)([A-Za-z0-9_.-]+)/.exec(value);
  return m ? `bug-screenshots/${m[1]}/${m[2]}` : undefined;
};

export type { SourceDoc };

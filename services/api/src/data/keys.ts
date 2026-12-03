// Key builders for the single table, exactly as in docs/architecture/aws/DYNAMODB_DESIGN.md section 1.
// Every ID is checked against the ID pattern before it becomes part of a key, so a `#` (or anything else)
// can never let a caller reach another key prefix (DDB section 0.4, SEC-08, SEC-13).

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** Cognito subs are UUIDs; local personas use ID-shaped subs. */
const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Join and player codes: upper-case letters and digits without the look-alikes 0, O, 1, I and L. */
export const SHORT_CODE_PATTERN = /^[A-HJKMNP-Z2-9]{6,10}$/;
/** Idempotency keys are UUIDs (spec `format: uuid`). */
const IDEMPOTENCY_KEY_PATTERN = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
/** Principal and subject segments: IDs joined with ':' (e.g. `vol:<sessionId>`), never '#'. */
const SEGMENT_PATTERN = /^[A-Za-z0-9_:.-]{1,200}$/;
/** ISO-8601 UTC timestamps and dates used inside sort keys. */
const SORTABLE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?$/;

export class KeyPartError extends Error {
  constructor(kind: string, value: unknown) {
    super(`Invalid ${kind} for a key: ${JSON.stringify(value)}`);
    this.name = 'KeyPartError';
  }
}

const check = (kind: string, pattern: RegExp, value: string): string => {
  if (typeof value !== 'string' || !pattern.test(value)) throw new KeyPartError(kind, value);
  return value;
};

export const id = (value: string): string => check('id', ID_PATTERN, value);
/** WsChannel (spec): `tournament/{id}` or `match/{id}/{id}`. */
export const WS_CHANNEL_PATTERN = /^(tournament\/[A-Za-z0-9_-]{1,64}|match\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64})$/;
const wsChannel = (value: string): string => check('channel', WS_CHANNEL_PATTERN, value);
/** API Gateway connection ids are base64-ish (`L0SM9cOFvHcCIhw=`); the local runner uses ID-shaped ids. */
const wsConnectionId = (value: string): string => check('connection id', /^[A-Za-z0-9_=+-]{1,128}$/, value);
const slug = (value: string): string => check('slug', SLUG_PATTERN, value);
const sub = (value: string): string => check('sub', SUB_PATTERN, value);
const segment = (value: string): string => check('segment', SEGMENT_PATTERN, value);
const time = (value: string): string => check('timestamp', SORTABLE_TIME_PATTERN, value);
/** A venue-local calendar date, YYYY-MM-DD (ledger day). */
const day = (value: string): string => check('day', /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, value);
/** Bracket scope token `S#<categoryId|_>#<levelId|_>` (DDB 4.1). */
const SCOPE_PATTERN = /^S#(?:[A-Za-z0-9_-]{1,64})#(?:[A-Za-z0-9_-]{1,64})$/;
export const scopeToken = (value: string): string => check('scope', SCOPE_PATTERN, value);

/**
 * Normalized emails inside EMAIL# claim keys: no whitespace, one '@', RFC 5321 part lengths. A schema-valid email may
 * contain '#' or '%', so both are percent-encoded (an injective mapping) and the key never carries a raw '#' (CP-122).
 */
const EMAIL_KEY_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}$/;
/** True when the normalized email can become an EMAIL# claim key (callers answer 422 otherwise, never a 500). */
export const isClaimableEmail = (value: string): boolean => typeof value === 'string' && EMAIL_KEY_PATTERN.test(value);
const email = (value: string): string => check('email', EMAIL_KEY_PATTERN, value).replace(/%/g, '%25').replace(/#/g, '%23');
/** Check-in day keys (YYYY-MM-DD in the tournament timezone, O17). */
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const dateKey = (value: string): string => check('date key', DATE_KEY_PATTERN, value);

/** Bib numbers are positive integers; the key pads them so BIB# items sort by number. */
const bibNumber = (n: number): string => {
  if (!Number.isInteger(n) || n < 1 || n > 99999) throw new KeyPartError('bib', String(n));
  return String(n).padStart(5, '0');
};
/** GSI3 directory bucket: the first letter of the lower-cased last name, or '#' for anything else (AP16). */
export const directoryLetter = (lastName: string): string => {
  const first = lastName.normalize('NFKD').trim().charAt(0).toLowerCase();
  return /^[a-z]$/.test(first) ? first : '#';
};
/** Sort-key text for the directory: lower-case, accents stripped, '#' removed (it separates the key parts). */
export const directoryText = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[#\s]+/g, ' ')
    .trim()
    .slice(0, 80);

/** Partner system names and partner IDs (spec ExternalSystem / ExternalId): never a '#', so never another key prefix. */
export const EXTERNAL_SYSTEM_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const externalSystem = (value: string): string => check('external system', EXTERNAL_SYSTEM_PATTERN, value);
const externalIdPart = (value: string): string => check('external id', EXTERNAL_ID_PATTERN, value);
export type ExternalEntityKey = 'tournament' | 'court' | 'registration' | 'player';
const externalEntity = (value: string): ExternalEntityKey => {
  if (value !== 'tournament' && value !== 'court' && value !== 'registration' && value !== 'player') throw new KeyPartError('external entity', value);
  return value;
};

export type VolunteerRoleKey = 'scorekeeper' | 'checkin';
const volunteerRole = (value: string): VolunteerRoleKey => {
  if (value !== 'scorekeeper' && value !== 'checkin') throw new KeyPartError('volunteer role', value);
  return value;
};

export interface TableKey {
  readonly PK: string;
  readonly SK: string;
}

export const GSI = {
  /** Adjacency / inverse (AP2, AP3, AP7, AP17). */
  GSI1: 'GSI1',
  /** Sparse status, queue and admin lists (AP4, AP8, AP10, AP14, AP18, AP19, AP29). */
  GSI2: 'GSI2',
  /** Public-safe player directory, INCLUDE projection (AP16). */
  GSI3: 'GSI3',
} as const;

export const keys = {
  // ---- users (USER#u partition)
  user: (u: string): TableKey => ({ PK: `USER#${id(u)}`, SK: 'PROFILE' }),
  userContact: (u: string): TableKey => ({ PK: `USER#${id(u)}`, SK: 'PII#CONTACT' }),
  userPartition: (u: string): string => `USER#${id(u)}`,
  userPlayerLinkPrefix: 'PLAYER#',
  cognitoLink: (cognitoSub: string): TableKey => ({ PK: `COGNITO#${sub(cognitoSub)}`, SK: 'LINK' }),
  /** Account deletion tombstone for a user id (no PII): POST /me refuses to rebuild a deleted account (DELETE /me). */
  deletedUser: (u: string): TableKey => ({ PK: `DELETED#${id(u)}`, SK: 'USER' }),

  // ---- tournaments (TOURN#t partition)
  tournament: (t: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: 'META' }),
  tournamentPartition: (t: string): string => `TOURN#${id(t)}`,
  tournamentMember: (t: string, u: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `MEMBER#${id(u)}` }),
  memberPrefix: 'MEMBER#',
  tournamentSlug: (s: string): TableKey => ({ PK: `TSLUG#${slug(s)}`, SK: 'CLAIM' }),
  /** TJOIN#code / CLAIM: the short tournament join code volunteers type on the mobile PIN screen (workspace/join-codes). */
  tournamentJoinCode: (code: string): TableKey => ({ PK: `TJOIN#${check('join code', SHORT_CODE_PATTERN, code)}`, SK: 'CLAIM' }),
  /** TOURN#t / PCODE#p: the player code of a roster entry (workspace/player-links); the reverse of the PCODE claim. */
  playerLinkCode: (t: string, p: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PCODE#${id(p)}` }),
  /** PCODE#code / CLAIM: a player code names one roster entry (redeemed with POST /me/player-links). */
  playerLinkCodeClaim: (code: string): TableKey => ({ PK: `PCODE#${check('player code', SHORT_CODE_PATTERN, code)}`, SK: 'CLAIM' }),
  tournamentLogPartition: (t: string): string => `TOURN#${id(t)}#LOG`,
  auditEntry: (t: string, at: string, entryId: string): TableKey => ({ PK: `TOURN#${id(t)}#LOG`, SK: `AUDIT#${time(at)}#${id(entryId)}` }),
  alert: (t: string, at: string, alertId: string): TableKey => ({ PK: `TOURN#${id(t)}#LOG`, SK: `ALERT#${time(at)}#${id(alertId)}` }),
  /** VolunteerSecret: PIN hash, revision and lockout of one volunteer role. Never projected by any read (SEC-05). */
  volunteerSecret: (t: string, role: VolunteerRoleKey): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PRIVATE#VOL#${volunteerRole(role)}` }),
  /** VolunteerSession: id + revision only; the token itself is never stored (SEC-04). */
  volunteerSession: (t: string, sessionId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `VSESS#${id(sessionId)}` }),
  volunteerSessionPrefix: 'VSESS#',

  // ---- tournament workspace (TOURN#t partition; minimal E6 prerequisites, completed in E5)
  category: (t: string, c: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `CAT#${id(c)}` }),
  categoryPrefix: 'CAT#',
  level: (t: string, c: string, l: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `LEVEL#${id(c)}#${id(l)}` }),
  levelPrefix: (c: string): string => `LEVEL#${id(c)}#`,
  levelAssignment: (t: string, c: string, r: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `LVLASG#${id(c)}#${id(r)}` }),
  levelAssignmentPrefix: (c: string): string => `LVLASG#${id(c)}#`,
  levelConfig: (t: string, c: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `LVLCFG#${id(c)}` }),
  /** Before transition 3a a court lived in its tournament's partition; only the transition reads this key. */
  legacyCourt: (t: string, courtId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `COURT#${id(courtId)}` }),
  courtPrefix: 'COURT#',
  player: (t: string, p: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PLAYER#${id(p)}` }),
  playerPrefix: 'PLAYER#',
  playerContact: (t: string, p: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PII#PLAYER#${id(p)}` }),
  registration: (t: string, r: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `REG#${id(r)}` }),
  registrationPrefix: 'REG#',
  regLink: (t: string, r: string, p: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `REGLINK#${id(r)}#${id(p)}` }),
  regLinkPrefix: (r: string): string => `REGLINK#${id(r)}#`,
  /** One check-in item per registration per tournament-local day (COR-07, COR-15). */
  /** One attendance item per person (global player) per tournament-local day: the only check-in authority (slice 2a). */
  attendance: (t: string, day: string, personId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `ATT#${dateKey(day)}#${id(personId)}` }),
  attendanceDayPrefix: (day: string): string => `ATT#${dateKey(day)}#`,
  attendancePrefix: 'ATT#',
  /** A league session (spec 05): lineup, result counter, standings snapshots. */
  leagueSession: (t: string, s: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `SESSION#${id(s)}` }),
  leagueSessionPrefix: 'SESSION#',
  /** Marks a one-time data transition as done for the tournament (e.g. `2a`: legacy check-ins and bibs moved). */
  transition: (t: string, name: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `TRANSITION#${id(name)}` }),
  /** When the players of a match were last notified of a call (dedupe of match_ready per match). */
  callNotice: (t: string, matchId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `CALLNOTICE#${id(matchId)}` }),
  /** BIB#n names the person holding bib n in the tournament; PERSONBIB#p is the reverse (one bib per person). */
  bib: (t: string, n: number): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `BIB#${bibNumber(n)}` }),
  bibPrefix: 'BIB#',
  personBib: (t: string, personId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PERSONBIB#${id(personId)}` }),
  /** A venue display (spec 01): label, SHA-256 of its key, revocation. */
  display: (t: string, displayId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `DISPLAY#${id(displayId)}` }),
  displayPrefix: 'DISPLAY#',
  /** Active display count of a tournament, conditioned against the free limit on create. */
  displayCounter: (t: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: 'DISPLAYS' }),
  personBibPrefix: 'PERSONBIB#',
  announcement: (t: string, a: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `ANN#${id(a)}` }),
  announcementPrefix: 'ANN#',
  /** TBD placeholder rows of the public schedule (DDB section 1: `tournaments/{t}/tbdSchedule/{id}`). */
  tbdEntry: (t: string, e: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `TBD#${id(e)}` }),
  tbdPrefix: 'TBD#',
  playerContactPrefix: 'PII#PLAYER#',
  activityPrefix: 'ACT#',
  auditPrefix: 'AUDIT#',
  alertPrefix: 'ALERT#',

  // ---- brackets (TOURN#t#BRKT partition, DDB section 4.1)
  bracketPartition: (t: string): string => `TOURN#${id(t)}#BRKT`,
  /** Immutable API match id -> {scope, bracketMatchId} (AP28). */
  matchRef: (t: string, matchId: string): TableKey => ({ PK: `TOURN#${id(t)}#BRKT`, SK: `MREF#${id(matchId)}` }),
  /**
   * A legacy tournament-root `match_scores` doc the ETL could not merge into a category scope (DDB 10.1, O14, Q6).
   * Archived under the legacy scope `S#_#_` with its own type, so no MatchState read ever returns it.
   */
  legacyMatchScore: (t: string, matchId: string): TableKey => ({ PK: `TOURN#${id(t)}#BRKT`, SK: `S#_#_#LEGACY_MS#${id(matchId)}` }),
  activity: (t: string, at: string, activityId: string): TableKey => ({ PK: `TOURN#${id(t)}#LOG`, SK: `ACT#${time(at)}#${id(activityId)}` }),
  /** Official result revision n of a match (spec 04): put once, never updated. Number zero-padded to 4. */
  resultRevision: (t: string, matchId: string, n: number): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `RESULT#${id(matchId)}#${String(n).padStart(4, '0')}` }),
  resultRevisionPrefix: (matchId: string): string => `RESULT#${id(matchId)}#`,
  /** Every result revision of a tournament (the consistency check reads them in one Query). */
  resultRevisionsPrefix: 'RESULT#',
  /** Legacy score correction, written only by the migration (audit history; no API route reads it). `scope` is a bracket scope token. */
  correction: (t: string, scope: string, matchId: string, at: string, correctionId: string): TableKey => ({
    PK: `TOURN#${id(t)}#LOG`,
    SK: `CORR#${scopeToken(scope)}#${id(matchId)}#${time(at)}#${id(correctionId)}`,
  }),

  // ---- global players (GPLAYER#p partition, DDB section 1)
  globalPlayer: (p: string): TableKey => ({ PK: `GPLAYER#${id(p)}`, SK: 'PROFILE' }),
  /** Email and phone: owner or platform admin only (SEC-09). Never projected to GSI3. */
  globalPlayerContact: (p: string): TableKey => ({ PK: `GPLAYER#${id(p)}`, SK: 'PII#CONTACT' }),
  globalPlayerStats: (p: string): TableKey => ({ PK: `GPLAYER#${id(p)}`, SK: 'STATS' }),
  /** Per-tournament stats contribution, written once with attribute_not_exists (COR-12). */
  playerTournamentStats: (p: string, t: string): TableKey => ({ PK: `GPLAYER#${id(p)}`, SK: `TSTAT#${id(t)}` }),
  globalPlayerPartition: (p: string): string => `GPLAYER#${id(p)}`,
  playerTournamentStatsPrefix: 'TSTAT#',
  /** Server-only email uniqueness claim (SEC-10). */
  emailClaim: (normalizedEmail: string): TableKey => ({ PK: `EMAIL#${email(normalizedEmail)}`, SK: 'CLAIM' }),
  /** USER#u / PLAYER#p: the reverse of GlobalPlayer.userId (claimPlayerIdentity). */
  userPlayerLink: (u: string, p: string): TableKey => ({ PK: `USER#${id(u)}`, SK: `PLAYER#${id(p)}` }),
  /** USER#u / TPLAYER#t#p: a roster entry linked to the user (listMyRegistrations reads these, then AP7). */
  userTournamentPlayer: (u: string, t: string, p: string): TableKey => ({ PK: `USER#${id(u)}`, SK: `TPLAYER#${id(t)}#${id(p)}` }),
  userTournamentPlayerPrefix: 'TPLAYER#',
  notification: (u: string, at: string, n: string): TableKey => ({ PK: `USER#${id(u)}`, SK: `NOTIF#${time(at)}#${id(n)}` }),
  notificationPrefix: 'NOTIF#',
  /** USER#u / DEVICE#d: a push device of the user (putMyDevice); the push consumer keeps its SNS endpoint on it. */
  device: (u: string, d: string): TableKey => ({ PK: `USER#${id(u)}`, SK: `DEVICE#${id(d)}` }),
  devicePrefix: 'DEVICE#',
  /** USER#u / NOTIFPREFS: push alert preferences (absent = defaults). */
  notificationPreferences: (u: string): TableKey => ({ PK: `USER#${id(u)}`, SK: 'NOTIFPREFS' }),
  /**
   * TOURN#t#ALERT / <kind>#<subject>: once-only marker of a derived alert (next up, schedule change, check-in open), so a
   * redelivered stream batch never notifies twice. TTL 7 days.
   */
  alertMarker: (t: string, kind: string, subject: string): TableKey => ({ PK: `TOURN#${id(t)}#ALERT`, SK: `${segment(kind)}#${segment(subject)}` }),
  mergeRequest: (m: string): TableKey => ({ PK: `MERGEREQ#${id(m)}`, SK: 'META' }),
  /** USER#u / MERGEREQ#<createdAt>#m: the merge requests a user created (listMergeRequests for non-admins). */
  userMergeRequest: (u: string, createdAt: string, m: string): TableKey => ({ PK: `USER#${id(u)}`, SK: `MERGEREQ#${time(createdAt)}#${id(m)}` }),
  userMergeRequestPrefix: 'MERGEREQ#',
  review: (r: string): TableKey => ({ PK: `REVIEW#${id(r)}`, SK: 'META' }),
  bugReport: (b: string): TableKey => ({ PK: `BUG#${id(b)}`, SK: 'META' }),
  upload: (u: string): TableKey => ({ PK: `UPLOAD#${id(u)}`, SK: 'META' }),
  operation: (o: string): TableKey => ({ PK: `OP#${id(o)}`, SK: 'META' }),

  // ---- organizations (ORG#o partition)
  org: (o: string): TableKey => ({ PK: `ORG#${id(o)}`, SK: 'PROFILE' }),
  orgMember: (o: string, u: string): TableKey => ({ PK: `ORG#${id(o)}`, SK: `MEMBER#${id(u)}` }),
  orgSlug: (s: string): TableKey => ({ PK: `OSLUG#${slug(s)}`, SK: 'CLAIM' }),
  /** Pending org invite (spec 06 4.1): keyed by the normalized email, never under ORG#, so a claim reads one partition. */
  orgInvite: (normalizedEmail: string, o: string): TableKey => ({ PK: `ORGINVITE#${email(normalizedEmail)}`, SK: `ORG#${id(o)}` }),
  orgInvitePartition: (normalizedEmail: string): string => `ORGINVITE#${email(normalizedEmail)}`,
  orgPartition: (o: string): string => `ORG#${id(o)}`,

  // ---- venues (slice 3): a venue owns courts; a tournament names one venue
  venue: (v: string): TableKey => ({ PK: `VENUE#${id(v)}`, SK: 'META' }),
  venuePartition: (v: string): string => `VENUE#${id(v)}`,
  /** Courts live under their venue; court ids never change. */
  court: (v: string, courtId: string): TableKey => ({ PK: `VENUE#${id(v)}`, SK: `COURT#${id(courtId)}` }),
  /** Org venue listing; an org-less legacy tournament lists its venue under itself. */
  orgVenue: (o: string, v: string): TableKey => ({ PK: `ORG#${id(o)}`, SK: `VENUE#${id(v)}` }),
  tournamentVenue: (t: string, v: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `VENUE#${id(v)}` }),
  venueListingPrefix: 'VENUE#',
  /** A tournament using the venue: routes court and ledger stream events to its channels and read models. */
  venueUse: (v: string, t: string): TableKey => ({ PK: `VENUE#${id(v)}`, SK: `USE#${id(t)}` }),
  venueUsePrefix: 'USE#',
  /** The venue-day ledger (spec 03): every planned slot and court window of one venue on one venue-local day. */
  ledger: (v: string, d: string): TableKey => ({ PK: `VENUE#${id(v)}`, SK: `LEDGER#${day(d)}` }),
  ledgerPrefix: 'LEDGER#',
  /**
   * The person claim (slice 2a): the match a person is called to or playing, in any competition of the organization,
   * and their last finish. Org-less legacy tournaments (O20) keep their claims in the tournament partition.
   */
  personClaim: (partition: string, personId: string): TableKey => ({ PK: partition, SK: `CLAIM#${id(personId)}` }),
  /** Org-level audit entries (org membership changes); same shape as the tournament AuditEntry. */
  orgAuditEntry: (o: string, at: string, entryId: string): TableKey => ({ PK: `ORG#${id(o)}#LOG`, SK: `AUDIT#${time(at)}#${id(entryId)}` }),
  orgLogPartition: (o: string): string => `ORG#${id(o)}#LOG`,
  /**
   * PartnerCredential (INT-01): the listable metadata of one partner API key (name, scope, status). It never holds
   * the secret or its hash, so list and get reads cannot leak them.
   */
  partnerCredential: (o: string, c: string): TableKey => ({ PK: `ORG#${id(o)}#PCRED`, SK: `CRED#${id(c)}` }),
  partnerCredentialPartition: (o: string): string => `ORG#${id(o)}#PCRED`,
  /**
   * PartnerCredentialSecret: `{orgId, scope, secretHash}` of an active credential, read by one GetItem per partner
   * request. Deleted on revoke and overwritten on rotate. Never returned by any route and never projected.
   */
  partnerSecret: (c: string): TableKey => ({ PK: `PCRED#${id(c)}`, SK: 'SECRET' }),
  /** PartnerUsage (#232): one counter item per credential per UTC day (`requests`, `throttled`), TTL 400 days. */
  partnerUsage: (c: string, day: string): TableKey => ({ PK: `PCRED#${id(c)}`, SK: `USAGE#${dateKey(day)}` }),
  partnerUsagePartition: (c: string): string => `PCRED#${id(c)}`,
  partnerUsagePrefix: 'USAGE#',
  /**
   * ExternalRefClaim (INT-03): one partner ID of one record, unique per (org, entity type, system, external id). Holds
   * the CourtMastr id it names; written with attribute_not_exists, or over a claim whose record was deleted. Courts
   * are tournament records naming a physical court, so a court claim is unique per tournament (ARCH-06):
   * `court#<t>#<system>#<externalId>`.
   */
  externalRef: (o: string, entityType: ExternalEntityKey, system: string, externalId: string, tournamentId?: string): TableKey => ({
    PK: `ORG#${id(o)}#XREF`,
    SK: `${externalEntity(entityType)}#${tournamentId !== undefined ? `${id(tournamentId)}#` : ''}${externalSystem(system)}#${externalIdPart(externalId)}`,
  }),

  /**
   * ExternalRefReverse (ARCH-05, ARCH-08): the external ID one record has in one system, next to the claims, so a
   * CourtMastr id resolves back to the partner's id and a record holds at most one ID per system in this org.
   */
  externalRefReverse: (o: string, entityType: ExternalEntityKey, entityId: string, system: string): TableKey => ({
    PK: `ORG#${id(o)}#XREF`,
    SK: `rev#${externalEntity(entityType)}#${id(entityId)}#${externalSystem(system)}`,
  }),
  externalRefPartition: (o: string): string => `ORG#${id(o)}#XREF`,
  /** OrgEvent (ARCH-09): the org change feed, `ORG#o#EVT / <at ISO>#<stream sequence>`, written by the projector, TTL 30 days. */
  orgEvents: (o: string): string => `ORG#${id(o)}#EVT`,
  /**
   * OrgPlayerIndex: one tournament's contribution to GET /orgs/{orgId}/players, `ORG#o#PLAYERS / TOURN#t`. Written by
   * the projector on each tournament rebuild (and once by the handler when missing), read with one Query.
   */
  orgPlayerIndex: (o: string, t: string): TableKey => ({ PK: `ORG#${id(o)}#PLAYERS`, SK: `TOURN#${id(t)}` }),
  orgPlayerIndexPartition: (o: string): string => `ORG#${id(o)}#PLAYERS`,
  externalRefReversePrefix: (entityType: ExternalEntityKey, entityId: string): string => `rev#${externalEntity(entityType)}#${id(entityId)}#`,

  // ---- platform
  /** Platform-level audit entries (platform role and user administration). Low write volume. */
  platformAuditEntry: (at: string, entryId: string): TableKey => ({ PK: 'PLATFORM#LOG', SK: `AUDIT#${time(at)}#${id(entryId)}` }),
  platformCounters: { PK: 'PLATFORM', SK: 'COUNTERS' } as TableKey,
  /**
   * The projector's per-tournament rebuild generation (ADD 1 per rebuild). Its own partition, so the projector's write
   * permission is limited to PROJGEN#* leading keys and never reaches tournament data.
   */
  projectionGeneration: (t: string): TableKey => ({ PK: `PROJGEN#${id(t)}`, SK: 'META' }),
  /** The org-level public files' generation counter (every tournament of the org writes them). */
  orgProjectionGeneration: (o: string): TableKey => ({ PK: `PROJGEN#ORG#${id(o)}`, SK: 'META' }),
  /** The cross-org "open for registration" list's generation counter (issue 261). */
  openTournamentsProjectionGeneration: (): TableKey => ({ PK: 'PROJGEN#OPEN', SK: 'META' }),

  // ---- realtime (DDB section 7): connections, topic subscriptions and public ticket counters, all with TTL
  wsConnection: (connectionId: string): TableKey => ({ PK: `WSCONN#${wsConnectionId(connectionId)}`, SK: 'META' }),
  /** `channel` is a spec WsChannel (`tournament/{t}` or `match/{t}/{m}`). */
  wsTopic: (channel: string, connectionId: string): TableKey => ({ PK: `TOPIC#${wsChannel(channel)}`, SK: `CONN#${wsConnectionId(connectionId)}` }),
  wsTopicPartition: (channel: string): string => `TOPIC#${wsChannel(channel)}`,
  wsTicket: (ticketId: string): TableKey => ({ PK: `WSTICKET#${id(ticketId)}`, SK: 'META' }),

  // ---- runtime records
  idempotency: (principal: string, key: string): TableKey => ({
    PK: `IDEMP#${segment(principal)}#${check('idempotency key', IDEMPOTENCY_KEY_PATTERN, key)}`,
    SK: 'IDEMP',
  }),
  rateCounter: (bucket: string, subject: string, windowStart: number): TableKey => ({
    PK: `RL#${segment(bucket)}#${segment(subject)}`,
    SK: `W#${Math.trunc(windowStart)}`,
  }),
} as const;

/** GSI attribute builders (the index side of each relationship). */
export const gsiKeys = {
  /** AP2: tournaments of an org by start date. */
  tournamentByOrg: (o: string, startDate: string, t: string): { GSI1PK: string; GSI1SK: string } => ({
    GSI1PK: `ORG#${id(o)}`,
    GSI1SK: `TOURN#${time(startDate.slice(0, 10))}#${id(t)}`,
  }),
  /** AP4: tournaments by status. */
  tournamentByStatus: (status: string, startDate: string, t: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: `TSTATUS#${id(status)}`,
    GSI2SK: `${time(startDate.slice(0, 10))}#${id(t)}`,
  }),
  /** AP3: a user's tournament memberships. */
  tournamentMemberByUser: (u: string, createdAt: string, t: string): { GSI1PK: string; GSI1SK: string } => ({
    GSI1PK: `USER#${id(u)}`,
    GSI1SK: `TOURN#${time(createdAt)}#${id(t)}`,
  }),
  /** AP17b: a user's org memberships. */
  orgMemberByUser: (u: string, o: string): { GSI1PK: string; GSI1SK: string } => ({ GSI1PK: `USER#${id(u)}`, GSI1SK: `ORG#${id(o)}` }),
  /** An org's pending invites, listed by email (GSI1 projects all attributes). */
  orgInviteByOrg: (o: string, normalizedEmail: string): { GSI1PK: string; GSI1SK: string } => ({ GSI1PK: `ORGINVITES#${id(o)}`, GSI1SK: email(normalizedEmail) }),
  orgInvitesPartition: (o: string): string => `ORGINVITES#${id(o)}`,
  /** Admin user list. */
  userList: (createdAt: string, u: string): { GSI2PK: string; GSI2SK: string } => ({ GSI2PK: 'USERS', GSI2SK: `${time(createdAt)}#${id(u)}` }),
  /** AP29: admin org list. */
  orgList: (createdAt: string, o: string): { GSI2PK: string; GSI2SK: string } => ({ GSI2PK: 'ORGS', GSI2SK: `${time(createdAt)}#${id(o)}` }),
  userPartition: (u: string): string => `USER#${id(u)}`,
  orgPartition: (o: string): string => `ORG#${id(o)}`,
  tournamentStatusPartition: (status: string): string => `TSTATUS#${id(status)}`,
  /** AP7: a player's registrations (one RegLink per player of the registration). */
  regLinkByPlayer: (p: string, registeredAt: string, t: string, r: string): { GSI1PK: string; GSI1SK: string } => ({
    GSI1PK: `PLAYER#${id(p)}`,
    GSI1SK: `REG#${time(registeredAt)}#${id(t)}#${id(r)}`,
  }),
  /** AP8: pending registrations (sparse, only while status = pending). */
  registrationPending: (registeredAt: string, t: string, r: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: 'REGPENDING',
    GSI2SK: `${time(registeredAt)}#${id(t)}#${id(r)}`,
  }),
  /** AP10: the court queue (sparse, only while scheduled, both participants known and no court). */
  matchQueue: (t: string, queuePos: number, queuedAt: string, scope: string, bracketMatchId: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: `QUEUE#${id(t)}`,
    GSI2SK: `${String(Math.max(0, Math.min(999_999, Math.trunc(queuePos)))).padStart(6, '0')}#${time(queuedAt)}#${scopeToken(scope)}#${id(bracketMatchId)}`,
  }),
  queuePartition: (t: string): string => `QUEUE#${id(t)}`,
  /** AP16: the public-safe player directory (INCLUDE projection: names and identity flags only, SEC-09). */
  playerDirectory: (lastName: string, firstName: string, p: string): { GSI3PK: string; GSI3SK: string } => ({
    GSI3PK: `PDIR#${directoryLetter(lastName)}`,
    GSI3SK: `${directoryText(lastName)}#${directoryText(firstName)}#${id(p)}`,
  }),
  /** Roster entries linked to a global player (executeMerge repoints them): on the TournamentPlayer item. */
  rosterByGlobalPlayer: (g: string, t: string, p: string): { GSI1PK: string; GSI1SK: string } => ({ GSI1PK: `GPLAYER#${id(g)}`, GSI1SK: `TPLAYER#${id(t)}#${id(p)}` }),
  /** AP14: the admin "latest activity" feed across tournaments, bucketed by UTC day. */
  activityDay: (at: string, t: string, activityId: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: `ACTDAY#${time(at).slice(0, 10)}`,
    GSI2SK: `${time(at)}#${id(t)}#${id(activityId)}`,
  }),
  /** AP19: merge requests by status (sparse per status). */
  mergeRequestByStatus: (status: string, createdAt: string, m: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: `MERGEREQ#${id(status)}`,
    GSI2SK: `${time(createdAt)}#${id(m)}`,
  }),
  /** AP18: reviews by status. */
  reviewByStatus: (status: string, createdAt: string, r: string): { GSI2PK: string; GSI2SK: string } => ({
    GSI2PK: `REVIEW#${id(status)}`,
    GSI2SK: `${time(createdAt)}#${id(r)}`,
  }),
  /** Admin bug report list. */
  bugReportList: (createdAt: string, b: string): { GSI2PK: string; GSI2SK: string } => ({ GSI2PK: 'BUGS', GSI2SK: `${time(createdAt)}#${id(b)}` }),
} as const;

/** Extracts the trailing ID from an SK such as `MEMBER#u` or `TOURN#<date>#t`. */
export const lastSegment = (key: string): string => key.slice(key.lastIndexOf('#') + 1);

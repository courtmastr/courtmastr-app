// Key builders for the single table, exactly as in docs/architecture/aws/DYNAMODB_DESIGN.md section 1.
// Every ID is checked against the ID pattern before it becomes part of a key, so a `#` (or anything else)
// can never let a caller reach another key prefix (DDB section 0.4, SEC-08, SEC-13).

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** Cognito subs are UUIDs; local personas use ID-shaped subs. */
const SUB_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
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
const slug = (value: string): string => check('slug', SLUG_PATTERN, value);
const sub = (value: string): string => check('sub', SUB_PATTERN, value);
const segment = (value: string): string => check('segment', SEGMENT_PATTERN, value);
const time = (value: string): string => check('timestamp', SORTABLE_TIME_PATTERN, value);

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

  // ---- tournaments (TOURN#t partition)
  tournament: (t: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: 'META' }),
  tournamentPartition: (t: string): string => `TOURN#${id(t)}`,
  tournamentMember: (t: string, u: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `MEMBER#${id(u)}` }),
  memberPrefix: 'MEMBER#',
  tournamentSlug: (s: string): TableKey => ({ PK: `TSLUG#${slug(s)}`, SK: 'CLAIM' }),
  tournamentLogPartition: (t: string): string => `TOURN#${id(t)}#LOG`,
  auditEntry: (t: string, at: string, entryId: string): TableKey => ({ PK: `TOURN#${id(t)}#LOG`, SK: `AUDIT#${time(at)}#${id(entryId)}` }),
  alert: (t: string, at: string, alertId: string): TableKey => ({ PK: `TOURN#${id(t)}#LOG`, SK: `ALERT#${time(at)}#${id(alertId)}` }),
  /** VolunteerSecret: PIN hash, revision and lockout of one volunteer role. Never projected by any read (SEC-05). */
  volunteerSecret: (t: string, role: VolunteerRoleKey): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `PRIVATE#VOL#${volunteerRole(role)}` }),
  /** VolunteerSession: id + revision only; the token itself is never stored (SEC-04). */
  volunteerSession: (t: string, sessionId: string): TableKey => ({ PK: `TOURN#${id(t)}`, SK: `VSESS#${id(sessionId)}` }),
  volunteerSessionPrefix: 'VSESS#',

  // ---- organizations (ORG#o partition)
  org: (o: string): TableKey => ({ PK: `ORG#${id(o)}`, SK: 'PROFILE' }),
  orgMember: (o: string, u: string): TableKey => ({ PK: `ORG#${id(o)}`, SK: `MEMBER#${id(u)}` }),
  orgSlug: (s: string): TableKey => ({ PK: `OSLUG#${slug(s)}`, SK: 'CLAIM' }),
  orgPartition: (o: string): string => `ORG#${id(o)}`,
  /** Org-level audit entries (org membership changes); same shape as the tournament AuditEntry. */
  orgAuditEntry: (o: string, at: string, entryId: string): TableKey => ({ PK: `ORG#${id(o)}#LOG`, SK: `AUDIT#${time(at)}#${id(entryId)}` }),

  // ---- platform
  /** Platform-level audit entries (platform role and user administration). Low write volume. */
  platformAuditEntry: (at: string, entryId: string): TableKey => ({ PK: 'PLATFORM#LOG', SK: `AUDIT#${time(at)}#${id(entryId)}` }),
  platformCounters: { PK: 'PLATFORM', SK: 'COUNTERS' } as TableKey,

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
  /** Admin user list. */
  userList: (createdAt: string, u: string): { GSI2PK: string; GSI2SK: string } => ({ GSI2PK: 'USERS', GSI2SK: `${time(createdAt)}#${id(u)}` }),
  /** AP29: admin org list. */
  orgList: (createdAt: string, o: string): { GSI2PK: string; GSI2SK: string } => ({ GSI2PK: 'ORGS', GSI2SK: `${time(createdAt)}#${id(o)}` }),
  userPartition: (u: string): string => `USER#${id(u)}`,
  orgPartition: (o: string): string => `ORG#${id(o)}`,
  tournamentStatusPartition: (status: string): string => `TSTATUS#${id(status)}`,
} as const;

/** Extracts the trailing ID from an SK such as `MEMBER#u` or `TOURN#<date>#t`. */
export const lastSegment = (key: string): string => key.slice(key.lastIndexOf('#') + 1);

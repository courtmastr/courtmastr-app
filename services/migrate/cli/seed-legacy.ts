// `seed-legacy`: tops up the local emulators with the legacy shapes the repo seeds no longer produce, so a
// rehearsal exercises every transform rule (DDB 10.1, O14, O20, O21). Emulator only: it refuses any other host.
// All data is synthetic (example.test addresses).
//   - an org-less tournament without slug or timezone, with volunteerAccess (a 4-digit and a 6-digit PIN,
//     AES-256-GCM like functions/src/volunteerAccessCore.ts) and a Storage logo URL;
//   - a category bracket plus a tournament-root bracket (legacy root): a root match_scores doc that merges into the
//     category match and one that has no category counterpart (archived);
//   - a checked-in registration on the pre-daily fast path, players, a court in use;
//   - feeds (activities, audit_logs, alerts, announcements, tbdSchedule) and root notifications, reviews,
//     mergeRequests and bugReports; a Google-only and a password Auth account;
//   - Storage objects: a tournament logo, a bug screenshot and a public snapshot (regenerated, not copied).
// `--rehearsal-a [--day YYYY-MM-DD]` adds the Rehearsal A setup (rehearsal-a-legacy.ts) for
// `scripts/testing/rehearsal-a.mjs --seed migrated --org rehearsalOrgA --tournament-slug rehearsal-a`.
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { flagString, requireFlag, type ParsedArgs } from './args';
import { rehearsalADocs } from './rehearsal-a-legacy';
import { resolveSecret } from './secrets';
import { emulatorToken, FirestoreRest } from '../src/firestore/rest';
import { encodeFields } from '../src/firestore/values';

export const LEGACY_TOURNAMENT = 'legacyShapesT01';
const T = LEGACY_TOURNAMENT;
const C = 'legacyCatSingles';
export const LEGACY_ORGANIZER = 'legacyOrganizer01';
const ORGANIZER = LEGACY_ORGANIZER;
const GOOGLE_USER = 'legacyGoogleUser01';

export const encryptLegacyPin = (pin: string, secret: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  const payload = Buffer.concat([cipher.update(pin, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), payload].map((b) => b.toString('base64url')).join('.');
};

const isLocal = (url: string): boolean => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url.replace(/\/$/, ''));

export const legacyDocs = (pinSecret: string, storageBase: string, bucket: string): Record<string, Record<string, unknown>> => {
  const at = (h: number): string => new Date(Date.UTC(2026, 4, 2, h)).toISOString();
  const logoName = `tournaments/${T}/branding/logo.png`;
  const t = `tournaments/${T}`;
  const c = `${t}/categories/${C}`;
  return {
    [`users/${ORGANIZER}`]: { displayName: 'Legacy Organizer', email: 'legacy.organizer@example.test', role: 'organizer', createdAt: at(1) },
    [`users/${GOOGLE_USER}`]: { displayName: 'Legacy Google', email: 'legacy.google@example.test', role: 'player', createdAt: at(1) },
    [t]: {
      name: 'Legacy Shapes Open',
      status: 'active',
      format: 'single_elimination',
      sport: 'badminton',
      startDate: at(8),
      endDate: at(20),
      createdBy: ORGANIZER,
      organizerIds: [ORGANIZER],
      createdAt: at(2),
      updatedAt: at(3),
      tournamentLogo: { url: `${storageBase}/v0/b/${bucket}/o/${encodeURIComponent(logoName)}?alt=media`, storagePath: logoName, uploadedAt: at(2) },
      sponsors: ['Legacy Shuttle Co'],
      volunteerAccess: {
        checkin: { enabled: true, encryptedPin: encryptLegacyPin('4821', pinSecret), maskedPin: '••21', pinRevision: 2, updatedBy: ORGANIZER },
        scorekeeper: { enabled: true, encryptedPin: encryptLegacyPin('739164', pinSecret), maskedPin: '••••64', pinRevision: 0, updatedBy: ORGANIZER },
      },
    },
    [c]: { name: 'Legacy Singles', type: 'singles', format: 'single_elimination', status: 'active', gender: 'open', ageGroup: 'open', createdAt: at(2) },
    [`${t}/players/legacyP1`]: { firstName: 'Ada', lastName: 'Shuttle', email: 'ada.shuttle@example.test', createdAt: at(2) },
    [`${t}/players/legacyP2`]: { firstName: 'Bo', lastName: 'Smash', email: 'bo.smash@example.test', createdAt: at(2) },
    [`${t}/registrations/legacyR1`]: { categoryId: C, playerId: 'legacyP1', participantType: 'player', status: 'checked_in', isCheckedIn: true, checkedInAt: at(9), registeredAt: at(3), createdAt: at(3) },
    [`${t}/registrations/legacyR2`]: { categoryId: C, playerId: 'legacyP2', participantType: 'player', status: 'approved', registeredAt: at(3), createdAt: at(3) },
    [`${t}/courts/legacyCourt1`]: { name: 'Court 1', number: 1, status: 'available', createdAt: at(3) },
    [`${c}/stage/0`]: { id: 0, tournament_id: C, name: 'Main', type: 'single_elimination', number: 1, settings: { size: 2 } },
    [`${c}/group/0`]: { id: 0, stage_id: 0, number: 1 },
    [`${c}/round/0`]: { id: 0, stage_id: 0, group_id: 0, number: 1 },
    [`${c}/participant/0`]: { id: 0, tournament_id: C, name: 'legacyR1' },
    [`${c}/participant/1`]: { id: 1, tournament_id: C, name: 'legacyR2' },
    [`${c}/match/0`]: { id: 0, stage_id: 0, group_id: 0, round_id: 0, number: 1, child_count: 0, status: 4, opponent1: { id: 0, score: 2, result: 'win' }, opponent2: { id: 1, score: 0, result: 'loss' } },
    [`${c}/match_scores/0`]: {
      status: 'completed',
      winnerId: 'legacyR1',
      participant1Id: 'legacyR1',
      participant2Id: 'legacyR2',
      scores: [
        { gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'legacyR1' },
        { gameNumber: 2, score1: 21, score2: 18, isComplete: true, winnerId: 'legacyR1' },
      ],
      startedAt: at(10),
      completedAt: at(11),
      createdAt: at(4),
      updatedAt: at(11),
    },
    // O14: the tournament-root bracket of the pre-category data model.
    [`${t}/match_scores/0`]: { categoryId: C, status: 'completed', courtId: 'legacyCourt1', scoringBy: 'scorekeeper', createdAt: at(4), updatedAt: at(11) },
    [`${t}/match_scores/7`]: { status: 'scheduled', participant1Id: 'legacyR1', participant2Id: 'legacyR2', createdAt: at(4) },
    [`${t}/stage/0`]: { id: 0, tournament_id: T, name: 'Old root stage', type: 'single_elimination', number: 1, settings: {} },
    [`${t}/activities/legacyAct1`]: { type: 'match_completed', message: 'Ada Shuttle won', entityId: '0', createdAt: at(11) },
    [`${t}/audit_logs/legacyAudit1`]: { action: 'score_corrected', actorId: ORGANIZER, actorRole: 'organizer', entityType: 'match', entityId: '0', before: { score1: 20 }, after: { score1: 21 }, createdAt: at(12) },
    [`${t}/alerts/legacyAlert1`]: { type: 'court_idle', severity: 'warning', message: 'Court 1 idle', createdAt: at(12) },
    [`${t}/announcements/legacyAnn1`]: { title: 'Welcome', text: 'Play starts at 9.', order: 1, isActive: true, createdAt: at(5) },
    [`${t}/tbdSchedule/legacyTbd1`]: { title: 'Finals TBD', startTime: at(18), categoryId: C, createdAt: at(5) },
    [`notifications/legacyNote1`]: { userId: ORGANIZER, type: 'info', title: 'Imported', message: 'Your tournament moved.', read: false, createdAt: new Date().toISOString() },
    [`reviews/legacyReview1`]: { rating: 5, quote: 'Great tool', name: 'Legacy Organizer', status: 'approved', tournamentId: T, tournamentName: 'Legacy Shapes Open', submitterUserId: ORGANIZER, createdAt: at(13) },
    [`bugReports/legacyBug1`]: {
      message: 'Score did not refresh',
      reporterUserId: ORGANIZER,
      pageUrl: '/tournaments/x',
      screenshotPath: `bug-reports/${ORGANIZER}/shot.png`,
      screenshotUrl: `${storageBase}/v0/b/${bucket}/o/${encodeURIComponent(`bug-reports/${ORGANIZER}/shot.png`)}?alt=media`,
      status: 'open',
      createdAt: at(13),
    },
  };
};

const upload = async (host: string, bucket: string, name: string, body: Buffer, contentType: string): Promise<void> => {
  const res = await fetch(`${host}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { authorization: 'Bearer owner', 'content-type': contentType },
    body,
  });
  if (!res.ok) throw new Error(`storage upload ${name}: HTTP ${res.status}`);
};

const authAccounts = async (host: string, projectId: string): Promise<void> => {
  const base = `${host}/identitytoolkit.googleapis.com/v1`;
  // Google-only: the emulator accepts an unsigned JSON id_token for signInWithIdp.
  const idToken = JSON.stringify({ sub: 'legacy-google-sub-1', email: 'legacy.google@example.test', email_verified: true });
  const google = await fetch(`${base}/accounts:signInWithIdp?key=fake-api-key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestUri: 'http://localhost', postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`, returnSecureToken: true }),
  });
  if (!google.ok) throw new Error(`auth google account: HTTP ${google.status}`);
  const { localId } = (await google.json()) as { localId: string };
  // The emulator picks the Google account's uid, so it has no users doc (reported as auth_without_profile), while
  // users/legacyGoogleUser01 has no Auth account (its email comes from Firestore only): both legacy cases.
  const password = await fetch(`${base}/projects/${projectId}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer owner' },
    body: JSON.stringify({ localId: ORGANIZER, email: 'legacy.organizer@example.test', password: 'not-a-real-password-1', displayName: 'Legacy Organizer', emailVerified: true }),
  });
  if (!password.ok && password.status !== 400) throw new Error(`auth password account: HTTP ${password.status}`);
  console.log(`auth: google-only account ${localId}, password account ${ORGANIZER}`);
};

export const runSeedLegacy = async (args: ParsedArgs): Promise<number> => {
  const firestoreHost = flagString(args, 'firestore-host', 'http://127.0.0.1:8080') as string;
  const authHost = flagString(args, 'auth-emulator', 'http://127.0.0.1:9099') as string;
  const storageHost = flagString(args, 'storage-host', 'http://127.0.0.1:9199') as string;
  for (const host of [firestoreHost, authHost, storageHost]) if (!isLocal(host)) throw new Error(`seed-legacy writes to local emulators only (${host})`);
  const projectId = flagString(args, 'project', 'demo-courtmaster') as string;
  const bucket = flagString(args, 'bucket', `${projectId}.appspot.com`) as string;
  const pinSecret = (await resolveSecret(requireFlag(args, 'pin-secret'))) as string;
  const client = new FirestoreRest({ host: firestoreHost, projectId, token: emulatorToken });
  const day = flagString(args, 'day', new Date(Date.now() + 21 * 86_400_000).toISOString().slice(0, 10)) as string;
  const docs = { ...legacyDocs(pinSecret, storageHost, bucket), ...(args.flags.has('rehearsal-a') ? await rehearsalADocs(ORGANIZER, day) : {}) };
  await client.commit(Object.entries(docs).map(([p, data]) => ({ update: { name: client.fullName(p), fields: encodeFields(data) } })));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await upload(storageHost, bucket, `tournaments/${T}/branding/logo.png`, png, 'image/png');
  await upload(storageHost, bucket, `bug-reports/${ORGANIZER}/shot.png`, png, 'image/png');
  await upload(storageHost, bucket, `public-snapshots/${T}.json`, Buffer.from('{}'), 'application/octet-stream'); // the emulator stalls on application/json media uploads
  await authAccounts(authHost, projectId);
  console.log(`seed-legacy: ${Object.keys(docs).length} documents and 3 storage objects written to the emulators`);
  return 0;
};

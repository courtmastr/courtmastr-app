// Legacy Firestore fixtures modelled on the audit's data-model inventory (01-audit-report.md "Firestore collections"),
// including the legacy shapes DDB 10.1 calls out: tournament-root brackets (O14), org-less tournaments (O20), short
// volunteer PINs (O21), the pre-daily check-in fast path, legacy correction fields and roles on users docs.
// Synthetic data only (example.test addresses).
import { createCipheriv, createHash } from 'node:crypto';
import type { AuthAccount, SourceData, SourceDoc, Snapshot, StorageObject } from '../src/snapshot';
import type { TransformOptions } from '../src/transform/common';

export const PIN_SECRET = 'fixture-legacy-pin-secret';
export const PIN_PEPPER = 'fixture-pin-pepper-0000000000000000';
export const RUN_AT = '2026-06-01T00:00:00.000Z';

export const OPTIONS: TransformOptions = {
  runAt: RUN_AT,
  pinSecret: PIN_SECRET,
  pinPepper: PIN_PEPPER,
  // Cheapest scrypt cost the API accepts, so tests stay fast.
  scryptCost: { N: 1024, r: 8, p: 1 },
  assetBaseUrl: 'https://assets.example.test/',
  defaultTimezone: 'America/Chicago',
  approvedAdmins: ['uAdmin', 'uGhostAdmin'],
};

/** Deterministic AES-256-GCM like functions/src/volunteerAccessCore.ts encryptPin (fixed IV for stable fixtures). */
export const encryptPin = (pin: string, secret = PIN_SECRET, ivSeed = pin): string => {
  const iv = createHash('sha256').update(ivSeed).digest().subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  const payload = Buffer.concat([cipher.update(pin, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), payload].map((b) => b.toString('base64url')).join('.');
};

export const doc = (path: string, data: SourceData | null, createTime = '2026-05-01T10:00:00.000Z'): SourceDoc => ({
  path,
  data,
  ...(data === null ? {} : { createTime, updateTime: createTime }),
});

const at = (h: number, day = 2): string => new Date(Date.UTC(2026, 4, day, h)).toISOString();
const STORAGE = 'https://firebasestorage.googleapis.com/v0/b/legacy-bucket/o';

/** A single-elimination bracket of four registrations (one BYE) under `root`, with match_scores. */
const bracketDocs = (root: string, tournamentRef: string, regs: readonly string[]): SourceDoc[] => [
  doc(`${root}/stage/0`, { id: 0, tournament_id: tournamentRef, name: 'Main', type: 'single_elimination', number: 1, settings: { size: 4 } }),
  doc(`${root}/group/0`, { id: 0, stage_id: 0, number: 1 }),
  doc(`${root}/round/0`, { id: 0, stage_id: 0, group_id: 0, number: 1 }),
  doc(`${root}/round/1`, { id: 1, stage_id: 0, group_id: 0, number: 2 }),
  ...regs.map((r, i) => doc(`${root}/participant/${i}`, { id: i, tournament_id: tournamentRef, name: r })),
  doc(`${root}/match/0`, { id: 0, stage_id: 0, group_id: 0, round_id: 0, number: 1, child_count: 0, status: 4, opponent1: { id: 0, score: 2, result: 'win' }, opponent2: { id: 1, score: 0, result: 'loss' } }),
  // A BYE: the present side walks over.
  doc(`${root}/match/1`, { id: 1, stage_id: 0, group_id: 0, round_id: 0, number: 2, child_count: 0, status: 2, opponent1: { id: 2 }, opponent2: null }),
  doc(`${root}/match/2`, { id: 2, stage_id: 0, group_id: 0, round_id: 1, number: 1, child_count: 0, status: 2, opponent1: { id: 0 }, opponent2: { id: 2 } }),
  doc(`${root}/match_scores/0`, {
    status: 'completed',
    winnerId: regs[0],
    participant1Id: regs[0],
    participant2Id: regs[1],
    courtId: 'court1',
    scores: [
      { gameNumber: 1, score1: 21, score2: 12, isComplete: true, winnerId: regs[0] },
      { gameNumber: 2, score1: 21, score2: 19, isComplete: true, winnerId: regs[0] },
    ],
    startedAt: at(9),
    completedAt: at(10),
    corrected: true,
    correctionCount: 1,
    createdAt: at(8),
    updatedAt: at(10),
  }),
  doc(`${root}/match_scores/0/corrections/corr1`, { reason: 'typo', correctedBy: 'uOrganizer', correctedAt: at(11), previousScores: [{ score1: 20, score2: 22 }], previousWinnerId: regs[1], newWinnerId: regs[0] }),
  doc(`${root}/match_scores/2`, { status: 'in_progress', participant1Id: regs[0], participant2Id: regs[2], courtId: 'court2', startedAt: at(12), scores: [{ gameNumber: 1, score1: 5, score2: 3 }], queuePosition: 3, createdAt: at(8) }),
];

export const fixtureDocs = (): SourceDoc[] => {
  const t1 = 'tournaments/t1';
  const c1 = `${t1}/categories/c1`;
  const docs: SourceDoc[] = [
    // users: roles are dropped (O6); one without an email anywhere
    doc('users/uAdmin', { displayName: 'Ada Admin', email: 'ADA.Admin@Example.test', role: 'admin', createdAt: at(1, 1), lastLoginAt: at(2, 1) }),
    doc('users/uOrganizer', { displayName: 'Olly Organizer', email: 'olly@example.test', role: 'organizer', activeOrgId: 'org1', photoURL: 'https://example.test/olly.png', createdAt: at(1, 1) }),
    doc('users/uScorer', { displayName: 'Sam Scorer', role: 'scorekeeper', phone: '+15550000001' }),
    doc('users/uPlayer', { displayName: 'Pat Player', role: 'viewer', isActive: false }),
    doc('users/uNoEmail', { displayName: 'Nobody', role: 'player' }),
    doc('users/bad id!', { displayName: 'Broken' }),

    // organizations (+ members, slug index with one divergent entry)
    doc('organizations/org1', {
      name: 'Riverside Badminton',
      slug: 'riverside',
      contactEmail: 'club@example.test',
      logoUrl: `${STORAGE}/${encodeURIComponent('orgs/org1/logo.png')}?alt=media&token=x`,
      logoPath: 'orgs/org1/logo.png',
      bannerUrl: 'https://cdn.example.test/banner.png',
      sponsors: [{ id: 's1', name: 'Shuttle Co', logoUrl: `${STORAGE}/${encodeURIComponent('orgs/org1/sponsors/s1.png')}?alt=media`, website: 'https://shuttle.example.test' }, 'Plain Sponsor'],
      socialLinks: { instagram: 'riverside' },
      createdBy: 'uOrganizer',
      createdAt: at(1, 1),
    }),
    doc('organizations/org1/members/uOrganizer', { role: 'admin', joinedAt: at(1, 1) }),
    doc('organizations/org1/members/uScorer', { role: 'member' }),
    doc('organizations/org1/members/uGone', { role: 'member' }),
    doc('organizations/org2', { name: 'Second Club', slug: 'riverside', createdBy: 'uAdmin' }),
    doc('organizations/org1/extra/x', { stray: true }),
    doc('orgSlugIndex/riverside', { orgId: 'org1' }),
    doc('orgSlugIndex/stale', { orgId: 'org9' }),

    // global players, email index, a merged identity
    doc('players/gp1', { firstName: 'Ann', lastName: 'Lee', email: 'ann@example.test', userId: 'uPlayer', skillLevel: 5, identityStatus: 'active', stats: { matchesPlayed: 10, wins: 7 }, createdAt: at(1, 1) }),
    doc('players/gp2', { firstName: 'Ben', lastName: 'Ng', email: 'ben@example.test', identityStatus: 'active' }),
    doc('players/gp3', { firstName: 'Ann', lastName: 'Lee', email: 'ann@example.test', identityStatus: 'merged', mergedIntoPlayerId: 'gp1' }),
    doc('players/gp4', { firstName: 'Cy', lastName: 'Dup', email: 'ben@example.test' }),
    doc('playerEmailIndex/ann%40example.test', { playerId: 'gp1' }),
    doc('playerEmailIndex/old%40example.test', { playerId: 'gp9' }),
    doc('mergeRequests/mr1', { sourcePlayerId: 'gp3', targetPlayerId: 'gp1', requestedBy: 'uOrganizer', requestedByRole: 'organizer', status: 'completed', reason: 'duplicate', createdAt: at(3), completedAt: at(4) }),
    doc('mergeRequests/mr2', { sourcePlayerId: 'gp2', targetPlayerId: 'gp1', requestedBy: 'uOrganizer', status: 'pending' }),

    // tournament t1: org-owned, slugged, full workspace
    doc(t1, {
      name: 'Spring Open',
      slug: 'spring-open',
      orgId: 'org1',
      status: 'active',
      format: 'single_elimination',
      sport: 'badminton',
      startDate: at(8),
      endDate: at(20),
      location: 'Hall A',
      timezone: 'America/New_York',
      createdBy: 'uOrganizer',
      organizerIds: ['uOrganizer', 'uScorer', 'uMissing'],
      settings: { matchDurationMinutes: 30, allowSelfRegistration: true },
      tournamentLogo: { url: `${STORAGE}/${encodeURIComponent('tournaments/t1/branding/logo.png')}?alt=media`, storagePath: 'tournaments/t1/branding/logo.png', uploadedAt: at(1) },
      sponsors: [{ name: 'Racket Inc', logoUrl: 'https://other.example.test/r.png', displayOrder: 2 }],
      publicSnapshot: { pushedAt: at(7), pushedBy: 'uOrganizer', version: 3 },
      statsProcessed: true,
      volunteerAccess: {
        checkin: { enabled: true, encryptedPin: encryptPin('4821'), maskedPin: '••21', pinRevision: 1, updatedBy: 'uOrganizer' },
        scorekeeper: { enabled: true, encryptedPin: encryptPin('111111'), pinRevision: 4 },
      },
      createdAt: at(1),
      updatedAt: at(7),
    }),
    doc(c1, {
      name: 'Open Singles',
      type: 'singles',
      format: 'single_elimination',
      status: 'active',
      gender: 'open',
      ageGroup: 'open',
      maxParticipants: 16,
      seedingEnabled: true,
      checkInOpen: true,
      pointsToWin: 21,
      mustWinBy: 2,
      maxPoints: 30,
      gamesPerMatch: 3,
      levelingEnabled: true,
      levelCount: 2,
      createdAt: at(1),
    }),
    doc(`${t1}/categories/c2`, { name: 'Doubles', type: 'doubles', format: 'pool_to_elimination', status: 'registration', scoringConfig: { pointsToWin: 15, mustWinBy: 2, maxPoints: 21, gamesPerMatch: 1 } }),
    doc(`${c1}/levels/lvA`, { name: 'Level A', order: 1, participantCount: 2, eliminationFormat: 'single_elimination', stageId: 0 }),
    doc(`${c1}/levels/bad id`, { name: 'Broken level' }),
    doc(`${c1}/level_assignments/r1`, { levelId: 'lvA', overridden: true }),
    doc(`${c1}/level_assignments/r2`, { levelId: 'lvA' }),
    doc(`${c1}/level_assignments/r9`, { levelId: 'bad level' }),
    doc(`${c1}/level_generation/config`, { mode: 'manual', levelCount: 1, levelNames: ['Level A'], globalBands: [] }),
    doc(`${c1}/level_generation/other`, { mode: 'x' }),
    ...bracketDocs(`${c1}/levels/lvA`, 'c1:lvA', ['r1', 'r2']).slice(0, 7),
    doc(`${t1}/players/p1`, { firstName: 'Ann', lastName: 'Lee', email: 'Ann@Example.test', phone: '+15550001', globalPlayerId: 'gp1', skillLevel: 5, createdAt: at(1) }),
    doc(`${t1}/players/p2`, { firstName: 'Ben', lastName: 'Ng', email: 'ben@example.test', globalPlayerId: 'gp2' }),
    doc(`${t1}/players/p3`, { firstName: 'Cat', lastName: 'Ono', userId: 'uPlayer' }),
    doc(`${t1}/players/p4`, { firstName: 'Dan', lastName: 'Ito' }),
    doc(`${t1}/players/p5`, { firstName: 'Eve', lastName: 'Ray' }),
    doc(`${t1}/players/bad id`, { firstName: 'X' }),
    doc(`${t1}/registrations/r1`, { categoryId: 'c1', playerId: 'p1', participantType: 'player', status: 'checked_in', isCheckedIn: true, checkedInAt: at(9), seed: 1, bibNumber: 7, registeredBy: 'uOrganizer', registeredAt: at(2), approvedAt: at(3), approvedBy: 'uOrganizer' }),
    doc(`${t1}/registrations/r2`, {
      categoryId: 'c1',
      playerId: 'p2',
      participantType: 'player',
      status: 'approved',
      dailyCheckIns: { '2026-05-02': { checkedInAt: at(9), source: 'kiosk', participantPresence: { p2: true } }, '2026-05-03': { checkedInAt: at(9, 3), checkInSource: 'volunteer' } },
      paymentStatus: 'paid',
    }),
    doc(`${t1}/registrations/r3`, { categoryId: 'c1', playerId: 'p3', status: 'pending', registeredAt: at(4) }),
    doc(`${t1}/registrations/r4`, { categoryId: 'c2', playerId: 'p4', partnerPlayerId: 'p5', participantType: 'team', teamName: 'Dan & Eve', status: 'withdrawn' }),
    doc(`${t1}/registrations/r5`, { categoryId: 'c404', playerId: 'p4', status: 'approved' }),
    doc(`${t1}/registrations/r6`, { categoryId: 'c1', playerId: 'p404', status: 'approved' }),
    doc(`${t1}/courts/court1`, { name: 'Court 1', number: 1, status: 'available', createdAt: at(1) }),
    doc(`${t1}/courts/court2`, { name: 'Court 2', number: 2, status: 'in_use', currentMatchId: '2' }),
    doc(`${t1}/courts/court3`, { number: 3, status: 'in_use', currentMatchId: '99' }),
    doc(`${t1}/courts/court4`, { name: 'Court 4', number: 4, status: 'maintenance', maintenanceReason: 'leak' }),
    ...bracketDocs(c1, 'c1', ['r1', 'r2', 'r3']),
    doc(`${c1}/match_scores/42`, { status: 'scheduled' }),
    doc(`${c1}/match_scores/42/corrections/c9`, { reason: 'orphan' }),
    // O14: tournament-root bracket and match_scores
    doc(`${t1}/match_scores/0`, { categoryId: 'c1', status: 'completed', courtId: 'court9', scheduledTime: at(8), winnerId: 'r2' }),
    doc(`${t1}/match_scores/2`, { categoryId: 'c1', plannedCourtId: 'court2', publishedAt: at(6) }),
    doc(`${t1}/match_scores/5`, { status: 'scheduled', participant1Id: 'r1' }),
    doc(`${t1}/match_scores/5/corrections/x1`, { reason: 'old' }),
    doc(`${t1}/match/0`, { id: 0, stage_id: 0, number: 1, opponent1: null, opponent2: null }),
    // feeds
    doc(`${t1}/activities/a1`, { type: 'match_completed', message: 'Ann won', entityId: '0', createdAt: at(10) }),
    doc(`${t1}/audit_logs/al1`, { action: 'score_corrected', actorId: 'uOrganizer', actorName: 'Olly', actorRole: 'organizer', entityType: 'match', entityId: '0', before: { a: 1 }, after: { a: 2 }, details: 'fixed', createdAt: at(11) }),
    doc(`${t1}/alerts/al1`, { type: 'court_idle', severity: 'warning', message: 'Court 1 idle', createdAt: at(12), resolvedAt: at(13) }),
    doc(`${t1}/announcements/an1`, { title: 'Welcome', text: 'Play starts at 9.', order: 1, isActive: true, createdAt: at(5) }),
    doc(`${t1}/tbdSchedule/tb1`, { title: 'Finals', startTime: at(18), endTime: at(19), categoryId: 'c1', roundLabel: 'Final', court: 'Court 1' }),
    doc(`${t1}/unknownSub/u1`, { x: 1 }),

    // t2: org-less (O20), no slug, no timezone, missing org, no owner
    doc('tournaments/t2', { name: 'Garage Cup', status: 'draft', orgId: 'orgMissing', startDate: at(8, 9), volunteerAccess: { checkin: { enabled: true, encryptedPin: 'not.a.pin' }, scorekeeper: { enabled: false } } }),
    // t3: a missing parent (subcollections only)
    doc('tournaments/t3', null),
    doc('tournaments/t3/courts/k1', { name: 'Orphan court' }),
    // t4: invalid slug
    doc('tournaments/t4', { name: 'Bad Slug', slug: 'Bad Slug!', status: 'active', createdBy: 'uOrganizer' }),

    // root collections
    doc('notifications/n1', { userId: 'uOrganizer', type: 'info', title: 'Hi', message: 'Welcome', read: false, createdAt: '2026-05-20T00:00:00.000Z' }),
    doc('notifications/n2', { userId: 'uOrganizer', type: 'info', title: 'Old', message: 'Expired', read: true, createdAt: '2025-01-01T00:00:00.000Z' }),
    doc('reviews/rv1', { rating: 5, quote: 'Great', name: 'Olly', organization: 'Riverside', status: 'approved', isFeatured: true, tournamentId: 't1', submitterUserId: 'uOrganizer', submitterEmail: 'olly@example.test', createdAt: at(13) }),
    doc('bugReports/b1', { message: 'Broken', reporterUserId: 'uOrganizer', pageUrl: '/x', userAgent: 'test', screenshotPath: 'bug-reports/uOrganizer/s.png', screenshotUrl: `${STORAGE}/bug-reports%2FuOrganizer%2Fs.png?alt=media`, status: 'open', createdAt: at(13) }),
    doc('strayCollection/s1', { x: 1 }),
  ];
  return docs;
};

export const fixtureAuth = (): AuthAccount[] => [
  { localId: 'uAdmin', email: 'ada.admin@example.test', emailVerified: true, displayName: 'Ada Admin', providerUserInfo: [{ providerId: 'password', email: 'ada.admin@example.test' }] },
  { localId: 'uOrganizer', email: 'olly@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'google.com', email: 'olly@example.test' }] },
  { localId: 'uScorer', email: 'sam@example.test', providerUserInfo: [{ providerId: 'password' }, { providerId: 'google.com' }] },
  // Owns ann@example.test with a verified email: the link of players/gp1 is trusted (SEC-10).
  { localId: 'uPlayer', email: 'ann@example.test', emailVerified: true, disabled: true, providerUserInfo: [{ providerId: 'password' }] },
  { localId: 'uDupA', email: 'dup@example.test', providerUserInfo: [{ providerId: 'google.com' }] },
  { localId: 'uDupB', email: 'DUP@example.test', providerUserInfo: [{ providerId: 'password' }] },
  { localId: 'uPhone', phoneNumber: '+15550000009', providerUserInfo: [{ providerId: 'phone' }] },
  { localId: 'uAnon', email: 'anon@example.test', providerUserInfo: [] },
];

export const fixtureStorage = (): StorageObject[] => [
  { bucket: 'legacy-bucket', name: 'tournaments/t1/branding/logo.png', size: 100, contentType: 'image/png', md5Hash: 'abc' },
  { bucket: 'legacy-bucket', name: 'orgs/org1/logo.png', size: 50 },
  { bucket: 'legacy-bucket', name: 'bug-reports/uOrganizer/s.png', size: 20, contentType: 'image/png' },
  { bucket: 'legacy-bucket', name: 'public-snapshots/t1.json', size: 10 },
  { bucket: 'legacy-bucket', name: 'misc/thing.bin', size: 5 },
];

export const fixtureSnapshot = (): Snapshot => ({ docs: fixtureDocs(), auth: fixtureAuth(), storage: fixtureStorage() });

/**
 * The rehearsal's duplicate global players (synthetic): gpA and gpB share one email and one name once case, spacing
 * and diacritics are folded, neither has a user or an org. The email index points at gpA and a registration names
 * gpA's row; gpB has its own row in the same tournament (t2), and a team registration names gpB's row as partner.
 */
/** uZoe owns zoe.q@example.test by a verified email, so players/gpA holds the trusted link and survives the merge (#319). */
export const mergeFixtureAuth = (): AuthAccount[] => [{ localId: 'uZoe', email: 'zoe.q@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] }];

export const mergeFixtureDocs = (): SourceDoc[] => [
  doc('players/gpA', { firstName: 'Zoë', lastName: 'Quinn', email: 'zoe.q@example.test', userId: 'uZoe', skillLevel: 4, stats: { overall: { wins: 3, losses: 1, gamesPlayed: 4, tournamentsPlayed: 1 } }, createdAt: '2026-04-02T00:00:00.000Z' }),
  // Same person: every carried field equal (#319); only the email case, the timestamps and the missing link differ.
  doc('players/gpB', { firstName: 'Zoë', lastName: 'Quinn', email: 'Zoe.Q@Example.test', skillLevel: 4, stats: { overall: { wins: 3, losses: 1, gamesPlayed: 4, tournamentsPlayed: 1 } }, createdAt: '2026-04-01T00:00:00.000Z' }),
  doc('playerEmailIndex/zoe.q%40example.test', { playerId: 'gpA' }),
  doc('tournaments/t2/categories/cx', { name: 'Mixed', type: 'doubles', format: 'single_elimination', status: 'registration' }),
  doc('tournaments/t2/players/gpA', { firstName: 'Zoë', lastName: 'Quinn', email: 'zoe.q@example.test', globalPlayerId: 'gpA' }),
  doc('tournaments/t2/players/gpB', { firstName: 'Zoe', lastName: 'Quinn', email: 'zoe.q@example.test', globalPlayerId: 'gpB' }),
  doc('tournaments/t2/players/pOther', { firstName: 'Oli', lastName: 'Other' }),
  doc('tournaments/t2/registrations/rA', { categoryId: 'cx', playerId: 'gpA', participantType: 'player', status: 'approved' }),
  doc('tournaments/t2/registrations/rB', { categoryId: 'cx', playerId: 'pOther', partnerPlayerId: 'gpB', participantType: 'team', teamName: 'Oli & Zoe', status: 'approved', isCheckedIn: true, checkedInAt: '2026-05-09T15:00:00.000Z', participantPresence: { pOther: true, gpB: true } }),
];

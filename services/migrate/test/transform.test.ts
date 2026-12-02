// @vitest-environment node
// Transform unit tests over the legacy fixture (test/fixtures.ts): every rule of DDB 10.1 and the O-decisions it
// implements, plus determinism (reruns produce identical items) and the dry-run report.
import { describe, expect, it } from 'vitest';
import { bracketKeys, keys, createPinHasher, MAX_LEDGER_SLOTS, migratedMatchId, scopeOf, type Item, type MatchStateRecord } from '@courtmastr/services-api';
import { transform, type TransformResult } from '../src/transform';
import { generateSlug } from '../src/transform/tournaments';
import { transformLedger } from '../src/transform/ledger';
import { mergeLegacyMatchScore, usedStagesOf } from '../src/transform/brackets';
import type { SourceData } from '../src/snapshot';
import { TransformState, iso, maskEmail, maskKey, plain, idString } from '../src/transform/common';
import { decryptLegacyPin, transformVolunteerAccess } from '../src/transform/volunteer';
import { validate } from '../src/validate';
import { buildReport, renderMarkdown } from '../src/report';
import { doc, encryptPin, fixtureSnapshot, OPTIONS, PIN_PEPPER, PIN_SECRET, RUN_AT } from './fixtures';

const run = (): TransformResult => transform(fixtureSnapshot(), OPTIONS);
const result = run();
const get = (k: { PK: string; SK: string }): Item | undefined => result.items.find((i) => i.PK === k.PK && i.SK === k.SK);
const rejectOf = (path: string): string | undefined => result.rejects.find((r) => r.path === path)?.reason;

describe('identity', () => {
  it('drops legacy roles and keeps PII on the contact item only', () => {
    const user = get(keys.user('uAdmin'));
    expect(user).toMatchObject({ type: 'User', id: 'uAdmin', displayName: 'Ada Admin', isActive: true });
    expect(user).not.toHaveProperty('role');
    expect(user).not.toHaveProperty('email');
    expect(get(keys.userContact('uAdmin'))).toMatchObject({ type: 'UserContact', email: 'ada.admin@example.test' });
    expect(get(keys.userContact('uScorer'))).toMatchObject({ email: 'sam@example.test', phone: '+15550000001' });
    expect(get(keys.user('uPlayer'))).toMatchObject({ isActive: false });
    expect(get(keys.user('uOrganizer'))).toMatchObject({ activeOrgId: 'org1', photoUrl: 'https://example.test/olly.png' });
    expect(get(keys.userContact('uNoEmail'))).toBeUndefined();
    expect(rejectOf('users/bad id!')).toBe('invalid_id');
  });

  it('reports legacy admins and organizers for the O6 decision', () => {
    expect(result.roles.admins.map((a) => [a.userId, a.approved])).toEqual([['uAdmin', true]]);
    expect(result.roles.organizers.map((o) => o.userId)).toEqual(['uOrganizer']);
    expect(result.roles.scorekeepers).toBe(1);
    expect(result.roles.otherRoles).toEqual({ viewer: 1, player: 1 });
    expect(result.roles.approvedAdminsWithoutUser).toEqual(['uGhostAdmin']);
    expect(result.roles.nonCreatorOrganizers).toEqual([
      { tournamentId: 't1', userId: 'uMissing' },
      { tournamentId: 't1', userId: 'uScorer' },
    ]);
  });

  it('rebuilds org slug claims, members and branding URLs', () => {
    const org = get(keys.org('org1'));
    expect(org).toMatchObject({ type: 'Org', name: 'Riverside Badminton', slug: 'riverside' });
    expect(JSON.stringify(org)).toContain('https://assets.example.test/branding/orgs/org1/logo.png');
    expect(JSON.stringify(org)).toContain('https://cdn.example.test/banner.png');
    expect(get(keys.orgSlug('riverside'))).toMatchObject({ orgId: 'org1' });
    expect(rejectOf('organizations/org2')).toBe('slug_collision');
    expect(rejectOf('organizations/org1/members/uScorer')).toBe('invalid_role');
    expect(result.items.filter((i) => i.type === 'OrgMember')).toHaveLength(1);
    expect(result.sections.orgSlugIndex).toEqual({ legacyEntries: 2, rebuiltClaims: 1, divergent: 1 });
    expect(result.warnings.some((w) => w.code === 'org_without_admin')).toBe(true);
  });

  it('rebuilds email claims from player data; merged identities do not claim; collisions block', () => {
    expect(get(keys.emailClaim('ann@example.test'))).toMatchObject({ playerId: 'gp1' });
    expect(get(keys.emailClaim('ben@example.test'))).toMatchObject({ playerId: 'gp2' });
    expect(rejectOf('players/gp4')).toBe('email_collision');
    expect(result.sections.playerEmailIndex).toMatchObject({ legacyEntries: 2, divergent: 1 });
    expect(get(keys.globalPlayer('gp1'))).toMatchObject({ type: 'GlobalPlayer' });
    expect(get(keys.globalPlayer('gp1'))).not.toHaveProperty('email');
    expect(result.items.find((i) => i.type === 'GlobalPlayerStats' && String(i.PK) === 'GPLAYER#gp1')).toMatchObject({ source: 'legacy' });
    expect(result.items.some((i) => i.type === 'UserPlayerLink')).toBe(true);
  });

  it('maps merge requests, notifications (90-day TTL), reviews and bug reports', () => {
    expect(result.items.filter((i) => i.type === 'MergeRequest')).toHaveLength(2);
    expect(result.items.filter((i) => i.type === 'UserMergeRequest')).toHaveLength(2);
    const notes = result.items.filter((i) => i.type === 'Notification');
    expect(notes).toHaveLength(1);
    expect(typeof notes[0].expiresAt).toBe('number');
    expect(result.warnings.find((w) => w.code === 'notifications_expired')).toBeDefined();
    expect(result.items.find((i) => i.type === 'Review')).toMatchObject({ rating: 5, status: 'approved' });
    expect(result.items.find((i) => i.type === 'BugReport')).toMatchObject({ screenshotKey: 'bug-screenshots/uOrganizer/s.png' });
  });
});

describe('tournaments', () => {
  it('writes META with org index keys, the slug claim and owner memberships', () => {
    const t1 = get(keys.tournament('t1'));
    expect(t1).toMatchObject({ type: 'Tournament', slug: 'spring-open', orgId: 'org1', timezone: 'America/New_York', statsState: 'done', organizerCount: 3, ownerCount: 1 });
    expect(t1?.GSI1PK).toBe('ORG#org1');
    expect(JSON.stringify(t1)).toContain('https://assets.example.test/branding/tournaments/t1/logo.png');
    expect(get(keys.tournamentSlug('spring-open'))).toMatchObject({ tournamentId: 't1' });
    const members = result.items.filter((i) => i.type === 'TournamentMember' && String(i.PK).includes('t1'));
    expect(members.find((m) => m.userId === 'uOrganizer')).toMatchObject({ isOwner: true });
    expect(members.find((m) => m.userId === 'uScorer')).toMatchObject({ isOwner: false });
  });

  it('imports org-less tournaments (O20) with a generated slug and the default timezone', () => {
    const t2 = get(keys.tournament('t2'));
    expect(t2).toMatchObject({ status: 'draft', timezone: 'America/Chicago', createdBy: 'migration', ownerCount: 0 });
    expect(t2).not.toHaveProperty('orgId');
    expect(t2).not.toHaveProperty('GSI1PK');
    expect(result.sections.orgless).toEqual(['t2']);
    expect(String(t2?.slug)).toBe(generateSlug('Garage Cup', 't2'));
    expect(rejectOf('tournaments/t4')).toBe('invalid_slug');
    expect(rejectOf('tournaments/t3/courts/k1')).toBe('orphan');
  });

  it('generates URL-safe, deterministic slugs', () => {
    expect(generateSlug('Spring Open 2026!', 'abc')).toMatch(/^spring-open-2026-[0-9a-f]{6}$/);
    expect(generateSlug('???', 'abc')).toBe(generateSlug('???', 'abc'));
    expect(generateSlug('???', 'abc')).not.toBe(generateSlug('???', 'abd'));
  });

  it('maps categories with scoring, levels, assignments and the level config', () => {
    expect(get(keys.category('t1', 'c1'))).toMatchObject({ type: 'Category', categoryType: 'singles', name: 'Open Singles' });
    expect(JSON.stringify(get(keys.category('t1', 'c2')))).toContain('"pointsToWin":15');
    expect(result.items.filter((i) => i.type === 'Level')).toHaveLength(1);
    expect(result.items.filter((i) => i.type === 'LevelAssignment')).toHaveLength(2);
    expect(result.items.filter((i) => i.type === 'LevelGenConfig')).toHaveLength(1);
    expect(rejectOf('tournaments/t1/categories/c1/level_assignments/r9')).toBe('invalid_id');
  });

  it('maps the roster with contact items and registrations (checked_in is derived, not stored)', () => {
    expect(get(keys.player('t1', 'p1'))).not.toHaveProperty('email');
    expect(get(keys.playerContact('t1', 'p1'))).toMatchObject({ email: 'ann@example.test' });
    expect(get(keys.registration('t1', 'r1'))).toMatchObject({ status: 'approved', seed: 1 });
    expect(get(keys.registration('t1', 'r3'))?.GSI2PK).toBe('REGPENDING');
    expect(get(keys.registration('t1', 'r4'))).toMatchObject({ status: 'withdrawn', partnerPlayerId: 'p5' });
    expect(result.items.filter((i) => i.type === 'RegLink' && String(i.registrationId) === 'r4')).toHaveLength(2);
    expect(rejectOf('tournaments/t1/registrations/r5')).toBe('unknown_category');
    expect(rejectOf('tournaments/t1/registrations/r6')).toBe('unknown_player');
  });

  it('turns dailyCheckIns and the pre-daily fast path into attendance per person in the tournament timezone', () => {
    // r1 checked in 2026-05-02T09:00Z = 05:00 in New York; the person is the global player.
    expect(get(keys.attendance('t1', '2026-05-02', 'gp1'))).toMatchObject({ type: 'Attendance', personId: 'gp1', playerId: 'p1', disposition: 'present' });
    expect(get(keys.attendance('t1', '2026-05-02', 'gp2'))).toMatchObject({ source: 'kiosk', disposition: 'present' });
    expect(get(keys.attendance('t1', '2026-05-03', 'gp2'))).toBeDefined();
    expect(result.items.some((i) => String(i.SK).startsWith('CHECKIN#'))).toBe(false);
  });

  it('turns a registration bib into the person bib and drops the registration field', () => {
    expect(get(keys.bib('t1', 7))).toMatchObject({ type: 'Bib', personId: 'gp1', playerId: 'p1' });
    expect(get(keys.personBib('t1', 'gp1'))).toMatchObject({ bib: 7 });
    expect(get(keys.registration('t1', 'r1'))).not.toHaveProperty('bibNumber');
  });

  it('resolves the court current match from the live MatchState and frees unresolved courts', () => {
    expect(get(keys.court('t1', 'court2'))).toMatchObject({ status: 'in_use', currentMatch: { bracketMatchId: '2', matchId: migratedMatchId('t1', scopeOf('c1'), '2') } });
    expect(get(keys.court('t1', 'court3'))).toMatchObject({ status: 'available' });
    expect(get(keys.court('t1', 'court4'))).toMatchObject({ status: 'maintenance', maintenanceReason: 'leak' });
  });

  it('maps feeds: activities (with the day index), audit, alerts, announcements and TBD entries', () => {
    for (const type of ['Activity', 'AuditEntry', 'Alert', 'Announcement', 'TbdEntry']) expect(result.items.some((i) => i.type === type)).toBe(true);
    expect(result.items.find((i) => i.type === 'Activity')?.GSI2PK).toBe('ACTDAY#2026-05-02');
  });

  it('reports documents no rule maps', () => {
    expect(result.sections.unmapped).toEqual({
      'organizations/*/extra/*': 1,
      'strayCollection/*': 1,
      'tournaments/*/categories/*/level_generation/*': 1,
      'tournaments/*/unknownSub/*': 1,
    });
  });
});

describe('brackets and match state', () => {
  const scope = scopeOf('c1');
  const ms = (id: string): Item | undefined => get(bracketKeys.matchState('t1', scope, id));

  it('stores bracket records, the scope META and a MatchRef per match', () => {
    expect(get(bracketKeys.record('t1', scope, 'participant', 0))).toMatchObject({ type: 'BracketRecord', table: 'participant', idType: 'number' });
    expect(get(bracketKeys.meta('t1', scope))).toMatchObject({ type: 'BracketScope', state: 'ready', categoryId: 'c1', levelId: null });
    expect(get(keys.matchRef('t1', migratedMatchId('t1', scope, '0')))).toMatchObject({ bracketMatchId: '0', scope });
    expect(get(bracketKeys.meta('t1', scopeOf('c1', 'lvA')))).toMatchObject({ levelId: 'lvA' });
  });

  it('derives MatchState from match_scores and participant.name', () => {
    expect(ms('0')).toMatchObject({ status: 'completed', winnerId: 'r1', participant1Id: 'r1', participant2Id: 'r2', courtId: 'court1', corrected: true });
    expect(ms('2')).toMatchObject({ status: 'in_progress', participant1Id: 'r1', participant2Id: 'r3', courtId: 'court2' });
  });

  it('turns a BYE into a walkover for the present side', () => {
    expect(ms('1')).toMatchObject({ status: 'walkover', winnerId: 'r3', bye: true, scores: [] });
  });

  it('merges the legacy root match_scores into the category match (O14): the category doc wins', () => {
    const merged = (result.sections.legacyRoots as { merged: { matchId: string; filledFields: string[]; conflictingFields: string[] }[] }).merged;
    expect(merged.find((m) => m.matchId === '2')?.filledFields).toEqual(expect.arrayContaining(['plannedCourtId', 'publishedAt']));
    expect(merged.find((m) => m.matchId === '0')?.conflictingFields).toEqual(expect.arrayContaining(['courtId', 'winnerId']));
    expect(ms('2')).toMatchObject({ plannedCourtId: 'court2' });
    expect(result.items.filter((i) => i.type === 'LegacyMatchScore')).toHaveLength(1);
    expect(result.outcomes.get('tournaments/t1/match/0')).toBe('archived');
  });

  it('mergeLegacyMatchScore fills only missing fields', () => {
    expect(mergeLegacyMatchScore(null, { status: 'completed', foo: 1 })).toEqual({ data: { status: 'completed' }, filled: ['status'], conflicts: [] });
    expect(mergeLegacyMatchScore({ status: 'scheduled' }, { status: 'completed' }).conflicts).toEqual(['status']);
  });

  it('mergeLegacyMatchScore never fills a legacy result into a category doc that has its own result', () => {
    const merged = mergeLegacyMatchScore({ status: 'ready' }, { status: 'completed', winnerId: 'r2', scores: [{ score1: 21, score2: 3 }], courtId: 'k1' });
    expect(merged.data).toEqual({ status: 'ready', courtId: 'k1' });
    expect(merged.filled).toEqual(['courtId']);
    expect(merged.conflicts).toEqual(['status', 'scores', 'winnerId']);
    expect(mergeLegacyMatchScore({ courtId: 'k1' }, { status: 'completed', winnerId: 'r2' }).filled).toEqual(['status', 'winnerId']);
  });

  it('maps corrections with legacy before/after fields and rejects orphans', () => {
    const corr = result.items.find((i) => i.type === 'Correction');
    expect(JSON.stringify(corr)).toContain('"winnerId":"r2"');
    expect(rejectOf('tournaments/t1/categories/c1/match_scores/42')).toBe('orphan_match_score_empty');
    expect(rejectOf('tournaments/t1/categories/c1/match_scores/42/corrections/c9')).toBe('orphan');
    expect(rejectOf('tournaments/t1/match_scores/5/corrections/x1')).toBe('orphan');
  });
});

describe('participant names that are not registration ids (AGENTS.md section 6)', () => {
  it('blocks without crashing and keeps the display name out of the report', () => {
    const snap = fixtureSnapshot();
    const docs = snap.docs.map((d) => (d.path === 'tournaments/t1/categories/c1/participant/0' && d.data ? { ...d, data: { ...d.data, name: 'Ada Display Name' } } : d));
    expect(docs.some((d) => d.data?.name === 'Ada Display Name')).toBe(true);
    const r = transform({ ...snap, docs }, OPTIONS);
    const v = validate(r, docs);
    expect(v.ok).toBe(false);
    expect(v.findings.find((f) => f.check === 'match_participant_without_registration')?.blocking).toBe(true);
    const report = JSON.stringify(buildReport(r, docs, v, RUN_AT));
    expect(report).not.toContain('Ada Display Name');
    expect(report).toContain('(not an id)');
  });
});

describe('roles only in Firebase custom claims (O6)', () => {
  it('lists claim roles in the role report, also for Auth accounts without a users doc', () => {
    const snap = fixtureSnapshot();
    const auth = [...snap.auth.map((a) => (a.localId === 'uPlayer' ? { ...a, claimRole: 'admin' } : a)), { localId: 'uClaimsOnly', email: 'Claims.Only@example.test', createdAt: '1764000000000', claimRole: 'organizer', providerUserInfo: [] }];
    const r = transform({ ...snap, auth }, OPTIONS);
    expect(r.roles.admins.filter((a) => a.source === 'claims').map((a) => a.userId)).toEqual(['uPlayer']);
    expect(r.roles.organizers.find((o) => o.userId === 'uClaimsOnly')).toMatchObject({ source: 'claims', email: 'claims.only@example.test', createdAt: '2025-11-24T16:00:00.000Z', approved: false });
    expect(r.items.find((i) => i.type === 'User' && i.id === 'uPlayer')).not.toHaveProperty('role');
  });
});

describe('volunteer PINs (O21, SEC-05)', () => {
  it('decrypts legacy ciphertext', () => {
    expect(decryptLegacyPin(encryptPin('739164'), PIN_SECRET)).toBe('739164');
    expect(() => decryptLegacyPin('a.b', PIN_SECRET)).toThrow('Invalid encrypted PIN payload');
    expect(() => decryptLegacyPin(encryptPin('739164'), 'wrong')).toThrow();
  });

  it('re-hashes 6-8 digit PINs, disables short ones and bumps pinRevision', async () => {
    const checkin = get(keys.volunteerSecret('t1', 'checkin'));
    expect(checkin).toMatchObject({ enabled: false, pinRevision: 2 });
    expect(checkin).not.toHaveProperty('pinHash');
    const scorer = get(keys.volunteerSecret('t1', 'scorekeeper'));
    expect(scorer).toMatchObject({ enabled: true, pinRevision: 5 });
    const hasher = createPinHasher(async () => PIN_PEPPER);
    expect(await hasher.verify('111111', String(scorer?.pinHash))).toBe(true);
    expect(await hasher.verify('111112', String(scorer?.pinHash))).toBe(false);
    expect(JSON.stringify(result.items)).not.toMatch(/encryptedPin|maskedPin/);
    const pins = result.sections.volunteerPins as { tournamentId: string; role: string; outcome: string; weak?: boolean }[];
    expect(pins.map((p) => `${p.tournamentId}/${p.role}:${p.outcome}${p.weak ? ':weak' : ''}`)).toEqual([
      't1/checkin:disabled_short_pin',
      't1/scorekeeper:hashed:weak',
      't2/checkin:disabled_undecryptable',
      't2/scorekeeper:no_pin',
    ]);
  });

  it('disables every PIN without the secret or pepper, and refuses non-numeric PINs', () => {
    const state = new TransformState({ ...OPTIONS, pinSecret: undefined });
    const items = transformVolunteerAccess('tx', { checkin: { enabled: true, encryptedPin: encryptPin('123456') } }, RUN_AT, state);
    expect(items[0]).toMatchObject({ enabled: false });
    expect((state.sections.volunteerPins as { outcome: string }[])[0].outcome).toBe('disabled_no_secret');
    const state2 = new TransformState(OPTIONS);
    transformVolunteerAccess('tx', { scorekeeper: { enabled: true, encryptedPin: encryptPin('12ab56') } }, RUN_AT, state2);
    expect((state2.sections.volunteerPins as { outcome: string }[])[0].outcome).toBe('disabled_invalid_pin');
    expect(transformVolunteerAccess('tx', 'nope', RUN_AT, state2)).toEqual([]);
  });
});

describe('determinism, platform counters and helpers', () => {
  it('produces identical items on a rerun (DDB 10.2 step 10)', () => {
    expect(JSON.stringify(run().items)).toBe(JSON.stringify(result.items));
  });

  it('seeds PLATFORM/COUNTERS', () => {
    // 4 legacy global players plus one new person each for roster rows p3, p4 and p5, which had none (spec 07 decision 2).
    expect(get(keys.platformCounters)).toMatchObject({ orgs: 2, users: 5, tournaments: 2, players: 7, tournamentsCreatedLast30d: 1 });
  });

  it('seeds PLATFORM/COUNTERS identically on a rerun of the same data, so a reload finds it unchanged', () => {
    const later = transform(fixtureSnapshot(), { ...OPTIONS, runAt: new Date(Date.parse(OPTIONS.runAt) + 60_000).toISOString() });
    const counters = later.items.find((i) => i.PK === keys.platformCounters.PK && i.SK === keys.platformCounters.SK);
    expect(counters).toEqual(get(keys.platformCounters));
    expect(counters?.updatedAt).not.toBe(OPTIONS.runAt);
  });

  it('builds the storage manifest', () => {
    expect(result.storageManifest.map((m) => m.action)).toEqual(['copy', 'copy', 'copy', 'skip_regenerated', 'unmapped']);
    expect(result.urlRewrites.length).toBeGreaterThanOrEqual(2);
  });

  it('value helpers', () => {
    expect(iso('2026-05-01T10:00:00Z')).toBe('2026-05-01T10:00:00.000Z');
    expect(iso(1_700_000_000_000)).toBe(new Date(1_700_000_000_000).toISOString());
    expect(iso('not a date')).toBeUndefined();
    expect(iso({ seconds: 1, nanoseconds: 0 })).toBe('1970-01-01T00:00:01.000Z');
    expect(maskEmail('someone@example.test')).toBe('s***@example.test');
    expect(maskEmail(undefined)).toBeUndefined();
    expect(maskKey('EMAIL#someone@example.test|CLAIM')).toBe('EMAIL#s***@example.test|CLAIM');
    expect(maskKey('TOURN#t1|REG#r1')).toBe('TOURN#t1|REG#r1');
    expect(plain([1, { a: null }])).toEqual([1, { a: null }]);
    expect(idString(7)).toBe('7');
    expect(idString('x')).toBe('x');
    const state = new TransformState(OPTIONS);
    state.add({ PK: 'A', SK: 'B', type: 'X' }, 'p');
    state.add({ PK: 'A', SK: 'B', type: 'X' }, 'p');
    expect(state.rejects[0].reason).toBe('duplicate_key');
    state.mark('p', 'mapped');
    expect(state.outcomes.get('p')).toBe('rejected');
    expect(state.get('A', 'B')).toBeDefined();
    expect(state.has('A', 'C')).toBe(false);
  });
});

describe('validation and report', () => {
  const snapshot = fixtureSnapshot();
  const validation = validate(result, snapshot.docs);

  it('blocks on collisions and invalid ids, and lists them', () => {
    expect(validation.ok).toBe(false);
    expect(validation.findings.filter((f) => f.blocking).map((f) => f.check)).toEqual(['reject_email_collision', 'reject_invalid_id', 'reject_invalid_slug', 'reject_slug_collision']);
  });

  it('checks item invariants', () => {
    const bad = {
      ...result,
      items: [
        ...result.items,
        { PK: 'USER#x', SK: 'PROFILE', type: 'User', role: 'admin', email: 'x@example.test' },
        { PK: 'TOURN#t1', SK: 'PRIVATE#VOL#x', type: 'VolunteerSecret', tournamentId: 't1', enabled: true, encryptedPin: 'a' },
        { ...bracketKeys.matchState('t1', scopeOf('c1'), '77'), type: 'MatchState', tournamentId: 't1', scope: scopeOf('c1'), bracketMatchId: '77', participant1Id: 'ghost' },
        { PK: 'TOURN#t1', SK: 'REGLINK#rX#pX', type: 'RegLink', tournamentId: 't1', playerId: 'pX' },
        { PK: 'TOURN#t1', SK: 'REG#rX', type: 'Registration', tournamentId: 't1', categoryId: 'cX', status: 'checked_in' },
        { PK: 'TOURN#t1', SK: 'BIG', type: 'Blob', blob: 'x'.repeat(400 * 1024) },
        { PK: '', SK: 'X' },
      ].filter((i) => i.SK !== 'COUNTERS'),
      rejects: [...result.rejects, { path: 'q', entity: 'PendingScoreEvent', reason: 'pending_score_event' }],
    } as TransformResult;
    const checks = validate(
      { ...bad, items: bad.items.filter((i) => !(i.PK === 'PLATFORM' && i.SK === 'COUNTERS')) },
      [...snapshot.docs, { path: 'never/seen', data: {} }],
    ).findings.map((f) => f.check);
    for (const c of [
      'role_on_user',
      'pii_on_non_contact_item',
      'legacy_pin_material',
      'enabled_volunteer_without_hash',
      'match_state_without_bracket_match',
      'match_participant_without_registration',
      'reglink_without_player',
      'registration_without_category',
      'registration_status_checked_in',
      'item_too_large',
      'missing_key',
      'missing_type',
      'pending_score_events_not_drained',
      'document_without_outcome',
      'platform_counters_missing',
    ])
      expect(checks).toContain(c);
  });

  it('reports people, bib, attendance and revision checks without blocking (spec 07 7a)', () => {
    const PEOPLE_CHECKS = ['attendance_person_not_on_roster', 'final_match_without_revision', 'person_on_two_courts', 'person_with_two_bibs', 'revision_winner_mismatch'];
    expect(validation.findings.map((f) => f.check).filter((c) => PEOPLE_CHECKS.includes(c))).toEqual([]);
    const live = (court: string, id: string): Item => ({ PK: 'TOURN#tz', SK: `MS#${id}`, type: 'MatchState', tournamentId: 'tz', scope: scopeOf('cz'), bracketMatchId: id, status: 'in_progress', courtId: court, participant1Id: 'rz' });
    const final = (id: string, winnerId: string): Item => ({ PK: 'TOURN#tz', SK: `MS#${id}`, type: 'MatchState', tournamentId: 'tz', scope: scopeOf('cz'), bracketMatchId: id, status: 'completed', apiMatchId: id, winnerId });
    const extra: Item[] = [
      { ...keys.player('tz', 'pz'), type: 'TournamentPlayer', tournamentId: 'tz', id: 'pz', globalPlayerId: 'gz' },
      { PK: 'TOURN#tz', SK: 'REGLINK#rz#pz', type: 'RegLink', tournamentId: 'tz', registrationId: 'rz', playerId: 'pz' },
      live('court-a', 'm1'),
      live('court-b', 'm2'),
      { ...keys.bib('tz', 1), type: 'Bib', tournamentId: 'tz', bib: 1, personId: 'gz' },
      { ...keys.bib('tz', 2), type: 'Bib', tournamentId: 'tz', bib: 2, personId: 'gz' },
      { ...keys.attendance('tz', '2026-01-01', 'ghost'), type: 'Attendance', tournamentId: 'tz', personId: 'ghost' },
      final('m3', 'rz'),
      final('m4', 'rz'),
      { ...keys.resultRevision('tz', 'm4', 1), type: 'ResultRevision', tournamentId: 'tz', matchId: 'm4', number: 1, winnerId: 'other' },
    ];
    const findings = validate({ ...result, items: [...result.items, ...extra] }, snapshot.docs).findings.filter((f) => PEOPLE_CHECKS.includes(f.check));
    expect(findings.map((f) => f.check)).toEqual(PEOPLE_CHECKS);
    expect(findings.every((f) => !f.blocking && f.count === 1)).toBe(true);
  });

  it('checks past-day attendance against the legacy check-ins on the item set (spec 07 7a)', () => {
    const ATT = ['attendance_differs_from_legacy', 'attendance_missing_for_legacy_check_in', 'attendance_without_legacy_check_in'];
    expect(validation.findings.filter((f) => ATT.includes(f.check))).toEqual([]);
    const att = result.items.filter((i) => i.type === 'Attendance');
    expect(att.length).toBeGreaterThan(1);
    const [flipped, dropped] = att;
    const items = [
      ...result.items.filter((i) => i !== flipped && i !== dropped),
      { ...flipped, disposition: flipped.disposition === 'present' ? 'absent' : 'present' },
      { ...keys.attendance('t1', '2020-01-01', 'nobody'), type: 'Attendance', tournamentId: 't1', personId: 'nobody', dateKey: '2020-01-01', disposition: 'present' },
    ];
    const found = validate({ ...result, items }, snapshot.docs).findings.filter((f) => ATT.includes(f.check));
    expect(found.map((f) => f.check)).toEqual(ATT);
    expect(found.every((f) => !f.blocking)).toBe(true);
  });

  it('renders JSON and markdown reports with masked emails', () => {
    const report = buildReport(result, snapshot.docs, validation, RUN_AT);
    expect(report.ok).toBe(false);
    expect(report.sourceByPattern['tournaments/*/registrations/*']).toMatchObject({ mapped: 4, rejected: 2 });
    expect(report.roles.admins[0].email).toBe('a***@example.test');
    expect(report.storage).toEqual({ copy: 3, skipRegenerated: 1, unmapped: 1, bytes: 170 });
    const md = renderMarkdown(report);
    expect(md).toContain('**BLOCKED**');
    expect(md).toContain('reject_slug_collision');
    expect(md).not.toContain('ada.admin@example.test');
    expect(md).not.toMatch(/olly@example\.test/);
    const clean = renderMarkdown(buildReport({ ...result, rejects: [], warnings: [] }, [], { ok: true, findings: [] }, RUN_AT));
    expect(clean).toContain('**PASS**');
    expect(clean).toContain('No findings.');
  });
});

describe('venues (spec 03, transition 3a at import)', () => {
  it('gives each tournament its venue, listing, use item and marker, and puts its courts under the venue', () => {
    expect(get(keys.tournament('t1'))).toMatchObject({ venueId: 't1' });
    expect(get(keys.venue('t1'))).toMatchObject({ type: 'Venue', id: 't1', orgId: 'org1', ver: 1 });
    expect(get(keys.orgVenue('org1', 't1'))).toMatchObject({ type: 'VenueListing', venueId: 't1' });
    expect(get(keys.venueUse('t1', 't1'))).toMatchObject({ type: 'VenueUse', tournamentId: 't1', status: 'active' });
    expect(get(keys.transition('t1', '3a'))).toMatchObject({ type: 'Transition', name: '3a' });
    expect(get(keys.court('t1', 'court1'))).toMatchObject({ type: 'Court', venueId: 't1' });
  });
});


describe('people (spec 07 decision 2)', () => {
  const base = fixtureSnapshot();
  const snapshot = { ...base, docs: [...base.docs,
    doc('tournaments/t1/players/q1', { firstName: 'Pat', lastName: 'Kim', email: 'pat@example.test' }),
    doc('tournaments/t1/players/q2', { firstName: 'Sam', lastName: 'Kim', email: 'PAT@example.test' }),
    doc('tournaments/t3', { name: 'Second Open', status: 'draft', orgId: 'org1', startDate: '2026-07-01T09:00:00.000Z' }),
    doc('tournaments/t3/players/q3', { firstName: ' pat', lastName: 'KIM', email: 'pat@example.test' }),
    doc('tournaments/t2/players/q4', { firstName: 'Pat', lastName: 'Kim', email: 'pat@example.test' }),
  ] };
  const people = transform(snapshot, OPTIONS);
  const row = (t: string, p: string): Item | undefined => people.items.find((i) => i.PK === keys.player(t, p).PK && i.SK === keys.player(t, p).SK);
  const personOf = (t: string, p: string): string => String(row(t, p)?.globalPlayerId);

  it('gives every roster row a person; same org, email and name share one', () => {
    for (const [t, p] of [['t1', 'q1'], ['t1', 'q2'], ['t3', 'q3'], ['t2', 'q4'], ['t1', 'p3']]) expect(personOf(t, p)).toMatch(/^gp_/);
    expect(personOf('t3', 'q3')).toBe(personOf('t1', 'q1'));
    // Same email, different name: two people. Another org (t2 is org-less): never shared.
    expect(personOf('t1', 'q2')).not.toBe(personOf('t1', 'q1'));
    expect(personOf('t2', 'q4')).not.toBe(personOf('t1', 'q1'));
    const person = people.items.find((i) => i.type === 'GlobalPlayer' && i.id === personOf('t1', 'q1'));
    expect(person).toMatchObject({ userId: null, isVerified: false, identityStatus: 'active' });
    expect(person).not.toHaveProperty('emailClaim');
  });

  it('reports created, shared and possible duplicates by id only', () => {
    const section = people.sections.people as { created: number; shared: number; possible_duplicate: { personId: string; otherPersonId: string }[] };
    expect(section.shared).toBe(1);
    expect(section.possible_duplicate).toContainEqual({ personId: personOf('t1', 'q2'), otherPersonId: personOf('t1', 'q1') });
    const report = JSON.stringify(buildReport(people, snapshot.docs, validate(people, snapshot.docs), RUN_AT).sections);
    expect(report).not.toContain('pat@example.test');
    expect(report).not.toContain('rosterPeople');
  });

  it('is deterministic across runs', () => {
    expect(personOf('t1', 'q1')).toBe(String(transform(snapshot, OPTIONS).items.find((i) => i.PK === keys.player('t1', 'q1').PK && i.SK === keys.player('t1', 'q1').SK)?.globalPlayerId));
  });
});

describe('revision 1 (spec 07 decision 3)', () => {
  const states = result.items.filter((i) => i.type === 'MatchState');
  const revisions = result.items.filter((i) => i.type === 'ResultRevision');

  it('every final, non-bye match has revision 1 from the backfill builder; nothing else has one', () => {
    const finals = states.filter((m) => (m.status === 'completed' || m.status === 'walkover') && m.bye !== true);
    expect(finals.length).toBeGreaterThan(0);
    for (const m of finals) {
      expect(m.resultRevision).toBe(1);
      expect(m.scoringRules).toBeDefined();
      const rev = revisions.find((r) => r.matchId === m.apiMatchId);
      expect(rev).toMatchObject({ number: 1, kind: 'official', source: 'backfill', replaces: null });
      expect(rev?.winnerId).toBe(m.winnerId);
      const sides = rev?.sides as { a: { registrationId: string | null; personIds: string[] }; b: { registrationId: string | null; personIds: string[] } };
      expect(sides.a.registrationId).toBe(m.participant1Id);
      if (m.participant1Id) expect(sides.a.personIds.length).toBeGreaterThan(0);
    }
    expect(revisions).toHaveLength(finals.length);
    for (const m of states.filter((x) => x.bye === true || !(x.status === 'completed' || x.status === 'walkover'))) expect(m.resultRevision).toBeUndefined();
  });
});

describe('usedStages and transition 2a (spec 07 decisions 6, 7)', () => {
  const stage = (id: number, type: string) => ({ id, type }) as unknown as import('@courtmastr/services-api').BracketRecord;
  const tables = (stages: ReturnType<typeof stage>[]) => ({ stage: stages, group: [], round: [], match: [], match_game: [], participant: [] }) as unknown as Parameters<typeof usedStagesOf>[0];

  it('marks a pool used by its elimination stage, or by level brackets', () => {
    expect(usedStagesOf(tables([stage(0, 'round_robin'), stage(1, 'single_elimination')]), 'c2', false)).toEqual({ usedStages: { '0': ['elim-1'] } });
    expect(usedStagesOf(tables([stage(0, 'round_robin')]), 'c1', true)).toEqual({ usedStages: { '0': ['levels-c1'] } });
    expect(usedStagesOf(tables([stage(0, 'round_robin')]), 'c1', false)).toEqual({});
    expect(usedStagesOf(tables([stage(0, 'single_elimination')]), 'c1', true)).toEqual({});
  });

  it('writes TRANSITION#2a only when no match is live', () => {
    const live = result.items.some((i) => i.type === 'MatchState' && i.tournamentId === 't1' && i.status === 'in_progress');
    expect(Boolean(get(keys.transition('t1', '2a')))).toBe(!live);
  });
});

describe('calendar (spec 07 decisions 4 and 5)', () => {
  const ms0 = 'tournaments/t1/categories/c1/match_scores/0';
  const ms2 = 'tournaments/t1/categories/c1/match_scores/2';
  /** Match 0 planned 09:00-09:30 New York on court1, locked and published; match 2 on court1 at 09:20 (both hold r1). */
  const planned = (): ReturnType<typeof fixtureSnapshot> => {
    const base = fixtureSnapshot();
    const docs = base.docs.map((d) => {
      if (d.path === ms0) return { ...d, data: { ...d.data, plannedStartAt: '2026-05-02T13:00:00.000Z', plannedEndAt: '2026-05-02T13:30:00.000Z', lockedTime: true, scheduleStatus: 'published' } };
      if (d.path === ms2) return { ...d, data: { ...d.data, plannedStartAt: '2026-05-02T13:20:00.000Z', plannedCourtId: 'court1' } };
      return d;
    });
    return { ...base, docs };
  };
  const matchState = (r: TransformResult, id: string): Item | undefined => r.items.find((i) => i.type === 'MatchState' && i.scope === scopeOf('c1', null) && i.bracketMatchId === id);

  it('writes one ledger day per venue day with owner, people and flags, and the plan claim on each match', () => {
    const r = transform(planned(), OPTIONS);
    const ledger = r.items.find((i) => i.PK === keys.ledger('t1', '2026-05-02').PK && i.SK === keys.ledger('t1', '2026-05-02').SK);
    const m0 = matchState(r, '0');
    const m2 = matchState(r, '2');
    expect(ledger).toMatchObject({ type: 'Ledger', venueId: 't1', day: '2026-05-02', ver: 1, windowsVer: 0, windows: [] });
    const slots = ledger?.slots as Record<string, string>;
    expect(slots[String(m0?.apiMatchId)]).toBe('court1|540|570|LP|c1|gp1,gp2|t:t1');
    // Match 2 takes publishedAt from the merged legacy root document, so it was published.
    expect(slots[String(m2?.apiMatchId)]).toMatch(/^court1\|560\|590\|P\|c1\|gp1,gp_[0-9a-f]+\|t:t1$/);
    expect(m0).toMatchObject({ planVer: 1, planDay: '2026-05-02', planClaim: '2026-05-02@1', scheduleStatus: 'published', lockedTime: true, plannedEndAt: '2026-05-02T13:30:00.000Z', publishedCourtId: 'court1' });
    // No end in the legacy plan: the tournament's match duration (30 minutes).
    expect(m2).toMatchObject({ planVer: 1, plannedCourtId: 'court1', plannedEndAt: '2026-05-02T13:50:00.000Z', scheduleStatus: 'published' });
    expect(m2).not.toHaveProperty('lockedTime');
  });

  it('counts breaks on past days by code and never blocks on them', () => {
    const snapshot = planned();
    const r = transform(snapshot, OPTIONS);
    const calendar = r.sections.calendar as { slotsPerVenueDay: Record<string, number>; breaks: { past: Record<string, number>; future: unknown[] } };
    expect(calendar.slotsPerVenueDay).toEqual({ 't1|2026-05-02': 2 });
    expect(calendar.breaks.past).toEqual({ COURT_OVERLAP: 1, PLAYER_OVERLAP: 1 });
    expect(calendar.breaks.future).toEqual([]);
    expect(validate(r, snapshot.docs).findings.find((f) => f.check === 'calendar_future_break')).toBeUndefined();
  });

  it('lists breaks on the run day or later by match id, and the validator blocks on them', () => {
    const snapshot = planned();
    const r = transform(snapshot, { ...OPTIONS, runAt: '2026-05-01T00:00:00.000Z' });
    const m0 = String(matchState(r, '0')?.apiMatchId);
    const m2 = String(matchState(r, '2')?.apiMatchId);
    const calendar = r.sections.calendar as { breaks: { past: Record<string, number>; future: { matchId: string; code: string; conflictingMatchId?: string }[] } };
    expect(calendar.breaks.past).toEqual({});
    expect(calendar.breaks.future).toEqual([
      { matchId: m0, code: 'COURT_OVERLAP', conflictingMatchId: m2 },
      { matchId: m0, code: 'PLAYER_OVERLAP', conflictingMatchId: m2 },
    ]);
    const v = validate(r, snapshot.docs);
    expect(v.findings.find((f) => f.check === 'calendar_future_break')).toMatchObject({ blocking: true, count: 2 });
    expect(v.ok).toBe(false);
  });

  it('writes no slot on a court the tournament does not have, and counts it', () => {
    const base = planned();
    const r = transform({ ...base, docs: base.docs.map((d) => (d.path === ms2 ? { ...d, data: { ...d.data, plannedCourtId: 'court404' } } : d)) }, OPTIONS);
    expect((r.sections.calendar as { breaks: { past: Record<string, number> } }).breaks.past).toEqual({ COURT_MISSING: 1 });
    expect(matchState(r, '2')).not.toHaveProperty('planVer');
  });

  const withMs2 = (data: SourceData): ReturnType<typeof fixtureSnapshot> => {
    const base = planned();
    return { ...base, docs: base.docs.map((d) => (d.path === ms2 ? { ...d, data: { ...d.data, ...data } } : d)) };
  };
  type Calendar = { reconcile: { plannedIn: number; slots: number; skipped: number }; pastUnslotted: number; breaks: { past: Record<string, number>; future: { matchId: string; code: string }[] } };

  it('reports a plan with a start but no court (time-only legacy plan) and keeps the reconcile whole', () => {
    const base = planned();
    // The root document supplies plannedCourtId court2 for match 2; drop it on both copies.
    const docs = base.docs.map((d) => (d.path === ms2 || d.path === 'tournaments/t1/match_scores/2' ? { ...d, data: { ...d.data, plannedCourtId: null, courtId: null } } : d));
    const snapshot = { ...base, docs };
    const past = transform(snapshot, OPTIONS);
    const calendar = past.sections.calendar as Calendar;
    expect(calendar.breaks.past).toEqual({ COURT_UNSET: 1 });
    expect(calendar.reconcile).toEqual({ plannedIn: 2, slots: 1, skipped: 1 });
    expect(validate(past, snapshot.docs).findings.find((f) => f.check === 'calendar_plans_unaccounted')).toBeUndefined();

    // History: a past time-only plan keeps its copy and published time, with no slot.
    expect(calendar.pastUnslotted).toBe(1);
    expect(matchState(past, '2')).toMatchObject({ plannedStartAt: '2026-05-02T13:20:00.000Z', publishedAt: expect.any(String) });
    expect(matchState(past, '2')).not.toHaveProperty('planVer');

    // Planner ruling: a future one is reported as a match to re-plan, lands unplanned, and does not block (exit 0).
    const future = transform(snapshot, { ...OPTIONS, runAt: '2026-05-01T00:00:00.000Z' });
    const m2 = String(matchState(future, '2')?.apiMatchId);
    expect((future.sections.calendar as Calendar).breaks.future).toEqual([{ matchId: m2, code: 'COURT_UNSET' }]);
    expect((future.sections.calendar as Calendar).pastUnslotted).toBe(0);
    for (const field of ['plannedStartAt', 'plannedEndAt', 'plannedCourtId', 'publishedAt', 'publishedStartAt', 'scheduleStatus']) expect(matchState(future, '2')).not.toHaveProperty(field);
    const v = validate(future, snapshot.docs);
    expect(v.findings.find((f) => f.check === 'calendar_replan')).toMatchObject({ blocking: false, count: 1 });
    expect(v.findings.find((f) => f.check === 'calendar_future_break')).toBeUndefined();
    // The fixture carries unrelated blocking rejects (email and slug collisions); no calendar finding blocks.
    expect(v.findings.filter((f) => f.blocking && f.check.startsWith('calendar'))).toEqual([]);
  });

  it('keeps a draft time a draft when a stale publishedAt is left on it', () => {
    const r = transform(withMs2({ scheduleStatus: 'draft', publishedAt: '2026-04-30T12:00:00.000Z' }), OPTIONS);
    const ledger = r.items.find((i) => i.type === 'Ledger') as Item;
    const m2 = matchState(r, '2');
    expect((ledger.slots as Record<string, string>)[String(m2?.apiMatchId)]).toMatch(/^court1\|560\|590\|\|c1\|/);
    expect(m2).toMatchObject({ scheduleStatus: 'draft' });
    expect(m2).not.toHaveProperty('publishedStartAt');
    expect(m2).not.toHaveProperty('publishedAt');
  });

  it('skips a plan that crosses the end of its venue day', () => {
    const r = transform(withMs2({ plannedStartAt: '2026-05-03T03:50:00.000Z', plannedEndAt: '2026-05-03T04:20:00.000Z' }), OPTIONS);
    expect((r.sections.calendar as Calendar).breaks.past).toEqual({ OUTSIDE_VENUE_DAY: 1 });
    expect((r.sections.calendar as Calendar).reconcile).toEqual({ plannedIn: 2, slots: 1, skipped: 1 });
  });

  it('skips a plan whose slot fields hold a separator', () => {
    const state = Object.assign(new TransformState(OPTIONS), { has: () => true });
    const plans = [{ apiMatchId: 'm1', scope: 'x', bracketMatchId: '1', plannedStartAt: '2026-05-02T13:00:00.000Z', plannedCourtId: 'court1', categoryId: 'c|1' }] as unknown as MatchStateRecord[];
    transformLedger({ tournamentId: 't1', timeZone: 'America/New_York', settings: undefined, matchStates: plans, personsOf: () => [], createdAt: OPTIONS.runAt }, state);
    expect((state.sections.calendar as Calendar).breaks.past).toEqual({ BAD_SLOT_FIELD: 1 });
    expect((state.sections.calendar as Calendar).reconcile).toEqual({ plannedIn: 1, slots: 0, skipped: 1 });
  });

  it('skips every plan of a venue day that holds more slots than one ledger item can', () => {
    expect((transform(planned(), OPTIONS).sections.calendar as Calendar).reconcile.skipped).toBe(0);
    const many = Array.from({ length: MAX_LEDGER_SLOTS + 1 }, (_, i) => ({
      apiMatchId: `m${i}`, scope: 'x', bracketMatchId: String(i), plannedStartAt: '2026-05-02T13:00:00.000Z', plannedCourtId: 'court1', categoryId: 'c1',
    })) as unknown as MatchStateRecord[];
    const state = Object.assign(new TransformState(OPTIONS), { has: () => true });
    transformLedger(
      { tournamentId: 't1', timeZone: 'America/New_York', settings: undefined, matchStates: many, personsOf: () => [], createdAt: OPTIONS.runAt },
      state,
    );
    const calendar = state.sections.calendar as Calendar;
    expect(calendar.breaks.past).toEqual({ VENUE_DAY_FULL: MAX_LEDGER_SLOTS + 1 });
    expect(calendar.reconcile).toEqual({ plannedIn: MAX_LEDGER_SLOTS + 1, slots: 0, skipped: MAX_LEDGER_SLOTS + 1 });
  });

  it('lists every plan of a tournament whose time zone is invalid, without throwing', () => {
    const state = new TransformState(OPTIONS);
    const plans = [{ apiMatchId: 'm1', scope: 'x', bracketMatchId: '1', plannedStartAt: '2026-05-02T13:00:00.000Z', plannedCourtId: 'court1' }] as unknown as MatchStateRecord[];
    transformLedger(
      { tournamentId: 't1', timeZone: 'Mars/Olympus', settings: undefined, matchStates: plans, personsOf: () => [], createdAt: OPTIONS.runAt },
      state,
    );
    expect((state.sections.calendar as Calendar).breaks.future).toEqual([{ matchId: 'm1', code: 'BAD_TIME_ZONE' }]);
    expect((state.sections.calendar as Calendar).reconcile).toEqual({ plannedIn: 1, slots: 0, skipped: 1 });
  });

  it('reports a slot whose match is missing', () => {
    const snapshot = planned();
    const r = transform(snapshot, OPTIONS);
    const ledger = r.items.find((i) => i.type === 'Ledger') as Item;
    const withGhost = { ...r, items: r.items.map((i) => (i === ledger ? { ...ledger, slots: { ...(ledger.slots as Record<string, string>), ghost1: 'court1|600|630||c1||t:t1' } } : i)) };
    expect(validate(withGhost, snapshot.docs).findings.find((f) => f.check === 'ledger_slot_without_match')).toMatchObject({ blocking: false, count: 1 });
    expect(validate(r, snapshot.docs).findings.find((f) => f.check === 'ledger_slot_without_match')).toBeUndefined();
  });
});

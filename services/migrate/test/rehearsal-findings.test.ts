// @vitest-environment node
// Findings of the first production-snapshot rehearsal, rebuilt as synthetic fixtures: duplicate global players that
// merge, stale failed score events, orphan match scores with and without a result, the "All Divisions" TBD row,
// password accounts without provider info, the legacy public snapshot URL and the .firebasestorage.app bucket.
import { describe, expect, it } from 'vitest';
import { keys, type Item } from '@courtmastr/services-api';
import { transform } from '../src/transform';
import { validate } from '../src/validate';
import { buildReport, renderMarkdown } from '../src/report';
import { rosterAliasesFromReport } from '../src/parity';
import { buildCognitoExport } from '../src/cognito';
import { readAuthExport } from '../src/extract';
import { rewriteAssetUrl, storagePathOfUrl, type UrlRewrite } from '../src/storage';
import { normalizedName, type PlayerMerge } from '../src/transform/identity';
import type { AuthAccount, SourceData, SourceDoc } from '../src/snapshot';
import { doc, fixtureSnapshot, mergeFixtureAuth, mergeFixtureDocs, OPTIONS, RUN_AT } from './fixtures';

const runWith = (extra: readonly SourceDoc[], options = OPTIONS, auth: readonly AuthAccount[] = []): ReturnType<typeof transform> => {
  const snap = fixtureSnapshot();
  return transform({ ...snap, docs: [...snap.docs, ...extra], auth: [...snap.auth, ...auth] }, options);
};
const find = (items: readonly Item[], k: { PK: string; SK: string }): Item | undefined => items.find((i) => i.PK === k.PK && i.SK === k.SK);

describe('duplicate global players sharing an email (merge)', () => {
  const extra = [
    ...mergeFixtureDocs(),
    // gpB also plays t1 alone: that row stays and points at the survivor.
    doc('tournaments/t1/players/gpB', { firstName: 'Zoe', lastName: 'Quinn', globalPlayerId: 'gpB' }),
    doc('mergeRequests/mr3', { sourcePlayerId: 'gpB', targetPlayerId: 'gp2', requestedBy: 'uOrganizer', status: 'pending' }),
    doc('players/gpOld', { firstName: 'Zoe', lastName: 'Quinn', identityStatus: 'merged', mergedIntoPlayerId: 'gpB' }),
    // Same email and name, but linked to two different users: stays a blocking collision.
    // Both links are trusted: one user owns the address by verified email, the other by a Google identity.
    doc('players/gpU1', { firstName: 'Uma', lastName: 'Lin', email: 'uma@example.test', userId: 'uUma1' }),
    doc('players/gpU2', { firstName: 'Uma', lastName: 'Lin', email: 'uma@example.test', userId: 'uUma2' }),
  ];
  const umaAuth: AuthAccount[] = [
    { localId: 'uUma1', email: 'uma@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] },
    { localId: 'uUma2', email: 'uma.other@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'google.com', email: 'Uma@example.test' }] },
  ];
  const r = runWith(extra, OPTIONS, [...umaAuth, ...mergeFixtureAuth()]);
  const docs = [...fixtureSnapshot().docs, ...extra];
  const merges = r.sections.mergedPlayers as PlayerMerge[];

  it('folds names (case, spacing, diacritics)', () => {
    expect(normalizedName(' Zoë ', 'QUINN')).toBe(normalizedName('zoe', ' quinn '));
    expect(normalizedName('Zoe', 'Quinn')).not.toBe(normalizedName('Zoe', 'Quinne'));
  });

  it('keeps the doc with the trusted link as survivor and marks the loser merged, not rejected', () => {
    expect(merges.map((m) => [m.survivorId, m.loserId])).toEqual([['gpA', 'gpB']]);
    expect(r.outcomes.get('players/gpB')).toBe('merged');
    expect(r.rejects.find((x) => x.path === 'players/gpB')).toBeUndefined();
    expect(find(r.items, keys.emailClaim('zoe.q@example.test'))).toMatchObject({ playerId: 'gpA' });
    expect(find(r.items, keys.globalPlayer('gpB'))).toMatchObject({ identityStatus: 'merged', mergedIntoPlayerId: 'gpA' });
    expect(find(r.items, keys.globalPlayer('gpB'))).not.toHaveProperty('emailClaim');
    expect(find(r.items, keys.globalPlayer('gpA'))).toMatchObject({ identityStatus: 'active', skillLevel: 4 });
    expect(merges[0].differs).toEqual([]);
    expect(merges[0].email).toBe('z***@example.test');
  });

  it('folds the loser row into the survivor row of the same tournament and repoints its registrations', () => {
    expect(find(r.items, keys.player('t2', 'gpB'))).toBeUndefined();
    expect(r.outcomes.get('tournaments/t2/players/gpB')).toBe('merged');
    expect(find(r.items, keys.registration('t2', 'rB'))).toMatchObject({ playerId: 'pOther', partnerPlayerId: 'gpA' });
    expect(find(r.items, keys.regLink('t2', 'rB', 'gpA'))).toBeDefined();
    // The merged row's legacy presence (keyed by the loser row) still counts: both people are present.
    for (const playerId of ['pOther', 'gpA']) expect(r.items.some((i) => i.type === 'Attendance' && i.playerId === playerId && i.disposition === 'present')).toBe(true);
    // A row with no survivor row in its tournament stays, pointing at the survivor.
    expect(find(r.items, keys.player('t1', 'gpB'))).toMatchObject({ globalPlayerId: 'gpA' });
    expect(merges[0].tournamentRows).toEqual([{ tournamentId: 't2', loserRowId: 'gpB', survivorRowId: 'gpA' }]);
    expect(merges[0].repointed).toEqual({ tournamentPlayers: 1, tournamentPlayersMerged: 1, registrations: 1, mergeRequests: 1, mergedIntoPointers: 1, emailIndex: 0 });
  });

  it('repoints merge requests and merged-identity pointers', () => {
    expect(r.items.find((i) => i.type === 'MergeRequest' && i.id === 'mr3')).toMatchObject({ sourcePlayerId: 'gpA', targetPlayerId: 'gp2' });
    expect(find(r.items, keys.globalPlayer('gpOld'))).toMatchObject({ mergedIntoPlayerId: 'gpA' });
  });

  it('keeps the blocking collision when names differ or two users are linked', () => {
    expect(r.rejects.find((x) => x.path === 'players/gp4')?.reason).toBe('email_collision');
    const uma = r.rejects.filter((x) => x.reason === 'email_collision' && x.path.startsWith('players/gpU'));
    expect(uma.map((x) => x.path)).toEqual(['players/gpU2']);
    expect(uma[0].detail).not.toContain('uma@');
  });

  it('reports the merges (masked) and parity reads the row aliases from the report', () => {
    const report = JSON.parse(JSON.stringify(buildReport(r, docs, validate(r, docs), RUN_AT))) as { sections: Record<string, unknown> };
    expect(report.sections).not.toHaveProperty('playerAliases');
    expect(report.sections).not.toHaveProperty('rosterAliases');
    expect(JSON.stringify(report)).not.toContain('zoe.q@example.test');
    expect([...rosterAliasesFromReport(report)]).toEqual([['t2/gpB', 'gpA']]);
    expect(renderMarkdown(buildReport(r, docs, validate(r, docs), RUN_AT))).toContain('## Merged players');
  });

  it('rejects (blocking) a registration that pairs the merged duplicates', () => {
    const paired = runWith([...mergeFixtureDocs(), doc('tournaments/t2/registrations/rAB', { categoryId: 'cx', playerId: 'gpA', partnerPlayerId: 'gpB', status: 'approved' })], OPTIONS, mergeFixtureAuth());
    expect(paired.rejects.find((x) => x.path === 'tournaments/t2/registrations/rAB')?.reason).toBe('merged_players_paired');
  });
});

describe('stale pending score events', () => {
  const pse = (id: string, data: SourceData): SourceDoc => doc(`tournaments/t1/pending_score_events/${id}`, data);
  const events = [
    pse('old', { status: 'in_progress', processingError: 'Session expired', createdAt: '2025-10-15T00:00:00.000Z' }),
    pse('fresh', { status: 'in_progress', processingError: 'Session expired', createdAt: '2026-05-30T00:00:00.000Z' }),
    pse('clean', { status: 'in_progress', createdAt: '2025-10-15T00:00:00.000Z' }),
    pse('done', { status: 'completed', processingError: 'x', createdAt: '2025-10-15T00:00:00.000Z' }),
  ];
  const reason = (r: ReturnType<typeof transform>, id: string): string | undefined => r.rejects.find((x) => x.path.endsWith(`/pending_score_events/${id}`))?.reason;

  it('rejects old failed events as stale (not blocking); the others still gate the freeze', () => {
    const r = runWith(events);
    expect(['old', 'fresh', 'clean', 'done'].map((id) => reason(r, id))).toEqual(['stale_pending_score_event', 'pending_score_event', 'pending_score_event', 'pending_score_event']);
    const docs = [...fixtureSnapshot().docs, ...events];
    expect(validate(r, docs).findings.find((f) => f.check === 'pending_score_events_not_drained')).toMatchObject({ blocking: true, count: 3 });
    const onlyStale = runWith([events[0]]);
    expect(validate(onlyStale, [...fixtureSnapshot().docs, events[0]]).findings.some((f) => f.check === 'pending_score_events_not_drained')).toBe(false);
  });

  it('takes the stale age from the options', () => {
    expect(reason(runWith(events, { ...OPTIONS, staleScoreEventDays: 1 }), 'fresh')).toBe('stale_pending_score_event');
    expect(reason(runWith(events, { ...OPTIONS, staleScoreEventDays: 400 }), 'old')).toBe('pending_score_event');
  });
});

describe('orphan match scores', () => {
  const lv = 'tournaments/t1/categories/c1/levels/lvA';
  const extra = [
    doc(`${lv}/match_scores/77`, { status: 'completed', winnerId: 'r1' }),
    doc(`${lv}/match_scores/78`, { status: 'walkover' }),
    doc(`${lv}/match_scores/79`, { status: 'ready', scores: [{ score1: 21, score2: 10, isComplete: true }] }),
    doc(`${lv}/match_scores/80`, { status: 'ready', scores: [{ score1: 0, score2: 0 }] }),
    // A scope with match_scores only (no bracket at all).
    doc('tournaments/t1/categories/c2/match_scores/9', { winnerId: 'r4' }),
  ];
  const r = runWith(extra);
  const reason = (path: string): string | undefined => r.rejects.find((x) => x.path === path)?.reason;

  it('splits empty orphans from orphans that carry a result', () => {
    expect(reason('tournaments/t1/categories/c1/match_scores/42')).toBe('orphan_match_score_empty');
    expect(reason(`${lv}/match_scores/80`)).toBe('orphan_match_score_empty');
    for (const id of ['77', '78', '79']) expect(reason(`${lv}/match_scores/${id}`)).toBe('orphan_match_score_with_result');
    expect(reason('tournaments/t1/categories/c2/match_scores/9')).toBe('orphan_match_score_with_result');
    expect(r.rejects.some((x) => x.reason === 'orphan_match_score')).toBe(false);
  });

  it('lists the dropped results per scope in a warning section; neither reason blocks', () => {
    expect(r.sections.droppedMatchResults).toEqual({ [lv]: 3, 'tournaments/t1/categories/c2': 1 });
    const docs = [...fixtureSnapshot().docs, ...extra];
    const v = validate(r, docs);
    expect(v.findings.some((f) => f.check.startsWith('reject_orphan'))).toBe(false);
    const md = renderMarkdown(buildReport(r, docs, v, RUN_AT));
    expect(md).toContain('## Warning: dropped match results');
    expect(md).toContain(`| ${lv} | 3 |`);
    expect(r.warnings.filter((w) => w.code === 'match_result_dropped')).toHaveLength(4);
  });
});

describe('TBD rows for all divisions', () => {
  it('maps categoryId __all__ as is; an unknown category is still rejected', () => {
    const r = runWith([
      doc('tournaments/t1/tbdSchedule/tbAll', { categoryId: '__all__', roundLabel: 'Lunch break', startTime: '12:00', endTime: '13:00' }),
      doc('tournaments/t1/tbdSchedule/tbGone', { categoryId: 'cGone', roundLabel: 'Final' }),
    ]);
    expect(find(r.items, keys.tbdEntry('t1', 'tbAll'))).toMatchObject({ type: 'TbdEntry', categoryId: '__all__', roundLabel: 'Lunch break' });
    expect(r.outcomes.get('tournaments/t1/tbdSchedule/tbAll')).toBe('mapped');
    expect(r.rejects.find((x) => x.path === 'tournaments/t1/tbdSchedule/tbGone')?.reason).toBe('unknown_category');
    expect(r.sections.tbdAllCategories).toEqual({ entries: 1 });
  });
});

describe('legacy public snapshot and Firebase Storage URLs', () => {
  const BUCKET = 'courtmaster-v2.firebasestorage.app';
  const legacyUrl = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/public-snapshots%2Ft1%2Flatest.json?alt=media&token=tok`;
  const snap = fixtureSnapshot();
  const docs = snap.docs.map((d) => (d.path === 'tournaments/t1' && d.data ? { ...d, data: { ...d.data, publicSnapshot: { pushedAt: '2026-05-02T07:00:00.000Z', pushedBy: 'uOrganizer', storageUrl: legacyUrl } } } : d));
  const r = transform({ ...snap, docs }, OPTIONS);

  it('a published tournament keeps pushedAt, pushedBy and a version >= 1 (the projector gate); storageUrl is dropped', () => {
    const meta = find(r.items, keys.tournament('t1'));
    expect(meta?.publicSnapshot).toEqual({ pushedAt: '2026-05-02T07:00:00.000Z', pushedBy: 'uOrganizer', version: 1 });
    expect(find(r.items, keys.tournament('t2'))).not.toHaveProperty('publicSnapshot');
    expect(r.sections.publicSnapshots).toEqual({ published: 1, storageUrlsDropped: 1 });
    // A legacy version is kept as it is.
    expect(find(transform(fixtureSnapshot(), OPTIONS).items, keys.tournament('t1'))?.publicSnapshot).toMatchObject({ version: 3 });
  });

  it('no migrated item carries a Firebase Storage URL, and the validator blocks one that does', () => {
    const all = JSON.stringify(r.items);
    expect(all).not.toContain('firebasestorage');
    expect(all).not.toContain('storage.googleapis.com');
    expect(validate(r, docs).findings.some((f) => f.check === 'firebase_storage_url_in_item')).toBe(false);
    const leaked = { ...r, items: [...r.items, { PK: 'TOURN#t1', SK: 'X', type: 'Sponsor', logoUrl: `gs://${BUCKET}/misc/x.png` }] };
    expect(validate(leaked, docs).findings.find((f) => f.check === 'firebase_storage_url_in_item')).toMatchObject({ blocking: true, count: 1 });
  });

  it('recognises .firebasestorage.app URLs in every form', () => {
    const name = 'tournaments/t1/branding/logo.png';
    expect(storagePathOfUrl(`https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(name)}?alt=media`)).toEqual({ bucket: BUCKET, name });
    expect(storagePathOfUrl(`gs://${BUCKET}/${name}`)).toEqual({ bucket: BUCKET, name });
    expect(storagePathOfUrl(`https://storage.googleapis.com/${BUCKET}/${name}`)).toEqual({ bucket: BUCKET, name });
    const rewrites: UrlRewrite[] = [];
    expect(rewriteAssetUrl(`gs://${BUCKET}/${name}`, 'https://cdn.test', 't', rewrites)).toEqual({ url: 'https://cdn.test/branding/tournaments/t1/logo.png', key: 'branding/tournaments/t1/logo.png' });
  });
});

describe('password accounts without provider info (O16)', () => {
  it('the extract keeps only the fact that a hash exists', () => {
    const accounts = readAuthExport(JSON.stringify({ users: [{ localId: 'uHash', email: 'h@example.test', passwordHash: 'SECRETHASH', salt: 'SALT' }] }));
    expect(accounts).toEqual([{ localId: 'uHash', email: 'h@example.test', hasPassword: true, providerUserInfo: [] }]);
    expect(JSON.stringify(accounts)).not.toMatch(/SECRETHASH|SALT/);
  });

  it('plans them as lazy password users (or stragglers); disabled ones stay skipped', () => {
    const accounts = [
      { localId: 'uHash', email: 'h@example.test', hasPassword: true, providerUserInfo: [] },
      { localId: 'uHashOff', email: 'off@example.test', hasPassword: true, disabled: true },
      { localId: 'uNone', email: 'none@example.test', providerUserInfo: [] },
    ];
    const plan = (include: boolean): string[] => buildCognitoExport(accounts, { includePasswordUsers: include, now: RUN_AT }).plan.map((p) => `${p.uid}:${p.plan}`);
    expect(plan(false)).toEqual(['uHash:lazy_password', 'uHashOff:skip_disabled', 'uNone:skip_unsupported_provider']);
    expect(plan(true)[0]).toBe('uHash:import_password_straggler');
  });
});

describe('forged legacy player links (SEC-10 / AUD-010, AUD-033)', () => {
  // Legacy rules let any signed-in user create players/{id} with any email, their own uid and isVerified: true.
  const victim = 'vic@example.test';
  const auth: AuthAccount[] = [
    { localId: 'uAttacker', email: 'mallory@example.test', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] },
    // Signed up on legacy with the victim's address and never verified it.
    { localId: 'uSquatter', email: victim, emailVerified: false, providerUserInfo: [{ providerId: 'password' }] },
    { localId: 'uVictim', email: 'Vic@Example.test', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] },
    { localId: 'uGoogle', email: 'g.alias@example.test', providerUserInfo: [{ providerId: 'google.com', email: 'gia@example.test' }] },
  ];
  const links = (r: ReturnType<typeof transform>): string[] => r.items.filter((i) => i.type === 'UserPlayerLink').map((i) => `${String(i.userId)}>${String(i.playerId)}`);
  // Global-player links only; the base fixture's roster row p3 is dropped too (#318, covered below).
  const untrusted = (r: ReturnType<typeof transform>): unknown => (r.sections.untrustedPlayerLinks as { tournamentId?: string }[] | undefined)?.filter((l) => !l.tournamentId);

  it('imports a player unlinked and unverified when the linked account does not own its email', () => {
    const r = runWith([doc('players/gpForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker', isVerified: true })], OPTIONS, auth);
    expect(find(r.items, keys.globalPlayer('gpForged'))).toMatchObject({ userId: null, isVerified: false, identityStatus: 'active' });
    expect(links(r)).not.toContain('uAttacker>gpForged');
    // The email claim stays with the player, so the real owner can claim it on AWS with a verified address.
    expect(find(r.items, keys.emailClaim(victim))).toMatchObject({ playerId: 'gpForged' });
    expect(untrusted(r)).toEqual([{ playerId: 'gpForged', userId: 'uAttacker', reason: 'email_mismatch' }]);
    expect(r.warnings.find((w) => w.code === 'player_link_untrusted')?.detail).not.toContain('@');
  });

  it('drops a link to an account with the same but unverified email, and to an account that does not exist', () => {
    const r = runWith(
      [
        doc('players/gpSquat', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uSquatter', isVerified: true }),
        doc('players/gpGhost', { firstName: 'Gus', lastName: 'Host', email: 'gus@example.test', userId: 'uNobody' }),
      ],
      OPTIONS,
      auth,
    );
    expect(find(r.items, keys.globalPlayer('gpSquat'))).toMatchObject({ userId: null, isVerified: false });
    expect(find(r.items, keys.globalPlayer('gpGhost'))).toMatchObject({ userId: null });
    expect(links(r).filter((l) => l.endsWith('gpSquat') || l.endsWith('gpGhost'))).toEqual([]);
    expect(untrusted(r)).toEqual([
      { playerId: 'gpGhost', userId: 'uNobody', reason: 'no_auth_account' },
      { playerId: 'gpSquat', userId: 'uSquatter', reason: 'unverified_email' },
    ]);
  });

  it('keeps a link proven by a verified account email or by a Google identity; a player without email has no proof (#321)', () => {
    const r = runWith(
      [
        doc('players/gpReal', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true }),
        doc('players/gpGia', { firstName: 'Gia', lastName: 'Ro', email: 'GIA@example.test', userId: 'uGoogle', isVerified: true }),
        doc('players/gpNoMail', { firstName: 'No', lastName: 'Mail', userId: 'uAttacker', isVerified: true }),
      ],
      OPTIONS,
      auth,
    );
    expect(find(r.items, keys.globalPlayer('gpReal'))).toMatchObject({ userId: 'uVictim', isVerified: true });
    expect(find(r.items, keys.globalPlayer('gpGia'))).toMatchObject({ userId: 'uGoogle', isVerified: true });
    expect(find(r.items, keys.globalPlayer('gpNoMail'))).toMatchObject({ userId: null, isVerified: false });
    expect(links(r)).toEqual(expect.arrayContaining(['uVictim>gpReal', 'uGoogle>gpGia']));
    expect(links(r)).not.toContain('uAttacker>gpNoMail');
    expect(untrusted(r)).toEqual([{ playerId: 'gpNoMail', userId: 'uAttacker', reason: 'no_email' }]);
  });

  it('a forged duplicate does not win the merge: the real owner survives and keeps the claim and the link', () => {
    const r = runWith(
      [
        // The forged doc is older, is the email-index target and copies the name, so only the link decides.
        doc('players/gpForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker', isVerified: true, createdAt: '2026-01-01T00:00:00.000Z' }),
        doc('players/gpReal', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true, createdAt: '2026-03-01T00:00:00.000Z' }),
        doc(`playerEmailIndex/${encodeURIComponent(victim)}`, { playerId: 'gpForged' }),
      ],
      OPTIONS,
      auth,
    );
    expect(find(r.items, keys.emailClaim(victim))).toMatchObject({ playerId: 'gpReal' });
    expect(find(r.items, keys.globalPlayer('gpReal'))).toMatchObject({ userId: 'uVictim', isVerified: true, identityStatus: 'active' });
    expect(find(r.items, keys.globalPlayer('gpForged'))).toMatchObject({ userId: null, isVerified: false, identityStatus: 'merged', mergedIntoPlayerId: 'gpReal' });
    expect(links(r).filter((l) => l.endsWith('gpForged') || l.endsWith('gpReal'))).toEqual(['uVictim>gpReal']);
  });

  it('a forged duplicate of an unlinked player gains nothing: whichever doc survives, the attacker holds no link', () => {
    const r = runWith(
      [
        doc('players/gpForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker', isVerified: true, createdAt: '2026-01-01T00:00:00.000Z' }),
        doc('players/gpPlain', { firstName: 'Vic', lastName: 'Tim', email: victim, createdAt: '2026-03-01T00:00:00.000Z' }),
      ],
      OPTIONS,
      auth,
    );
    expect(links(r).some((l) => l.startsWith('uAttacker>'))).toBe(false);
    for (const id of ['gpForged', 'gpPlain']) expect(find(r.items, keys.globalPlayer(id))).toMatchObject({ userId: null, isVerified: false });
  });

  it('never merges two unproven links to different users: email_collision stays blocking (#319)', () => {
    const r = runWith(
      [
        doc('players/gpForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker', isVerified: true }),
        doc('players/gpSquat', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uSquatter', isVerified: true }),
      ],
      OPTIONS,
      auth,
    );
    expect(r.sections.mergedPlayers ?? []).toEqual([]);
    expect(r.rejects.find((x) => x.path === 'players/gpSquat')?.reason).toBe('email_collision');
  });

  it('merges identical docs with no trusted link, and the survivor carries no user link (#319)', () => {
    const same = { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker', isVerified: true, skillLevel: 3 };
    const r = runWith([doc('players/gpX1', same), doc('players/gpX2', same)], OPTIONS, auth);
    expect((r.sections.mergedPlayers as PlayerMerge[]).map((m) => [m.survivorId, m.loserId])).toEqual([['gpX1', 'gpX2']]);
    expect(find(r.items, keys.globalPlayer('gpX1'))).toMatchObject({ userId: null, isVerified: false, identityStatus: 'active' });
    expect(links(r).some((l) => l.startsWith('uAttacker>'))).toBe(false);
    // A differing field with no trusted link keeps the collision.
    const differ = runWith([doc('players/gpX1', same), doc('players/gpX2', { ...same, skillLevel: 5 })], OPTIONS, auth);
    expect(differ.rejects.find((x) => x.path === 'players/gpX2')?.reason).toBe('email_collision');
  });

  it('a forged doc carrying the victim uid never absorbs the real doc: two proven docs stay collisions', () => {
    const r = runWith(
      [
        doc('players/aaForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true, skillLevel: 9, phone: '+15550001111', stats: { wins: 99 } }),
        doc('players/gpReal', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true, skillLevel: 3 }),
      ],
      OPTIONS,
      auth,
    );
    expect(r.sections.mergedPlayers ?? []).toEqual([]);
    expect(r.rejects.find((x) => x.path === 'players/gpReal')?.reason).toBe('email_collision');
    // Same with the real doc unlinked: the forgery's fields differ, so nothing merges into it.
    const unlinked = runWith(
      [
        doc('players/aaForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true, skillLevel: 9 }),
        doc('players/gpReal', { firstName: 'Vic', lastName: 'Tim', email: victim, skillLevel: 3 }),
      ],
      OPTIONS,
      auth,
    );
    expect(unlinked.sections.mergedPlayers ?? []).toEqual([]);
    expect(unlinked.rejects.find((x) => x.path === 'players/gpReal')?.reason).toBe('email_collision');
  });

  it('an unproven merge compares every carried field: phone, isActive, name spelling, createdBy', () => {
    const base = { firstName: 'Vic', lastName: 'Tim', email: victim, skillLevel: 3, phone: '+15550001111', isActive: true, createdBy: 'uOrganizer' };
    for (const change of [{ phone: '+15550002222' }, { isActive: false }, { firstName: 'VIC' }, { createdBy: 'uAttacker' }]) {
      const r = runWith([doc('players/gpY1', base), doc('players/gpY2', { ...base, ...change })], OPTIONS, auth);
      expect(r.sections.mergedPlayers ?? [], JSON.stringify(change)).toEqual([]);
      expect(r.rejects.find((x) => x.path === 'players/gpY2')?.reason).toBe('email_collision');
    }
    // Only timestamps differ: merges.
    const same = runWith([doc('players/gpY1', { ...base, createdAt: '2026-01-01T00:00:00.000Z' }), doc('players/gpY2', { ...base, createdAt: '2026-02-01T00:00:00.000Z' })], OPTIONS, auth);
    expect((same.sections.mergedPlayers as PlayerMerge[]).map((m) => [m.survivorId, m.loserId])).toEqual([['gpY1', 'gpY2']]);
  });

  it('a roster row of a legacy global player is linked only through that player, never by its own email', () => {
    const r = runWith(
      [
        doc('players/gpPlain', { firstName: 'Vic', lastName: 'Tim', email: victim }),
        // The attacker owns the row's email by a verified account, but the row belongs to the victim's person.
        doc('tournaments/t1/players/qHijack', { firstName: 'Vic', lastName: 'Tim', email: 'mallory@example.test', globalPlayerId: 'gpPlain', userId: 'uAttacker' }),
      ],
      OPTIONS,
      auth,
    );
    expect(find(r.items, keys.player('t1', 'qHijack'))?.userId ?? null).toBeNull();
    expect(r.sections.untrustedPlayerLinks).toEqual(expect.arrayContaining([{ playerId: 'qHijack', userId: 'uAttacker', reason: 'global_player_unproven', tournamentId: 't1' }]));
  });

  it('a folded loser row reports the link it drops', () => {
    const r = runWith(
      [...mergeFixtureDocs().map((d) => (d.path === 'tournaments/t2/players/gpB' ? doc(d.path, { ...d.data, userId: 'uAttacker' }) : d))],
      OPTIONS,
      [...auth, ...mergeFixtureAuth()],
    );
    expect(r.outcomes.get('tournaments/t2/players/gpB')).toBe('merged');
    expect(r.sections.untrustedPlayerLinks).toEqual(expect.arrayContaining([{ playerId: 'gpB', userId: 'uAttacker', reason: 'row_merged', tournamentId: 't2' }]));
  });

  it('drops an unproven roster link and reports it by tournament; keeps a proven one (#318)', () => {
    const r = runWith(
      [
        doc('players/gpReal', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim', isVerified: true }),
        // The row's own email proves nothing for this account.
        doc('tournaments/t1/players/qForged', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uAttacker' }),
        // Proven by the row's email.
        doc('tournaments/t1/players/qOwn', { firstName: 'Vic', lastName: 'Tim', email: victim, userId: 'uVictim' }),
        // Proven by the global player's trusted link, with no email on the row.
        doc('tournaments/t1/players/qGlobal', { firstName: 'Vic', lastName: 'Tim', globalPlayerId: 'gpReal', userId: 'uVictim' }),
      ],
      OPTIONS,
      auth,
    );
    expect(find(r.items, keys.player('t1', 'qForged'))?.userId ?? null).toBeNull();
    expect(find(r.items, keys.player('t1', 'qOwn'))).toMatchObject({ userId: 'uVictim' });
    expect(find(r.items, keys.player('t1', 'qGlobal'))).toMatchObject({ userId: 'uVictim' });
    const rows = (r.sections.untrustedPlayerLinks as { tournamentId?: string }[]).filter((l) => l.tournamentId);
    expect(rows).toEqual(expect.arrayContaining([{ playerId: 'qForged', userId: 'uAttacker', reason: 'email_mismatch', tournamentId: 't1' }]));
    expect(rows.some((l) => JSON.stringify(l).includes('qOwn') || JSON.stringify(l).includes('qGlobal'))).toBe(false);
    expect(r.warnings.find((w) => w.code === 'roster_link_untrusted')?.detail).not.toContain('@');
    // Every drop is counted in the dry-run report.
    const docs = fixtureSnapshot().docs;
    const md = renderMarkdown(buildReport(r, docs, validate(r, docs), RUN_AT));
    const total = (r.sections.untrustedPlayerLinks as unknown[]).length;
    expect(md).toContain(`## Review: dropped player links (${total})`);
    expect(md).toContain('| roster row: email_mismatch |');
  });
});

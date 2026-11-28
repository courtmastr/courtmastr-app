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
import type { SourceData, SourceDoc } from '../src/snapshot';
import { doc, fixtureSnapshot, mergeFixtureDocs, OPTIONS, RUN_AT } from './fixtures';

const runWith = (extra: readonly SourceDoc[], options = OPTIONS): ReturnType<typeof transform> => {
  const snap = fixtureSnapshot();
  return transform({ ...snap, docs: [...snap.docs, ...extra] }, options);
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
    doc('players/gpU1', { firstName: 'Uma', lastName: 'Lin', email: 'uma@example.test', userId: 'uAdmin' }),
    doc('players/gpU2', { firstName: 'Uma', lastName: 'Lin', email: 'uma@example.test', userId: 'uOrganizer' }),
  ];
  const r = runWith(extra);
  const docs = [...fixtureSnapshot().docs, ...extra];
  const merges = r.sections.mergedPlayers as PlayerMerge[];

  it('folds names (case, spacing, diacritics)', () => {
    expect(normalizedName(' Zoë ', 'QUINN')).toBe(normalizedName('zoe', ' quinn '));
    expect(normalizedName('Zoe', 'Quinn')).not.toBe(normalizedName('Zoe', 'Quinne'));
  });

  it('keeps the email-index target as survivor and marks the loser merged, not rejected', () => {
    expect(merges.map((m) => [m.survivorId, m.loserId])).toEqual([['gpA', 'gpB']]);
    expect(r.outcomes.get('players/gpB')).toBe('merged');
    expect(r.rejects.find((x) => x.path === 'players/gpB')).toBeUndefined();
    expect(find(r.items, keys.emailClaim('zoe.q@example.test'))).toMatchObject({ playerId: 'gpA' });
    expect(find(r.items, keys.globalPlayer('gpB'))).toMatchObject({ identityStatus: 'merged', mergedIntoPlayerId: 'gpA' });
    expect(find(r.items, keys.globalPlayer('gpB'))).not.toHaveProperty('emailClaim');
    expect(find(r.items, keys.globalPlayer('gpA'))).toMatchObject({ identityStatus: 'active', skillLevel: 4 });
    expect(merges[0].differs).toEqual(['skillLevel', 'stats']);
    expect(merges[0].email).toBe('z***@example.test');
  });

  it('folds the loser row into the survivor row of the same tournament and repoints its registrations', () => {
    expect(find(r.items, keys.player('t2', 'gpB'))).toBeUndefined();
    expect(r.outcomes.get('tournaments/t2/players/gpB')).toBe('merged');
    expect(find(r.items, keys.registration('t2', 'rB'))).toMatchObject({ playerId: 'pOther', partnerPlayerId: 'gpA' });
    expect(find(r.items, keys.regLink('t2', 'rB', 'gpA'))).toBeDefined();
    expect(r.items.some((i) => i.type === 'CheckIn' && i.registrationId === 'rB' && JSON.stringify(i.presence) === '{"pOther":true,"gpA":true}')).toBe(true);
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
    const paired = runWith([...mergeFixtureDocs(), doc('tournaments/t2/registrations/rAB', { categoryId: 'cx', playerId: 'gpA', partnerPlayerId: 'gpB', status: 'approved' })]);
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

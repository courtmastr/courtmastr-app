// @vitest-environment node
// E5 registrations and check-in through the HTTP shim: status actions (SEC-12: server-set status, no
// self-approval), self-registration with sign-in (O19), imports (rows and CSV uploads as an Operation), check-in
// items with If-Match and the tournament-timezone day key (COR-07, O17) and the kiosk projection (SEC-08).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createPlayer, expectStatus, generate, register, uploadFile, workspace } from './support/workspace';

interface Reg {
  readonly id: string;
  readonly status: string;
  readonly version: number;
  readonly isCheckedIn?: boolean;
  readonly participantPresence?: Record<string, boolean>;
  readonly dailyCheckIns?: Record<string, { source: string; version: number }>;
  readonly [extra: string]: unknown;
}

interface AuditEntry {
  readonly action: string;
  readonly entityId?: string;
  readonly actorId?: string;
  readonly actorRole?: string;
  readonly description?: string;
  readonly metadata?: Record<string, unknown>;
  readonly createdAt: string;
}

let h: Harness;
let owner: TestUser;
let checkin: TestUser;
let player: TestUser;
let tournamentId: string;
let orgId: string;

const withEmail = async (user: TestUser, email: string): Promise<string> =>
  (await h.call<{ accessToken: string }>('POST', '/__dev/token', { body: { sub: user.sub, email } })).body.accessToken;

const base = (): string => `/v1/tournaments/${tournamentId}`;
const action = (regId: string, name: string, actor: TestUser | string = owner, body?: unknown) =>
  h.call<Reg>('POST', `${base()}/registrations/${regId}/${name}`, { token: typeof actor === 'string' ? actor : actor.token, body, headers: cmd() });

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('r-owner');
  checkin = await h.user('r-checkin');
  player = await h.user('r-player');
  orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { timezone: 'Pacific/Kiritimati', settings: { allowSelfRegistration: true, requireApproval: true } })).id;
  expectStatus(await h.addMember(owner, tournamentId, checkin, 'checkin'), 201);
});

afterAll(async () => {
  await h.close();
});

const pendingRegistration = async (categoryId: string): Promise<string> => {
  const playerId = await createPlayer(h, owner, tournamentId, `Pend${Math.random().toString(36).slice(2, 6)}`);
  const res = await h.call<{ id: string }>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId, participantType: 'player', playerId } });
  return expectStatus(res, 201).body.id;
};

describe('status actions (SEC-12)', () => {
  it('walks pending -> approved -> withdrawn -> approved and refuses invalid moves', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const regId = await pendingRegistration(categoryId);
    expectStatus(await action(regId, 'reinstate'), 409);
    const approved = expectStatus(await action(regId, 'approve'), 200).body;
    expect(approved.status).toBe('approved');
    expect(approved.approvedBy).toBe(owner.id);
    expectStatus(await action(regId, 'approve'), 200);
    expectStatus(await action(regId, 'reject'), 409);
    expect(expectStatus(await action(regId, 'withdraw', owner, { reason: 'injury' }), 200).body.status).toBe('withdrawn');
    expect(expectStatus(await action(regId, 'reinstate'), 200).body.status).toBe('approved');
    const stale = await h.call('POST', `${base()}/registrations/${regId}/withdraw`, { token: owner.token, body: {}, headers: { ...cmd(), 'if-match': '"1"' } });
    expectStatus(stale, 412);
    const items = await h.scanTable();
    const audit = items.filter((i) => i.type === 'AuditEntry' && i.entityId === regId).map((i) => i.action);
    expect(audit).toEqual(expect.arrayContaining(['registration_create', 'registration_approve', 'registration_withdraw', 'registration_reinstate']));
    const pendingIndex = items.find((i) => i.SK === `REG#${regId}`);
    expect(pendingIndex?.GSI2PK).toBeUndefined();
  });

  it('never takes status from PATCH or the create body beyond pending/approved', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const regId = await pendingRegistration(categoryId);
    expectStatus(await h.call('PATCH', `${base()}/registrations/${regId}`, { token: owner.token, body: { status: 'approved' } }), 400);
    const playerId = await createPlayer(h, owner, tournamentId, 'Forge');
    expectStatus(await h.call('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId, participantType: 'player', playerId, status: 'checked_in' } }), 400);
    const patched = await h.call<Reg>('PATCH', `${base()}/registrations/${regId}`, { token: owner.token, body: { paymentStatus: 'paid', bibNumber: 7 } });
    expect(expectStatus(patched, 200).body).toMatchObject({ paymentStatus: 'paid', bibNumber: 7, status: 'pending' });
  });

  it('marks and clears no-shows and deletes only registrations outside the bracket', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    expect(expectStatus(await h.call<Reg>('PUT', `${base()}/registrations/${ws.registrationIds[0]}/no-show`, { token: checkin.token, headers: cmd() }), 200).body.status).toBe('no_show');
    expect(expectStatus(await h.call<Reg>('DELETE', `${base()}/registrations/${ws.registrationIds[0]}/no-show`, { token: checkin.token }), 200).body.status).toBe('approved');
    await generate(h, owner, ws);
    expectStatus(await h.call('DELETE', `${base()}/registrations/${ws.registrationIds[0]}`, { token: owner.token }), 409);
    const loose = await pendingRegistration(ws.categoryId);
    expectStatus(await h.call('DELETE', `${base()}/registrations/${loose}`, { token: owner.token }), 204);
    expectStatus(await h.call('GET', `${base()}/registrations/${loose}`, { token: owner.token }), 404);
    expect((await h.scanTable()).filter((i) => String(i.SK).startsWith(`REGLINK#${loose}`))).toEqual([]);
  });
  it('audits a no-show as no_show_mark and its undo as no_show_restore (AUD-107)', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const regId = ws.registrationIds[0];
    expectStatus(await h.call<Reg>('PUT', `${base()}/registrations/${regId}/no-show`, { token: checkin.token, headers: cmd() }), 200);
    expectStatus(await h.call<Reg>('DELETE', `${base()}/registrations/${regId}/no-show`, { token: checkin.token }), 200);

    const marks = expectStatus(await h.call<{ items: AuditEntry[] }>('GET', `${base()}/audit-logs?action=no_show_mark&limit=100`, { token: owner.token }), 200).body.items.filter((e) => e.entityId === regId);
    const restores = expectStatus(await h.call<{ items: AuditEntry[] }>('GET', `${base()}/audit-logs?action=no_show_restore&limit=100`, { token: owner.token }), 200).body.items.filter((e) => e.entityId === regId);
    expect(marks.map((e) => e.action)).toEqual(['no_show_mark']);
    expect(restores.map((e) => e.action)).toEqual(['no_show_restore']);
    // The undo is logged after the mark; the actor comes from the request (the desk user), not from a client field.
    expect(restores[0].createdAt >= marks[0].createdAt).toBe(true);
    expect(restores[0].actorId).toEqual(expect.any(String));
    expect(restores[0].actorId).toBe(marks[0].actorId);
  });

  it('describes a no-show by the player name, never the raw registration id (#196)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const playerId = await createPlayer(h, owner, tournamentId, 'Nolan');
    const regId = await register(h, owner, tournamentId, categoryId, playerId);
    expectStatus(await h.call<Reg>('PUT', `${base()}/registrations/${regId}/no-show`, { token: checkin.token, headers: cmd() }), 200);
    expectStatus(await h.call<Reg>('DELETE', `${base()}/registrations/${regId}/no-show`, { token: checkin.token }), 200);
    const [mark] = await auditOf(tournamentId, 'no_show_mark', regId);
    const [restore] = await auditOf(tournamentId, 'no_show_restore', regId);
    expect(mark.description).toContain('Nolan Test');
    expect(mark.description).not.toContain(regId);
    expect(restore.description).toContain('Nolan Test');
    expect(restore.description).not.toContain(regId);
  });

  it('audits a staff check-in as check_in and its undo as check_in_undo, named by the team (#196)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const a = await createPlayer(h, owner, tournamentId, 'AudA');
    const b = await createPlayer(h, owner, tournamentId, 'AudB');
    const reg = await h.call<{ id: string }>('POST', `${base()}/registrations`, {
      token: owner.token,
      body: { categoryId, participantType: 'team', playerId: a, partnerPlayerId: b, teamName: 'Audit Aces', status: 'approved' },
    });
    const regId = expectStatus(reg, 201).body.id;
    const path = `${base()}/registrations/${regId}/check-in`;
    const checked = expectStatus(await h.call<Reg>('PUT', path, { token: checkin.token, body: {}, headers: cmd() }), 200);
    expectStatus(await h.call<Reg>('DELETE', path, { token: checkin.token, headers: { ...cmd(), 'if-match': checked.headers.get('etag') ?? '' } }), 200);

    const checkIns = await auditOf(tournamentId, 'check_in', regId);
    expect(checkIns).toHaveLength(1);
    expect(checkIns[0].description).toContain('Audit Aces');
    expect(checkIns[0].description).not.toContain(regId);
    expect(checkIns[0].actorId).toBe(checkin.id);
    const undos = await auditOf(tournamentId, 'check_in_undo', regId);
    expect(undos).toHaveLength(1);
    expect(undos[0].description).toContain('Audit Aces');
    expect(undos[0].actorId).toBe(checkin.id);
  });

  it('names singles players in the check-in audit row (#196)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const playerId = await createPlayer(h, owner, tournamentId, 'Solo');
    const regId = await register(h, owner, tournamentId, categoryId, playerId);
    expectStatus(await h.call<Reg>('PUT', `${base()}/registrations/${regId}/check-in`, { token: checkin.token, body: {}, headers: cmd() }), 200);
    const rows = await auditOf(tournamentId, 'check_in', regId);
    expect(rows).toHaveLength(1);
    expect(rows[0].description).toContain('Solo Test');
  });
});

const auditOf = async (tid: string, name: string, regId: string): Promise<AuditEntry[]> =>
  expectStatus(await h.call<{ items: AuditEntry[] }>('GET', `/v1/tournaments/${tid}/audit-logs?action=${name}&limit=100`, { token: owner.token }), 200).body.items.filter((e) => e.entityId === regId);

describe('self-registration (O19)', () => {
  it('requires sign-in and an open tournament; status is server-set; no self-approval', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const path = `${base()}/self-registrations`;
    expectStatus(await h.call('POST', path, { body: { categoryId } }), 401);
    const token = await withEmail(player, 'self.reg@example.test');
    expectStatus(await h.call('POST', path, { token, body: { categoryId } }), 409);
    expectStatus(await h.call('POST', `${base()}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    expectStatus(await h.call('POST', path, { token, body: { categoryId, status: 'approved' } }), 400);
    const created = await h.call<Reg>('POST', path, { token, body: { categoryId } });
    expect(expectStatus(created, 201).body).toMatchObject({ status: 'pending', registeredBy: player.id });
    expectStatus(await h.call('POST', path, { token, body: { categoryId } }), 409);
    // The registrant can read and withdraw their registration, but never approve it (SEC-12).
    expectStatus(await h.call('GET', `${base()}/registrations/${created.body.id}`, { token }), 200);
    expectStatus(await action(created.body.id, 'approve', token), 403);
    expectStatus(await action(created.body.id, 'reinstate', token), 403);
    const mine = await h.call<{ items: Reg[] }>('GET', '/v1/me/registrations', { token });
    expect(expectStatus(mine, 200).body.items.map((r) => r.id)).toContain(created.body.id);
    expect(expectStatus(await action(created.body.id, 'withdraw', token), 200).body.status).toBe('withdrawn');
    const stranger = await h.user('r-stranger');
    expectStatus(await h.call('GET', `${base()}/registrations/${created.body.id}`, { token: stranger.token }), 403);
    expectStatus(await action(created.body.id, 'withdraw', stranger), 403);
  });

  it('B-06: a withdrawn, rejected or deleted self-registration no longer blocks registering again', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const again = await h.user('r-again');
    const token = await withEmail(again, 'again.player@example.test');
    const path = `${base()}/self-registrations`;
    const register = async (): Promise<string> => expectStatus(await h.call<Reg>('POST', path, { token, body: { categoryId } }), 201).body.id;

    const first = await register();
    expectStatus(await h.call('POST', path, { token, body: { categoryId } }), 409);
    expectStatus(await action(first, 'withdraw', token), 200);
    const second = await register();
    expectStatus(await action(second, 'reject', owner), 200);
    const third = await register();
    expectStatus(await h.call('DELETE', `${base()}/registrations/${third}`, { token: owner.token, headers: cmd() }), 204);
    const fourth = await register();
    // The live registration still holds the claim.
    expectStatus(await h.call('POST', path, { token, body: { categoryId } }), 409);
    expect(new Set([first, second, third, fourth]).size).toBe(4);
  });

  it('takes a partner in doubles and refuses one in singles', async () => {
    const doubles = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const singles = await createCategory(h, owner, tournamentId);
    const dp = await h.user('r-doubles');
    const token = await withEmail(dp, 'doubles.player@example.test');
    expectStatus(await h.call('POST', `${base()}/self-registrations`, { token, body: { categoryId: doubles } }), 422);
    expectStatus(await h.call('POST', `${base()}/self-registrations`, { token, body: { categoryId: singles, partner: { firstName: 'P', lastName: 'Q' } } }), 422);
    const res = await h.call<Reg>('POST', `${base()}/self-registrations`, { token, body: { categoryId: doubles, partner: { firstName: 'Pat', lastName: 'Partner', email: 'pat@example.test' }, teamName: 'PP' } });
    expect(expectStatus(res, 201).body).toMatchObject({ participantType: 'team', teamName: 'PP' });
    expect(res.body.partnerPlayerId).toBeTypeOf('string');
  });
});

describe('one live entry per person per category (QA-03)', () => {
  it('refuses a player or partner already in a live entry, and allows them again after a withdrawal', async () => {
    const doubles = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const [a, b, c] = await Promise.all(['Qa', 'Qb', 'Qc'].map((n) => createPlayer(h, owner, tournamentId, n)));
    const entry = (playerId: string, partnerPlayerId: string) =>
      h.call<Reg>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId: doubles, participantType: 'team', playerId, partnerPlayerId, status: 'approved' } });
    const first = expectStatus(await entry(a, b), 201).body.id;
    const asPartner = await entry(c, b);
    expectStatus(asPartner, 409);
    expect(JSON.stringify(asPartner.body)).toContain('PLAYER_ALREADY_ENTERED');
    expectStatus(await entry(b, c), 409);
    expectStatus(await action(first, 'withdraw'), 200);
    expectStatus(await entry(c, b), 201);
  });

  it('skips an imported doubles row whose partner is already entered', async () => {
    await createCategory(h, owner, tournamentId, { name: 'Import Doubles QA03', type: 'doubles' });
    const rows = [
      { categoryName: 'Import Doubles QA03', firstName: 'Dee', lastName: 'One', email: 'dee.one@example.test', partnerFirstName: 'Pia', partnerLastName: 'Shared', partnerEmail: 'pia.shared@example.test' },
      { categoryName: 'Import Doubles QA03', firstName: 'Eve', lastName: 'Two', email: 'eve.two@example.test', partnerFirstName: 'Pia', partnerLastName: 'Shared', partnerEmail: 'pia.shared@example.test' },
    ];
    const res = await h.call<{ created: number; skipped: number }>('POST', `${base()}/registrations/imports`, { token: owner.token, body: { rows }, headers: cmd() });
    expect(expectStatus(res, 200).body).toMatchObject({ created: 1, skipped: 1 });
  });
});

describe('imports', () => {
  it('imports rows synchronously, links global identities and skips duplicates (dry run writes nothing)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId, { name: 'Import Singles' });
    const rows = [
      { categoryName: 'import singles', firstName: 'Ina', lastName: 'Import', email: 'ina@example.test' },
      { categoryId, firstName: 'Ole', lastName: 'Import', seed: 2 },
      { categoryName: 'Nope', firstName: 'X', lastName: 'Y' },
    ];
    const path = `${base()}/registrations/imports`;
    const dry = await h.call<Record<string, unknown>>('POST', path, { token: owner.token, body: { rows, dryRun: true }, headers: cmd() });
    expect(expectStatus(dry, 200).body).toMatchObject({ dryRun: true, created: 2, errors: [{ row: 3, code: 'CATEGORY_NOT_FOUND' }] });
    const listed = await h.call<{ items: unknown[] }>('GET', `${base()}/registrations?categoryId=${categoryId}`, { token: owner.token });
    expect(listed.body.items).toHaveLength(0);
    const real = await h.call<{ created: number; registrationIds: string[]; playersLinked: number }>('POST', path, { token: owner.token, body: { rows }, headers: cmd() });
    expect(expectStatus(real, 200).body).toMatchObject({ created: 2, playersLinked: 1 });
    const again = await h.call<{ created: number; skipped: number }>('POST', path, { token: owner.token, body: { rows: rows.slice(0, 2) }, headers: cmd() });
    expect(again.body).toMatchObject({ created: 0, skipped: 2 });
    const reg = await h.call<Reg>('GET', `${base()}/registrations/${real.body.registrationIds[0]}`, { token: owner.token });
    expect(reg.body.status).toBe('approved');
  });

  it('imports a CSV upload as an Operation and refuses XLSX', async () => {
    await createCategory(h, owner, tournamentId, { name: 'CSV Open' });
    const csv = new TextEncoder().encode('First Name,Last Name,Category Name,Email\n"Cee, Jr.",Esv,CSV Open,cee@example.test\nDee,Esv,CSV Open,not-an-email\n');
    const { uploadId, complete } = await uploadFile(h, owner, { purpose: 'registration_import', tournamentId, contentType: 'text/csv', contentLength: csv.length }, csv);
    expectStatus(complete!, 200);
    const res = await h.call<{ id: string; status: string; type: string }>('POST', `${base()}/registrations/imports`, { token: owner.token, body: { uploadId }, headers: cmd() });
    expect(expectStatus(res, 202).body).toMatchObject({ status: 'succeeded', type: 'registration_import' });
    const op = await h.call<{ status: string }>('GET', res.headers.get('location')!.replace(/^/, ''), { token: owner.token });
    expect(expectStatus(op, 200).body.status).toBe('succeeded');
    expectStatus(await h.call('GET', `/v1/operations/${res.body.id}`, { token: owner.token }), 200);
    expectStatus(await h.call('GET', `/v1/operations/${res.body.id}`, { token: checkin.token }), 404);
    const roster = await h.call<{ items: { firstName: string }[] }>('GET', `${base()}/players?q=esv`, { token: owner.token });
    expect(roster.body.items.map((p) => p.firstName)).toEqual(['Cee, Jr.']);
    const xlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    const book = await uploadFile(h, owner, { purpose: 'registration_import', tournamentId, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', contentLength: xlsx.length }, xlsx);
    expectStatus(await h.call('POST', `${base()}/registrations/imports`, { token: owner.token, body: { uploadId: book.uploadId }, headers: cmd() }), 422);
  });
});

describe('check-in (COR-07, O17)', () => {
  it('uses the tournament-timezone day key, the day version as ETag and If-Match, and derives checked_in', async () => {
    const categoryId = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const a = await createPlayer(h, owner, tournamentId, 'CheckA');
    const b = await createPlayer(h, owner, tournamentId, 'CheckB');
    const reg = await h.call<{ id: string }>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId, participantType: 'team', playerId: a, partnerPlayerId: b, status: 'approved' } });
    const regId = reg.body.id;
    const path = `${base()}/registrations/${regId}/check-in`;
    // Kiritimati is UTC+14: its date is usually a day ahead of UTC.
    const expectedDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Kiritimati', year: 'numeric', month: '2-digit', day: '2-digit' }).format(h.clock.now());
    const first = await h.call<Reg>('PUT', path, { token: checkin.token, body: { participantIds: [a] }, headers: { ...cmd(), 'if-match': '"0"' } });
    expectStatus(first, 200);
    expect(first.headers.get('etag')).toBe('"1"');
    expect(first.body).toMatchObject({ status: 'approved', isCheckedIn: false, participantPresence: { [a]: true } });
    expect(Object.keys(first.body.dailyCheckIns ?? {})).toEqual([expectedDay]);
    expect(first.body.dailyCheckIns?.[expectedDay]).toMatchObject({ source: 'admin', version: 1 });
    expectStatus(await h.call('PUT', path, { token: checkin.token, body: { participantIds: [b] }, headers: { ...cmd(), 'if-match': '"0"' } }), 412);
    const second = await h.call<Reg>('PUT', path, { token: checkin.token, body: { participantIds: [b] }, headers: { ...cmd(), 'if-match': '"1"' } });
    expect(expectStatus(second, 200).body).toMatchObject({ status: 'checked_in', isCheckedIn: true, participantPresence: { [a]: true, [b]: true } });
    expectStatus(await h.call('PUT', path, { token: checkin.token, body: { participantIds: ['someone-else'] } }), 422);
    // Slice 2a: attendance is stored per person per day (ATT#<day>#<person>), one item for each partner.
    const stored = (await h.scanTable()).filter((i) => String(i.SK).startsWith(`ATT#${expectedDay}#`) && [a, b].includes(String(i.playerId)));
    expect(stored.map((i) => ({ playerId: i.playerId, disposition: i.disposition, ver: i.ver })).sort((x, y) => String(x.playerId).localeCompare(String(y.playerId)))).toEqual(
      [a, b].sort().map((playerId) => ({ playerId, disposition: 'present', ver: 1 })),
    );
    expect((await h.scanTable()).some((i) => String(i.SK).startsWith('CHECKIN#'))).toBe(false);
    expect((await h.scanTable()).find((i) => i.SK === `REG#${regId}`)?.status).toBe('approved');
    // The list folds in today's check-in too (the match desk reads check-in state from it).
    const listed = await h.call<{ items: Reg[] }>('GET', `${base()}/registrations?categoryId=${categoryId}`, { token: owner.token });
    expect(expectStatus(listed, 200).body.items.find((r) => r.id === regId)).toMatchObject({ status: 'checked_in', isCheckedIn: true });
    const undone = await h.call<Reg>('DELETE', path, { token: checkin.token, headers: { ...cmd(), 'if-match': '"2"' } });
    expect(expectStatus(undone, 200).body).toMatchObject({ status: 'approved', isCheckedIn: false });
  });

  it('keeps both players when two desks check in partners concurrently (no rebuild from client state)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const a = await createPlayer(h, owner, tournamentId, 'RaceA');
    const b = await createPlayer(h, owner, tournamentId, 'RaceB');
    const reg = await h.call<{ id: string }>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId, participantType: 'team', playerId: a, partnerPlayerId: b, status: 'approved' } });
    const path = `${base()}/registrations/${reg.body.id}/check-in`;
    const [r1, r2] = await Promise.all([
      h.call<Reg>('PUT', path, { token: checkin.token, body: { participantIds: [a] }, headers: cmd() }),
      h.call<Reg>('PUT', path, { token: owner.token, body: { participantIds: [b] }, headers: cmd() }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const current = await h.call<Reg>('GET', `${base()}/registrations/${reg.body.id}`, { token: owner.token });
    expect(current.body).toMatchObject({ isCheckedIn: true, participantPresence: { [a]: true, [b]: true } });
  });

  it('keeps the day version monotonic across undo, so a stale undo cannot wipe a newer check-in (ABA)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const playerId = await createPlayer(h, owner, tournamentId, 'Aba');
    const reg = await h.call<{ id: string }>('POST', `${base()}/registrations`, { token: owner.token, body: { categoryId, participantType: 'player', playerId, status: 'approved' } });
    const path = `${base()}/registrations/${reg.body.id}/check-in`;
    const first = expectStatus(await h.call<Reg>('PUT', path, { token: checkin.token, body: {}, headers: { ...cmd(), 'if-match': '"0"' } }), 200);
    const staleEtag = first.headers.get('etag') ?? '';
    const undone = expectStatus(await h.call<Reg>('DELETE', path, { token: owner.token, headers: { ...cmd(), 'if-match': staleEtag } }), 200);
    expect(undone.body.isCheckedIn).toBe(false);
    expect(undone.headers.get('etag')).not.toBe('"0"');
    expectStatus(await h.call('PUT', path, { token: checkin.token, body: {}, headers: { ...cmd(), 'if-match': '"0"' } }), 412);
    const again = expectStatus(await h.call<Reg>('PUT', path, { token: checkin.token, body: {}, headers: { ...cmd(), 'if-match': undone.headers.get('etag') ?? '' } }), 200);
    expect(again.body.isCheckedIn).toBe(true);
    // A desk still holding the first check-in's ETag must not undo the newer one.
    expectStatus(await h.call('DELETE', path, { token: owner.token, headers: { ...cmd(), 'if-match': staleEtag } }), 412);
    const current = await h.call<Reg>('GET', `${base()}/registrations/${reg.body.id}`, { token: owner.token });
    expect(current.body.isCheckedIn).toBe(true);
  });

  it('refuses check-in of a registration that is not approved', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const regId = await pendingRegistration(categoryId);
    expectStatus(await h.call('PUT', `${base()}/registrations/${regId}/check-in`, { token: checkin.token, body: {} }), 409);
  });

  it('gives the PIN desk the people counter, counts only, with or without a search (item 26)', async () => {
    const t = await h.tournament(owner, orgId);
    const singles = await createCategory(h, owner, t.id);
    const doubles = await createCategory(h, owner, t.id, { type: 'doubles' });
    const solo = await register(h, owner, t.id, singles, await createPlayer(h, owner, t.id, 'Solo'));
    const absent = await register(h, owner, t.id, singles, await createPlayer(h, owner, t.id, 'Absent'));
    const a = await createPlayer(h, owner, t.id, 'PairA');
    const b = await createPlayer(h, owner, t.id, 'PairB');
    const pair = expectStatus(
      await h.call<{ id: string }>('POST', `/v1/tournaments/${t.id}/registrations`, {
        token: owner.token,
        body: { categoryId: doubles, participantType: 'team', playerId: a, partnerPlayerId: b, teamName: 'Pair Team', status: 'approved' },
      }),
      201,
    ).body.id;
    const pending = await h.call<{ id: string }>('POST', `/v1/tournaments/${t.id}/registrations`, {
      token: owner.token,
      body: { categoryId: singles, participantType: 'player', playerId: await createPlayer(h, owner, t.id, 'Pending') },
    });
    expectStatus(pending, 201);
    await h.setPin(owner, t.id, 'checkin', '135792');
    const desk = await h.volunteer(t.id, 'checkin', '135792', { ip: '203.0.113.78' });
    const summary = async (query = '') =>
      expectStatus(await h.call<{ items: unknown[]; checkInSummary: unknown }>('GET', `/v1/tournaments/${t.id}/kiosk/check-in-candidates${query}`, { token: desk }), 200).body;

    // Without a search: no names at all, only the counter. Pending entries do not count.
    expect(await summary()).toEqual({ items: [], checkInSummary: { checkedInPlayers: 0, totalPlayers: 4 } });
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/registrations/${solo}/check-in`, { token: desk, body: {}, headers: cmd() }), 200);
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/registrations/${pair}/check-in`, { token: desk, body: { participantIds: [a] }, headers: cmd() }), 200);
    // One player of the pair counts as one person; a no-show stays in the total and is never checked in.
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/registrations/${absent}/no-show`, { token: owner.token, headers: cmd() }), 200);
    expect((await summary()).checkInSummary).toEqual({ checkedInPlayers: 2, totalPlayers: 4 });
    // A search carries the same counter.
    expect((await summary('?q=solo')).checkInSummary).toEqual({ checkedInPlayers: 2, totalPlayers: 4 });
    expect(JSON.stringify(await summary())).not.toContain(a);
  });

  it('serves the kiosk a minimal projection and records kiosk check-ins (SEC-08)', async () => {
    const t = await h.tournament(owner, orgId);
    const categoryId = await createCategory(h, owner, t.id);
    const playerId = (await h.call<{ id: string }>('POST', `/v1/tournaments/${t.id}/players`, { token: owner.token, body: { firstName: 'Kiki', lastName: 'Kiosk', email: 'kiki@example.test' } })).body.id;
    const regId = await register(h, owner, t.id, categoryId, playerId);
    await h.setPin(owner, t.id, 'checkin', '246810');
    const kiosk = await h.volunteer(t.id, 'checkin', '246810', { mode: 'kiosk', ip: '203.0.113.77' });
    const kioskBase = `/v1/tournaments/${t.id}/kiosk`;
    const closed = await h.call<{ items: unknown[] }>('GET', `${kioskBase}/check-in-candidates?q=kiki`, { token: kiosk });
    expect(expectStatus(closed, 200).body.items).toEqual([]);
    expectStatus(await h.call('POST', `${kioskBase}/self-check-ins`, { token: kiosk, body: { registrationId: regId, participants: ['player'] } }), 409);
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/categories/${categoryId}/check-in-window`, { token: owner.token, body: { open: true } }), 200);
    const found = await h.call<{ items: Record<string, unknown>[] }>('GET', `${kioskBase}/check-in-candidates?q=kiki`, { token: kiosk });
    expect(expectStatus(found, 200).body.items).toEqual([
      { registrationId: regId, categoryName: expect.any(String), displayName: 'Kiki K.', participants: [{ participantKey: 'player', displayName: 'Kiki K.', present: false }], checkedIn: false },
    ]);
    expect(JSON.stringify(found.body)).not.toContain(playerId);
    expect(JSON.stringify(found.body)).not.toContain('@');
    const done = await h.call<Record<string, unknown>>('POST', `${kioskBase}/self-check-ins`, { token: kiosk, body: { registrationId: regId, participants: ['player'] } });
    expect(expectStatus(done, 200).body).toMatchObject({ registrationId: regId, checkedIn: true });
    expectStatus(await h.call('POST', `${kioskBase}/self-check-ins`, { token: kiosk, body: { registrationId: regId, participants: ['partner'] } }), 422);
    const view = await h.call<Reg>('GET', `/v1/tournaments/${t.id}/registrations/${regId}`, { token: owner.token });
    expect(Object.values(view.body.dailyCheckIns ?? {})[0]).toMatchObject({ source: 'kiosk' });
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/registrations/${regId}/check-in`, { token: kiosk, body: {} }), 403);
    // #196: the kiosk check-in is audited, by the kiosk's volunteer session, with the player's name.
    const rows = await auditOf(t.id, 'check_in', regId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: expect.stringMatching(/^vol:/), metadata: expect.objectContaining({ source: 'kiosk' }) });
    expect(rows[0].description).toContain('Kiki Kiosk');
    expect(rows[0].description).not.toContain(regId);
  });
});

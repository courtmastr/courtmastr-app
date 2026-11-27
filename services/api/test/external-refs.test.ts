// @vitest-environment node
// External IDs (INT-03) and the partner sync paths (INT-05): refs on tournaments and courts are unique per org,
// entity type and system; lookup by external ID; the org member sync run twice yields no duplicates and never reads
// or changes a player another org knows; a partner key
// re-syncs an event roster with importRegistrations mode upsert, including payment fields.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, uuid, type Harness, type PartnerKey, type TestUser } from './support/harness';

let h: Harness;
let adminA: TestUser;
let adminB: TestUser;
let orgA: string;
let orgB: string;
let tournamentA: string;
let writeA: PartnerKey;
let readA: PartnerKey;
let writeB: PartnerKey;

const cmd = (): Record<string, string> => ({ 'idempotency-key': uuid() });
const ref = (externalId: string, system = 'courtreserve') => ({ system, externalId });

beforeAll(async () => {
  h = await startHarness();
  adminA = await h.user('xrefAdminA');
  adminB = await h.user('xrefAdminB');
  orgA = await h.org(adminA);
  orgB = await h.org(adminB);
  tournamentA = (await h.tournament(adminA, orgA)).id;
  writeA = await h.partnerKey(adminA, orgA, 'sync', 'CourtReserve');
  readA = await h.partnerKey(adminA, orgA, 'read', 'CourtReserve read');
  writeB = await h.partnerKey(adminB, orgB, 'sync', 'Other facility');
});

afterAll(async () => {
  await h.close();
});

describe('external IDs on tournaments and courts (INT-03)', () => {
  it('stores refs on create, resolves them, and refuses a second record with the same ref', async () => {
    const created = await h.call<{ id: string; externalRefs?: unknown }>('POST', '/v1/tournaments', {
      token: writeA.token,
      headers: cmd(),
      body: { name: 'CR Event 1', format: 'single_elimination', startDate: '2027-03-01T09:00:00Z', endDate: '2027-03-02T18:00:00Z', orgId: orgA, externalRefs: [ref('evt-1')] },
    });
    expect(created.status).toBe(201);
    expect(created.body.externalRefs).toEqual([ref('evt-1')]);

    const found = await h.call<Record<string, unknown>>('GET', `/v1/orgs/${orgA}/external-refs/tournament/courtreserve/evt-1`, { token: readA.token });
    expect(found.status).toBe(200);
    expect(found.body).toEqual({ entityType: 'tournament', system: 'courtreserve', externalId: 'evt-1', entityId: created.body.id, href: `/v1/tournaments/${created.body.id}` });

    const again = await h.call<{ code: string }>('POST', '/v1/tournaments', {
      token: writeA.token,
      headers: cmd(),
      body: { name: 'CR Event 1 copy', format: 'single_elimination', startDate: '2027-03-01T09:00:00Z', endDate: '2027-03-02T18:00:00Z', orgId: orgA, externalRefs: [ref('evt-1')] },
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('EXTERNAL_REF_TAKEN');
  });

  it('scopes refs to the organization: the same ID in another org is a different record, and is invisible across orgs', async () => {
    const tB = (await h.tournament(adminB, orgB)).id;
    const court = await h.call<{ id: string }>('POST', `/v1/tournaments/${tB}/courts`, { token: writeB.token, body: { name: 'Court 1', number: 1, externalRefs: [ref('court-1')] } });
    expect(court.status).toBe(201);
    const courtA = await h.call<{ id: string; externalRefs: unknown }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 1', number: 1, externalRefs: [ref('court-1')] } });
    expect(courtA.status).toBe(201);
    expect(courtA.body.externalRefs).toEqual([ref('court-1')]);
    const resolved = await h.call<{ entityId: string; tournamentId: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-1?tournamentId=${tournamentA}`, { token: readA.token });
    expect(resolved.body).toMatchObject({ entityId: courtA.body.id, tournamentId: tournamentA });
    // A key of org A cannot look up org B.
    expect((await h.call('GET', `/v1/orgs/${orgB}/external-refs/court/courtreserve/court-1?tournamentId=${tB}`, { token: readA.token })).status).toBe(403);
  });

  it('lets each of a club\'s events carry the same facility court IDs (ARCH-06)', async () => {
    const t2 = (await h.tournament(adminA, orgA)).id;
    const first = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 5', number: 5, externalRefs: [ref('court-5')] } });
    const second = await h.call<{ id: string }>('POST', `/v1/tournaments/${t2}/courts`, { token: writeA.token, body: { name: 'Court 5', number: 5, externalRefs: [ref('court-5')] } });
    expect([first.status, second.status]).toEqual([201, 201]);
    const again = await h.call<{ code: string }>('POST', `/v1/tournaments/${t2}/courts`, { token: writeA.token, body: { name: 'Court 5b', number: 6, externalRefs: [ref('court-5')] } });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('EXTERNAL_REF_TAKEN');
    const lookup = await h.call<{ entityId: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-5?tournamentId=${t2}`, { token: readA.token });
    expect(lookup.body.entityId).toBe(second.body.id);
    const noTournament = await h.call<{ code: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-5`, { token: readA.token });
    expect(noTournament.status).toBe(422);
    expect(noTournament.body.code).toBe('TOURNAMENT_REQUIRED');
  });

  it('frees a ref when its record is deleted (lookup 404, the ref can be reused)', async () => {
    const court = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 9', number: 9, externalRefs: [ref('court-9')] } });
    expect((await h.call('DELETE', `/v1/tournaments/${tournamentA}/courts/${court.body.id}`, { token: adminA.token })).status).toBe(204);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-9?tournamentId=${tournamentA}`, { token: readA.token })).status).toBe(404);
    const reused = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 9b', number: 10, externalRefs: [ref('court-9')] } });
    expect(reused.status).toBe(201);
    const resolved = await h.call<{ entityId: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-9?tournamentId=${tournamentA}`, { token: readA.token });
    expect(resolved.body.entityId).toBe(reused.body.id);
  });

  it('rejects two refs of one system on one record, and malformed refs', async () => {
    const dup = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [ref('a'), ref('b')] } });
    expect(dup.status).toBe(422);
    expect(dup.body.code).toBe('DUPLICATE_EXTERNAL_SYSTEM');
    expect((await h.call('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [{ system: 'Court#Reserve', externalId: 'x' }] } })).status).toBe(400);
    expect((await h.call('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [ref('a#b')] } })).status).toBe(400);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/tournament/courtreserve/a%23b`, { token: readA.token })).status).toBe(400);
  });
});

describe('member sync (INT-05)', () => {
  const members = Array.from({ length: 300 }, (_, i) => ({ externalRef: ref(`m-${i}`), firstName: `Member${i}`, lastName: 'Sync', email: `member${i}@facility.test` }));
  const pages = [members.slice(0, 100), members.slice(100, 200), members.slice(200, 300)];

  it('a 300-member sync in pages of 100, run twice, yields 300 players and no duplicates', async () => {
    const path = `/v1/orgs/${orgA}/players/upserts`;
    const dry = await h.call<{ created: number; dryRun: boolean; results: { playerId?: string }[] }>('POST', path, { token: writeA.token, body: { dryRun: true, players: pages[0] } });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, created: 100 });
    expect(dry.body.results.every((r) => r.playerId === undefined)).toBe(true);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/player/courtreserve/m-0`, { token: readA.token })).status).toBe(404);

    const ids = new Set<string>();
    const firstIds: string[] = [];
    for (const page of pages) {
      const first = await h.call<{ created: number; failed: number; results: { playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: page } });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ created: 100, failed: 0 });
      for (const r of first.body.results) {
        ids.add(r.playerId);
        firstIds.push(r.playerId);
      }
    }
    expect(ids.size).toBe(300);

    const again = new Set<string>();
    for (const page of pages) {
      const second = await h.call<{ created: number; unchanged: number; results: { playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: page } });
      expect(second.body).toMatchObject({ created: 0, unchanged: 100 });
      for (const r of second.body.results) again.add(r.playerId);
    }
    expect(again).toEqual(ids);

    const lookup = await h.call<{ entityId: string; href: string }>('GET', `/v1/orgs/${orgA}/external-refs/player/courtreserve/m-0`, { token: readA.token });
    expect(lookup.body.entityId).toBe(firstIds[0]);
    // `/players` is not a partner route, so a player has no href (ARCH-08).
    expect(lookup.body.href).toBeUndefined();
    // Reverse lookup: the member ID of a CourtMastr player, and the org's player IDs of one system.
    const reverse = await h.call<{ items: { externalId: string }[] }>('GET', `/v1/orgs/${orgA}/external-refs?entityType=player&entityId=${firstIds[0]}`, { token: readA.token });
    expect(reverse.body.items).toEqual([expect.objectContaining({ system: 'courtreserve', externalId: 'm-0', entityId: firstIds[0] })]);
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const pageRes: { body: { items: { externalId: string }[]; nextCursor: string | null } } = await h.call('GET', `/v1/orgs/${orgA}/external-refs?entityType=player&system=courtreserve&limit=100${cursor ? `&cursor=${cursor}` : ''}`, { token: readA.token });
      listed.push(...pageRes.body.items.map((i) => i.externalId));
      cursor = pageRes.body.nextCursor;
    } while (cursor);
    expect(listed.filter((id) => id.startsWith('m-')).length).toBeGreaterThanOrEqual(300);
  });

  it('refuses more than 100 rows in one call', async () => {
    const res = await h.call<{ status: number }>('POST', `/v1/orgs/${orgA}/players/upserts`, { token: writeA.token, body: { players: [...pages[0], members[100]] } });
    expect(res.status).toBe(400);
  });

  it('updates names on a later sync, links an existing identity silently, and reports bad rows per row', async () => {
    const path = `/v1/orgs/${orgA}/players/upserts`;
    await h.call('POST', '/v1/players', { token: adminA.token, body: { firstName: 'Existing', lastName: 'Person', email: 'existing@facility.test' } });
    const res = await h.call<{ results: { status: string; code?: string; playerId?: string }[] }>('POST', path, {
      token: writeA.token,
      body: {
        players: [
          { externalRef: ref('m-1'), firstName: 'Renamed', lastName: 'Sync', email: 'member1@facility.test' },
          { externalRef: ref('m-x'), firstName: 'Existing', lastName: 'Person', email: 'existing@facility.test' },
          { externalRef: ref('m-x'), firstName: 'Twice', lastName: 'Row', email: 'twice@facility.test' },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => r.status)).toEqual(['updated', 'created', 'failed']);
    expect(res.body.results[2].code).toBe('DUPLICATE_ROW');
    // A player this org's sync created follows the sync's names.
    const renamed = await h.call<{ firstName: string }>('GET', `/v1/players/${res.body.results[0].playerId}`, { token: adminA.token });
    expect(renamed.body.firstName).toBe('Renamed');
  });

  it('gives each member of a family account its own player, and syncs members with no email (ARCH-05)', async () => {
    const path = `/v1/orgs/${orgA}/players/upserts`;
    const family = [
      { externalRef: ref('fam-parent'), firstName: 'Pat', lastName: 'Family', email: 'family@facility.test' },
      { externalRef: ref('fam-junior-1'), firstName: 'Jo', lastName: 'Family', email: 'family@facility.test' },
      { externalRef: ref('fam-junior-2'), firstName: 'Kim', lastName: 'Family', email: 'family@facility.test' },
      { externalRef: ref('no-email'), firstName: 'Nomail', lastName: 'Member' },
    ];
    const first = await h.call<{ results: { status: string; playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: family } });
    expect(first.status).toBe(200);
    expect(first.body.results.map((r) => r.status)).toEqual(['created', 'created', 'created', 'created']);
    expect(new Set(first.body.results.map((r) => r.playerId)).size).toBe(4);
    const second = await h.call<{ results: { status: string; playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: family } });
    expect(second.body.results.map((r) => r.status)).toEqual(['unchanged', 'unchanged', 'unchanged', 'unchanged']);
    expect(second.body.results.map((r) => r.playerId)).toEqual(first.body.results.map((r) => r.playerId));
    // A later sync of another sibling with the same email also gets its own player.
    const later = await h.call<{ results: { playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: [{ externalRef: ref('fam-junior-3'), firstName: 'Lee', lastName: 'Family', email: 'family@facility.test' }] } });
    expect(first.body.results.map((r) => r.playerId)).not.toContain(later.body.results[0].playerId);
    const names = await Promise.all(first.body.results.map((r) => h.call<{ firstName: string }>('GET', `/v1/players/${r.playerId}`, { token: adminA.token })));
    expect(names.map((n) => n.body.firstName)).toEqual(['Pat', 'Jo', 'Kim', 'Nomail']);
  });

  it('never reveals or changes a player another organization knows (ARCH-01)', async () => {
    const path = `/v1/orgs/${orgB}/players/upserts`;
    // Org A's sync created member2. Org B's facility has the same email under another name.
    const before = await h.call<{ results: { playerId: string }[] }>('POST', `/v1/orgs/${orgA}/players/upserts`, { token: writeA.token, body: { players: [members[2]] } });
    const sharedId = before.body.results[0].playerId;
    const foreign = { externalRef: ref('b-1'), firstName: 'Hijacked', lastName: 'Name', email: 'member2@facility.test', skillLevel: 9 };
    const unknown = { externalRef: ref('b-2'), firstName: 'Brand', lastName: 'New', email: 'nobody-yet@facility.test' };

    const dry = await h.call<{ results: { status: string; playerId?: string }[] }>('POST', path, { token: writeB.token, body: { dryRun: true, players: [foreign, unknown] } });
    expect(dry.body.results.map((r) => [r.status, r.playerId])).toEqual([
      ['created', undefined],
      ['created', undefined],
    ]);

    const live = await h.call<{ results: { status: string; playerId?: string }[] }>('POST', path, { token: writeB.token, body: { players: [foreign, unknown] } });
    expect(live.body.results.map((r) => r.status)).toEqual(['created', 'created']);
    expect(live.body.results[0].playerId).toBe(sharedId);

    const renamed = { ...foreign, firstName: 'Hijacked Again' };
    expect((await h.call<{ results: { status: string }[] }>('POST', path, { token: writeB.token, body: { players: [renamed] } })).body.results[0].status).toBe('updated');
    const shared = await h.call<{ firstName: string; lastName: string; skillLevel: number | null }>('GET', `/v1/players/${sharedId}`, { token: adminA.token });
    expect(shared.body).toMatchObject({ firstName: 'Member2', lastName: 'Sync', skillLevel: null });
  });

  it('never returns contact data and writes an org audit entry naming the partner', async () => {
    const res = await h.call<Record<string, unknown>>('POST', `/v1/orgs/${orgA}/players/upserts`, { token: writeA.token, body: { players: members.slice(0, 2) } });
    expect(JSON.stringify(res.body)).not.toContain('@facility.test');
    const items = await h.scanTable();
    const audit = items.find((i) => i.action === 'org_player_upsert' && String(i.PK).startsWith(`ORG#${orgA}#LOG`));
    expect(audit?.actorId ?? audit?.performedBy ?? audit?.userId).toBe(`partner-${writeA.id}`);
  });

  it('refuses a read key and a key of another org', async () => {
    const body = { players: members.slice(0, 1) };
    expect((await h.call('POST', `/v1/orgs/${orgA}/players/upserts`, { token: readA.token, body })).status).toBe(403);
    expect((await h.call('POST', `/v1/orgs/${orgA}/players/upserts`, { token: writeB.token, body })).status).toBe(403);
  });
});

describe('partner roster import with upsert (INT-05)', () => {
  it('imports an event roster, then re-syncs payment changes without duplicates', async () => {
    const t = (await h.tournament(adminA, orgA)).id;
    const cat = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/categories`, {
      token: writeA.token,
      body: { name: 'Open Singles', type: 'singles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination' },
    });
    expect(cat.status).toBe(201);
    const path = `/v1/tournaments/${t}/registrations/imports`;
    const rows = [
      { categoryId: cat.body.id, firstName: 'Ann', lastName: 'Roster', email: 'ann@facility.test', externalRef: ref('reg-1'), paymentStatus: 'unpaid' },
      { categoryId: cat.body.id, firstName: 'Bo', lastName: 'Roster', email: 'bo@facility.test', externalRef: ref('reg-2') },
    ];
    const first = await h.call<{ created: number; registrationIds: string[] }>('POST', path, { token: writeA.token, headers: cmd(), body: { rows, mode: 'upsert' } });
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(2);

    const paid = [{ ...rows[0], paymentStatus: 'paid', payment: { amountMinor: 2500, currency: 'USD', externalPaymentId: 'pay_1' } }, rows[1]];
    const second = await h.call<{ created: number; updated: number; skipped: number }>('POST', path, { token: writeA.token, headers: cmd(), body: { rows: paid, mode: 'upsert' } });
    expect(second.body).toMatchObject({ created: 0, updated: 1, skipped: 1 });

    const reg = await h.call<Record<string, unknown>>('GET', `/v1/tournaments/${t}/registrations/${first.body.registrationIds[0]}`, { token: readA.token });
    expect(reg.body).toMatchObject({ paymentStatus: 'paid', payment: { amountMinor: 2500, currency: 'USD', externalPaymentId: 'pay_1' }, externalRefs: [ref('reg-1')] });

    const createMode = await h.call<{ errors: { code: string }[] }>('POST', path, { token: writeA.token, headers: cmd(), body: { rows: rows.slice(0, 1) } });
    expect(createMode.body.errors[0].code).toBe('EXTERNAL_REF_TAKEN');

    const regs = await h.call<{ items: unknown[] }>('GET', `/v1/tournaments/${t}/registrations`, { token: readA.token });
    expect(regs.body.items).toHaveLength(2);
  });

  it('attaches a ref to a registration first imported without one', async () => {
    const t = (await h.tournament(adminA, orgA)).id;
    const cat = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/categories`, {
      token: adminA.token,
      body: { name: 'Open Singles', type: 'singles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination' },
    });
    const path = `/v1/tournaments/${t}/registrations/imports`;
    const row = { categoryId: cat.body.id, firstName: 'Cy', lastName: 'Manual', email: 'cy@facility.test' };
    const manual = await h.call<{ registrationIds: string[] }>('POST', path, { token: adminA.token, headers: cmd(), body: { rows: [row] } });
    const synced = await h.call<{ created: number; updated: number }>('POST', path, { token: writeA.token, headers: cmd(), body: { rows: [{ ...row, externalRef: ref('reg-cy') }], mode: 'upsert' } });
    expect(synced.body).toMatchObject({ created: 0, updated: 1 });
    const lookup = await h.call<{ entityId: string }>('GET', `/v1/orgs/${orgA}/external-refs/registration/courtreserve/reg-cy`, { token: readA.token });
    expect(lookup.body.entityId).toBe(manual.body.registrationIds[0]);
  });

  it('registers synced members by member ID, withdraws cancelled bookings, and maps every row (ARCH-07)', async () => {
    const t = (await h.tournament(adminA, orgA)).id;
    const cat = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/categories`, {
      token: writeA.token,
      body: { name: 'Junior Singles', type: 'singles', gender: 'mixed', ageGroup: 'open', format: 'single_elimination' },
    });
    const sync = await h.call<{ results: { playerId: string }[] }>('POST', `/v1/orgs/${orgA}/players/upserts`, {
      token: writeA.token,
      body: { players: [{ externalRef: ref('jr-1'), firstName: 'Ada', lastName: 'Junior', email: 'shared@facility.test' }, { externalRef: ref('jr-2'), firstName: 'Ben', lastName: 'Junior', email: 'shared@facility.test' }] },
    });
    const path = `/v1/tournaments/${t}/registrations/imports`;
    const rows = [
      { categoryId: cat.body.id, firstName: 'Ada', lastName: 'Junior', player: { externalRef: ref('jr-1') }, externalRef: ref('jreg-1') },
      { categoryId: cat.body.id, firstName: 'Ben', lastName: 'Junior', player: { externalRef: ref('jr-2') }, externalRef: ref('jreg-2') },
      { categoryId: cat.body.id, firstName: 'Who', lastName: 'Ever', player: { externalRef: ref('jr-unknown') }, externalRef: ref('jreg-3') },
    ];
    const first = await h.call<{ created: number; results: { row: number; status: string; registrationId?: string; externalId?: string; code?: string }[] }>('POST', path, {
      token: writeA.token,
      headers: cmd(),
      body: { rows, mode: 'upsert' },
    });
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(2);
    expect(first.body.results.map((r) => [r.row, r.status, r.externalId, r.code])).toEqual([
      [1, 'created', 'jreg-1', undefined],
      [2, 'created', 'jreg-2', undefined],
      [3, 'failed', 'jreg-3', 'MEMBER_NOT_FOUND'],
    ]);
    // Two juniors on one family email are two players and two registrations.
    const regs = await h.call<{ items: { id: string; playerId: string }[] }>('GET', `/v1/tournaments/${t}/registrations`, { token: readA.token });
    expect(regs.body.items).toHaveLength(2);
    const roster = await h.call<{ items: { id: string; globalPlayerId?: string | null }[] }>('GET', `/v1/tournaments/${t}/players`, { token: adminA.token });
    expect(roster.body.items.map((p) => p.globalPlayerId).sort()).toEqual(sync.body.results.map((r) => r.playerId).sort());

    const cancel = await h.call<{ updated: number; results: { status: string; registrationId?: string }[] }>('POST', path, {
      token: writeA.token,
      headers: cmd(),
      body: { rows: [{ ...rows[1], status: 'withdrawn' }, { ...rows[1], externalRef: ref('jreg-never'), status: 'withdrawn' }], mode: 'upsert' },
    });
    expect(cancel.body.results.map((r) => r.status)).toEqual(['updated', 'skipped']);
    const withdrawn = await h.call<{ status: string }>('GET', `/v1/tournaments/${t}/registrations/${cancel.body.results[0].registrationId}`, { token: readA.token });
    expect(withdrawn.body.status).toBe('withdrawn');
    const createMode = await h.call<{ errors: { code: string }[] }>('POST', path, { token: writeA.token, headers: cmd(), body: { rows: [{ ...rows[0], status: 'withdrawn' }] } });
    expect(createMode.body.errors[0].code).toBe('STATUS_NEEDS_UPSERT');
  });

  it('refuses more than 100 rows from a partner key', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ categoryName: 'Open', firstName: `R${i}`, lastName: 'Big', email: `big${i}@facility.test` }));
    const res = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentA}/registrations/imports`, { token: writeA.token, headers: cmd(), body: { rows, dryRun: true } });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('TOO_MANY_ROWS');
  });

  it('refuses uploadId from a partner key', async () => {
    const res = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentA}/registrations/imports`, { token: writeA.token, headers: cmd(), body: { uploadId: 'up1' } });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('ROWS_REQUIRED');
  });
});

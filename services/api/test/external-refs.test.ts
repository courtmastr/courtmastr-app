// @vitest-environment node
// External IDs (INT-03) and the partner sync paths (INT-05): refs on tournaments and courts are unique per org,
// entity type and system; lookup by external ID; the org member sync run twice yields no duplicates; a partner key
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
  writeA = await h.partnerKey(adminA, orgA, 'write', 'CourtReserve');
  readA = await h.partnerKey(adminA, orgA, 'read', 'CourtReserve read');
  writeB = await h.partnerKey(adminB, orgB, 'write', 'Other facility');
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
    const resolved = await h.call<{ entityId: string; tournamentId: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-1`, { token: readA.token });
    expect(resolved.body).toMatchObject({ entityId: courtA.body.id, tournamentId: tournamentA });
    // A key of org A cannot look up org B.
    expect((await h.call('GET', `/v1/orgs/${orgB}/external-refs/court/courtreserve/court-1`, { token: readA.token })).status).toBe(403);
  });

  it('frees a ref when its record is deleted (lookup 404, the ref can be reused)', async () => {
    const court = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 9', number: 9, externalRefs: [ref('court-9')] } });
    expect((await h.call('DELETE', `/v1/tournaments/${tournamentA}/courts/${court.body.id}`, { token: writeA.token })).status).toBe(204);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-9`, { token: readA.token })).status).toBe(404);
    const reused = await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'Court 9b', number: 10, externalRefs: [ref('court-9')] } });
    expect(reused.status).toBe(201);
    const resolved = await h.call<{ entityId: string }>('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/court-9`, { token: readA.token });
    expect(resolved.body.entityId).toBe(reused.body.id);
  });

  it('rejects two refs of one system on one record, and malformed refs', async () => {
    const dup = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [ref('a'), ref('b')] } });
    expect(dup.status).toBe(422);
    expect(dup.body.code).toBe('DUPLICATE_EXTERNAL_SYSTEM');
    expect((await h.call('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [{ system: 'Court#Reserve', externalId: 'x' }] } })).status).toBe(400);
    expect((await h.call('POST', `/v1/tournaments/${tournamentA}/courts`, { token: writeA.token, body: { name: 'C', number: 3, externalRefs: [ref('a#b')] } })).status).toBe(400);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/court/courtreserve/a%23b`, { token: readA.token })).status).toBe(400);
  });
});

describe('member sync (INT-05)', () => {
  const members = Array.from({ length: 500 }, (_, i) => ({ externalRef: ref(`m-${i}`), firstName: `Member${i}`, lastName: 'Sync', email: `member${i}@facility.test` }));

  it('a 500-member sync run twice yields 500 players and no duplicates', async () => {
    const path = `/v1/orgs/${orgA}/players/upserts`;
    const dry = await h.call<{ created: number; dryRun: boolean }>('POST', path, { token: writeA.token, body: { dryRun: true, players: members } });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ dryRun: true, created: 500 });
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/player/courtreserve/m-0`, { token: readA.token })).status).toBe(404);

    const first = await h.call<{ created: number; failed: number; results: { playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: members } });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ created: 500, failed: 0 });
    const ids = new Set(first.body.results.map((r) => r.playerId));
    expect(ids.size).toBe(500);

    const second = await h.call<{ created: number; unchanged: number; results: { playerId: string }[] }>('POST', path, { token: writeA.token, body: { players: members } });
    expect(second.body).toMatchObject({ created: 0, unchanged: 500 });
    expect(new Set(second.body.results.map((r) => r.playerId))).toEqual(ids);

    const lookup = await h.call<{ entityId: string; href: string }>('GET', `/v1/orgs/${orgA}/external-refs/player/courtreserve/m-0`, { token: readA.token });
    expect(lookup.body.entityId).toBe(first.body.results[0].playerId);
    expect(lookup.body.href).toBe(`/v1/players/${lookup.body.entityId}`);
  });

  it('updates names on a later sync, links an existing identity by email, and reports bad rows per row', async () => {
    const path = `/v1/orgs/${orgA}/players/upserts`;
    await h.call('POST', '/v1/players', { token: adminA.token, body: { firstName: 'Existing', lastName: 'Person', email: 'existing@facility.test' } });
    const res = await h.call<{ results: { status: string; code?: string }[] }>('POST', path, {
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
    expect(res.body.results.map((r) => r.status)).toEqual(['updated', 'linked', 'failed']);
    expect(res.body.results[2].code).toBe('DUPLICATE_ROW');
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

  it('refuses uploadId from a partner key', async () => {
    const res = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentA}/registrations/imports`, { token: writeA.token, headers: cmd(), body: { uploadId: 'up1' } });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('ROWS_REQUIRED');
  });
});

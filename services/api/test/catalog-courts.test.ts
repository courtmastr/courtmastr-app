// @vitest-environment node
// Org court catalogue (#230): CRUD and partner scopes on /orgs/{orgId}/courts, external IDs unique per org on the
// catalogue (INT-03), `catalogCourtId` on tournament courts (same org, active, linked once), adding the catalogue to a
// tournament in bulk, deleting or deactivating a catalogue court without breaking tournaments, and court blocks that
// carry the catalogue court's partner IDs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type PartnerKey, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, workspace } from './support/workspace';

interface CatalogCourt {
  id: string;
  orgId: string;
  name: string;
  number: number | null;
  active: boolean;
  externalRefs?: { system: string; externalId: string }[];
  version: number;
}
interface Court {
  id: string;
  name: string;
  number: number;
  catalogCourtId?: string;
}
interface Problem {
  code: string;
}

let h: Harness;
let adminA: TestUser;
let organizerA: TestUser;
let adminB: TestUser;
let orgA: string;
let orgB: string;
let readA: PartnerKey;
let syncA: PartnerKey;
let manageA: PartnerKey;
let syncB: PartnerKey;

const ref = (externalId: string, system = 'courtreserve') => ({ system, externalId });
const catalogue = (orgId: string): string => `/v1/orgs/${orgId}/courts`;
const addCatalogCourt = async (orgId: string, token: string, body: Record<string, unknown>): Promise<CatalogCourt> =>
  expectStatus(await h.call<CatalogCourt>('POST', catalogue(orgId), { token, body }), 201).body;

beforeAll(async () => {
  h = await startHarness();
  adminA = await h.user('ccAdminA');
  organizerA = await h.user('ccOrganizerA');
  adminB = await h.user('ccAdminB');
  orgA = await h.org(adminA, [{ user: organizerA, role: 'organizer' }]);
  orgB = await h.org(adminB);
  readA = await h.partnerKey(adminA, orgA, 'read', 'Catalogue read');
  syncA = await h.partnerKey(adminA, orgA, 'sync', 'Catalogue sync');
  manageA = await h.partnerKey(adminA, orgA, 'manage', 'Catalogue manage');
  syncB = await h.partnerKey(adminB, orgB, 'sync', 'Other facility');
});

afterAll(async () => {
  await h.close();
});

describe('org court catalogue CRUD and authorisation', () => {
  it('creates, reads, lists, updates and deletes catalogue courts with the partner scopes read < sync < manage', async () => {
    const created = await addCatalogCourt(orgA, syncA.token, { name: 'Centre Court', number: 1, externalRefs: [ref('res-1')] });
    expect(created).toMatchObject({ orgId: orgA, name: 'Centre Court', number: 1, active: true, externalRefs: [ref('res-1')], version: 1 });
    const unnumbered = await addCatalogCourt(orgA, adminA.token, { name: 'Annex' });
    expect(unnumbered.number).toBeNull();

    const got = expectStatus(await h.call<CatalogCourt>('GET', `${catalogue(orgA)}/${created.id}`, { token: readA.token }), 200);
    expect(got.body.name).toBe('Centre Court');
    expect(got.headers.get('etag')).toBe('"1"');
    const listed = expectStatus(await h.call<{ items: CatalogCourt[] }>('GET', catalogue(orgA), { token: organizerA.token }), 200).body.items;
    expect(listed.map((c) => c.id)).toEqual([created.id, unnumbered.id]);

    // read cannot write, sync cannot delete, organizers only read.
    expect((await h.call('POST', catalogue(orgA), { token: readA.token, body: { name: 'X' } })).status).toBe(403);
    expect((await h.call('POST', catalogue(orgA), { token: organizerA.token, body: { name: 'X' } })).status).toBe(403);
    expect((await h.call('DELETE', `${catalogue(orgA)}/${unnumbered.id}`, { token: syncA.token })).status).toBe(403);

    const renamed = expectStatus(await h.call<CatalogCourt>('PATCH', `${catalogue(orgA)}/${created.id}`, { token: syncA.token, body: { name: 'Court 1', number: null }, headers: { 'if-match': '"1"' } }), 200).body;
    expect(renamed).toMatchObject({ name: 'Court 1', number: null, version: 2 });
    expect((await h.call('PATCH', `${catalogue(orgA)}/${created.id}`, { token: syncA.token, body: { name: 'Stale' }, headers: { 'if-match': '"1"' } })).status).toBe(412);

    expect((await h.call('DELETE', `${catalogue(orgA)}/${unnumbered.id}`, { token: manageA.token })).status).toBe(204);
    expect((await h.call('GET', `${catalogue(orgA)}/${unnumbered.id}`, { token: readA.token })).status).toBe(404);
    expect((await h.call('DELETE', `${catalogue(orgA)}/${unnumbered.id}`, { token: manageA.token })).status).toBe(404);
  });

  it('keeps each org to its own catalogue', async () => {
    const own = await addCatalogCourt(orgB, adminB.token, { name: 'B court' });
    expect((await h.call('GET', catalogue(orgB), { token: readA.token })).status).toBe(403);
    expect((await h.call('GET', catalogue(orgB), { token: adminA.token })).status).toBe(403);
    expect((await h.call('POST', catalogue(orgB), { token: syncA.token, body: { name: 'Intruder' } })).status).toBe(403);
    expect((await h.call('PATCH', `${catalogue(orgB)}/${own.id}`, { token: adminA.token, body: { name: 'Mine' } })).status).toBe(403);
    expect((await h.call('DELETE', `${catalogue(orgB)}/${own.id}`, { token: manageA.token })).status).toBe(403);
    // Org A's path never reaches org B's item.
    expect((await h.call('GET', `${catalogue(orgA)}/${own.id}`, { token: adminA.token })).status).toBe(404);
  });

  it('lists deactivated courts only on request', async () => {
    const court = await addCatalogCourt(orgA, adminA.token, { name: 'Old court', number: 40 });
    expectStatus(await h.call('PATCH', `${catalogue(orgA)}/${court.id}`, { token: adminA.token, body: { active: false } }), 200);
    const active = expectStatus(await h.call<{ items: CatalogCourt[] }>('GET', catalogue(orgA), { token: adminA.token }), 200).body.items;
    expect(active.some((c) => c.id === court.id)).toBe(false);
    const all = expectStatus(await h.call<{ items: CatalogCourt[] }>('GET', `${catalogue(orgA)}?includeInactive=true`, { token: adminA.token }), 200).body.items;
    expect(all.find((c) => c.id === court.id)?.active).toBe(false);
  });
});

describe('catalogue external IDs (INT-03)', () => {
  it('are unique per org and system, resolve to the catalogue court, and are free again after a delete', async () => {
    const court = await addCatalogCourt(orgA, syncA.token, { name: 'Court 7', number: 7, externalRefs: [ref('res-7')] });
    const taken = await h.call<Problem>('POST', catalogue(orgA), { token: syncA.token, body: { name: 'Court 7b', externalRefs: [ref('res-7')] } });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('EXTERNAL_REF_TAKEN');
    // Another org may use the same facility ID for its own court.
    expect((await h.call('POST', catalogue(orgB), { token: syncB.token, body: { name: 'B7', externalRefs: [ref('res-7')] } })).status).toBe(201);

    const resolved = expectStatus(await h.call<Record<string, unknown>>('GET', `/v1/orgs/${orgA}/external-refs/catalog_court/courtreserve/res-7`, { token: readA.token }), 200).body;
    expect(resolved).toEqual({ entityType: 'catalog_court', system: 'courtreserve', externalId: 'res-7', entityId: court.id, href: `/v1/orgs/${orgA}/courts/${court.id}` });
    const listed = expectStatus(await h.call<{ items: { entityId: string }[] }>('GET', `/v1/orgs/${orgA}/external-refs?entityType=catalog_court`, { token: readA.token }), 200).body.items;
    expect(listed.map((i) => i.entityId)).toContain(court.id);

    expectStatus(await h.call('DELETE', `${catalogue(orgA)}/${court.id}`, { token: adminA.token }), 204);
    expect((await h.call('GET', `/v1/orgs/${orgA}/external-refs/catalog_court/courtreserve/res-7`, { token: readA.token })).status).toBe(404);
    expect((await h.call('POST', catalogue(orgA), { token: syncA.token, body: { name: 'Court 7 new', externalRefs: [ref('res-7')] } })).status).toBe(201);
  });
});

describe('tournament courts that reference the catalogue', () => {
  it('validates catalogCourtId on create and update: same org, active, linked once; null unlinks', async () => {
    const t = (await h.tournament(adminA, orgA)).id;
    const courts = `/v1/tournaments/${t}/courts`;
    const active = await addCatalogCourt(orgA, adminA.token, { name: 'Court 20', number: 20 });
    const inactive = await addCatalogCourt(orgA, adminA.token, { name: 'Court 21', active: false });
    const foreign = await addCatalogCourt(orgB, adminB.token, { name: 'Other org court' });

    const linked = expectStatus(await h.call<Court>('POST', courts, { token: adminA.token, body: { name: 'Court 20', number: 20, catalogCourtId: active.id } }), 201).body;
    expect(linked.catalogCourtId).toBe(active.id);
    expect(expectStatus(await h.call<Court>('GET', `${courts}/${linked.id}`, { token: adminA.token }), 200).body.catalogCourtId).toBe(active.id);

    const twice = await h.call<Problem>('POST', courts, { token: adminA.token, body: { name: 'Dup', number: 22, catalogCourtId: active.id } });
    expect([twice.status, twice.body.code]).toEqual([409, 'CATALOG_COURT_LINKED']);
    const off = await h.call<Problem>('POST', courts, { token: adminA.token, body: { name: 'Off', number: 23, catalogCourtId: inactive.id } });
    expect([off.status, off.body.code]).toEqual([422, 'CATALOG_COURT_INACTIVE']);
    // A catalogue court of another org is simply not found in this tournament's org.
    const cross = await h.call<Problem>('POST', courts, { token: adminA.token, body: { name: 'Cross', number: 24, catalogCourtId: foreign.id } });
    expect([cross.status, cross.body.code]).toEqual([422, 'CATALOG_COURT_NOT_FOUND']);

    const plain = expectStatus(await h.call<Court>('POST', courts, { token: adminA.token, body: { name: 'Plain', number: 25 } }), 201).body;
    expect(plain.catalogCourtId).toBeUndefined();
    const crossUpdate = await h.call<Problem>('PATCH', `${courts}/${plain.id}`, { token: adminA.token, body: { catalogCourtId: foreign.id } });
    expect([crossUpdate.status, crossUpdate.body.code]).toEqual([422, 'CATALOG_COURT_NOT_FOUND']);
    const takenUpdate = await h.call<Problem>('PATCH', `${courts}/${plain.id}`, { token: adminA.token, body: { catalogCourtId: active.id } });
    expect([takenUpdate.status, takenUpdate.body.code]).toEqual([409, 'CATALOG_COURT_LINKED']);

    const unlinked = expectStatus(await h.call<Court>('PATCH', `${courts}/${linked.id}`, { token: adminA.token, body: { catalogCourtId: null } }), 200).body;
    expect(unlinked.catalogCourtId).toBeUndefined();
    const relinked = expectStatus(await h.call<Court>('PATCH', `${courts}/${plain.id}`, { token: adminA.token, body: { catalogCourtId: active.id } }), 200).body;
    expect(relinked.catalogCourtId).toBe(active.id);
    // Re-sending the current link is not a clash with itself.
    expectStatus(await h.call('PATCH', `${courts}/${plain.id}`, { token: adminA.token, body: { name: 'Plain renamed', catalogCourtId: active.id } }), 200);
  });

  it('adds the catalogue to a tournament in bulk, once, keeping free numbers', async () => {
    const orgAdmin = await h.user('ccBulkAdmin');
    const org = await h.org(orgAdmin);
    const c1 = await addCatalogCourt(org, orgAdmin.token, { name: 'Court 1', number: 1, externalRefs: [ref('bulk-1')] });
    const c2 = await addCatalogCourt(org, orgAdmin.token, { name: 'Court 2', number: 2 });
    const off = await addCatalogCourt(org, orgAdmin.token, { name: 'Closed', number: 3, active: false });
    const loose = await addCatalogCourt(org, orgAdmin.token, { name: 'Loose' });
    const t = (await h.tournament(orgAdmin, org)).id;
    // Number 2 is taken in the tournament already, so the catalogue court 2 gets the next free number.
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/courts`, { token: orgAdmin.token, body: { name: 'Existing', number: 2 } }), 201);

    const first = expectStatus(await h.call<{ items: Court[]; skipped: unknown[] }>('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: orgAdmin.token, body: {}, headers: cmd() }), 200).body;
    expect(first.items.map((c) => [c.name, c.number, c.catalogCourtId])).toEqual([
      ['Court 1', 1, c1.id],
      ['Court 2', 3, c2.id],
      ['Loose', 4, loose.id],
    ]);
    expect(first.skipped).toEqual([]);

    const again = expectStatus(await h.call<{ items: Court[]; skipped: unknown[] }>('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: orgAdmin.token, body: {} }), 200).body;
    expect(again.items).toEqual([]);
    expect(again.skipped).toEqual([c1, c2, loose].map((c) => ({ catalogCourtId: c.id, reason: 'already_linked' })));
    const listed = expectStatus(await h.call<{ items: Court[] }>('GET', `/v1/tournaments/${t}/courts`, { token: orgAdmin.token }), 200).body.items;
    expect(listed).toHaveLength(4);

    const named = expectStatus(
      await h.call<{ items: Court[]; skipped: unknown[] }>('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: orgAdmin.token, body: { catalogCourtIds: [c1.id, off.id, 'nope'] } }),
      200,
    ).body;
    expect(named.items).toEqual([]);
    expect(named.skipped).toEqual([
      { catalogCourtId: c1.id, reason: 'already_linked' },
      { catalogCourtId: off.id, reason: 'inactive' },
      { catalogCourtId: 'nope', reason: 'not_found' },
    ]);

    // An empty list is refused by the schema (minItems 1); omit it to add every active court.
    expect((await h.call('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: orgAdmin.token, body: { catalogCourtIds: [] } })).status).toBe(400);
  });

  it('keeps tournament courts working when their catalogue court is deactivated or deleted', async () => {
    const t = (await h.tournament(adminA, orgA)).id;
    const kept = await addCatalogCourt(orgA, adminA.token, { name: 'Court 30', number: 30 });
    const gone = await addCatalogCourt(orgA, adminA.token, { name: 'Court 31', number: 31 });
    const imported = expectStatus(await h.call<{ items: Court[] }>('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: adminA.token, body: { catalogCourtIds: [kept.id, gone.id] } }), 200).body.items;
    expectStatus(await h.call('PATCH', `${catalogue(orgA)}/${kept.id}`, { token: adminA.token, body: { active: false } }), 200);
    expectStatus(await h.call('DELETE', `${catalogue(orgA)}/${gone.id}`, { token: adminA.token }), 204);

    const courts = expectStatus(await h.call<{ items: Court[] }>('GET', `/v1/tournaments/${t}/courts`, { token: adminA.token }), 200).body.items;
    expect(courts.map((c) => [c.name, c.catalogCourtId])).toEqual([
      ['Court 30', kept.id],
      ['Court 31', gone.id],
    ]);
    // A rename still works (the stale link is left alone), and the court stays usable.
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t}/courts/${imported[1].id}`, { token: adminA.token, body: { name: 'Court 31 (old)' } }), 200);
    expectStatus(await h.call('PUT', `/v1/tournaments/${t}/courts/${imported[0].id}/maintenance`, { token: adminA.token, body: { reason: 'Net' } }), 200);
  });

  it('court blocks carry the catalogue court and its partner IDs', async () => {
    const t = (await h.tournament(adminA, orgA, { settings: { minRestTimeMinutes: 0 } })).id;
    const mapped = await addCatalogCourt(orgA, syncA.token, { name: 'Court 50', number: 50, externalRefs: [ref('res-50')] });
    const [court] = expectStatus(await h.call<{ items: Court[] }>('POST', `/v1/tournaments/${t}/courts/from-catalog`, { token: syncA.token, body: { catalogCourtIds: [mapped.id] } }), 200).body.items;
    const ws = await workspace(h, adminA, t, 2);
    await generate(h, adminA, ws);
    const generated = expectStatus(
      await h.call<{ scheduleVersion: number }>('POST', `/v1/tournaments/${t}/schedule`, {
        token: adminA.token,
        body: { categoryIds: [ws.categoryId], courtIds: [court.id], startTime: '2026-12-05T09:00:00Z', matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 },
        headers: cmd(),
      }),
      200,
    ).body;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/schedule/publish`, { token: adminA.token, body: { scheduleVersion: generated.scheduleVersion }, headers: cmd() }), 200);
    const blocks = expectStatus(await h.call<{ items: { courtId: string; catalogCourtId?: string; courtExternalRefs?: unknown }[] }>('GET', `/v1/tournaments/${t}/court-blocks`, { token: readA.token }), 200).body.items;
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.every((b) => b.courtId === court.id && b.catalogCourtId === mapped.id)).toBe(true);
    expect(blocks[0].courtExternalRefs).toEqual([ref('res-50')]);
  });
});

// @vitest-environment node
// Slice 3, PR 3a part 2: org venue routes, the tournament venue switch, and courts shared by two tournaments at one
// venue (the tournament view shows another holder's match as in_use with heldBy, and cannot release it).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context';
import { keys } from '../src/data/keys';
import { repairVenueUse } from '../src/workspace/venues';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCourt, expectStatus, generate, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let stranger: TestUser;
let orgId: string;
let otherOrg: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('venue-routes-owner');
  stranger = await h.user('venue-routes-stranger');
  orgId = await h.org(owner);
  otherOrg = await h.org(stranger);
});

afterAll(async () => {
  await h.close();
});

interface VenueView { id: string; name: string; orgId?: string; timezone: string | null; version: number }
interface CourtView { id: string; status: string; venueId: string; heldBy?: { holderName: string } }

const createVenue = async (name: string, org = orgId, actor = owner): Promise<VenueView> =>
  expectStatus(await h.call<VenueView>('POST', `/v1/orgs/${org}/venues`, { token: actor.token, body: { name, timezone: 'America/Chicago' }, headers: cmd() }), 201).body;

const addCourt = async (venueId: string, number: number): Promise<string> =>
  expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${number}`, number }, headers: cmd() }), 201).body.id;

const setVenue = (tournamentId: string, venueId: string) =>
  h.call<VenueView>('PUT', `/v1/tournaments/${tournamentId}/venue`, { token: owner.token, body: { venueId }, headers: cmd() });

describe('org venue routes', () => {
  it('creates, lists, renames and reads a venue with its courts', async () => {
    const venue = await createVenue('North Gym');
    expect(venue).toMatchObject({ orgId, name: 'North Gym', timezone: 'America/Chicago', version: 1 });
    const courtId = await addCourt(venue.id, 1);
    expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venue.id}/courts`, { token: owner.token, body: { name: 'Dup', number: 1 }, headers: cmd() }), 409);

    const renamed = expectStatus(await h.call<VenueView>('PATCH', `/v1/orgs/${orgId}/venues/${venue.id}`, { token: owner.token, body: { name: 'North Gym A', timezone: null }, headers: cmd(1) }), 200).body;
    expect(renamed).toMatchObject({ name: 'North Gym A', timezone: null, version: 2 });
    expect(await h.runtime.deps.table.get(keys.orgVenue(orgId, venue.id), { consistent: true })).toMatchObject({ name: 'North Gym A' });

    const list = expectStatus(await h.call<{ items: VenueView[] }>('GET', `/v1/orgs/${orgId}/venues`, { token: owner.token }), 200).body.items;
    expect(list.map((v) => v.id)).toContain(venue.id);
    const detail = expectStatus(await h.call<{ venue: VenueView; courts: CourtView[] }>('GET', `/v1/orgs/${orgId}/venues/${venue.id}`, { token: owner.token }), 200).body;
    expect(detail.courts).toEqual([expect.objectContaining({ id: courtId, venueId: venue.id, status: 'available' })]);

    expectStatus(await h.call('PATCH', `/v1/orgs/${orgId}/venues/${venue.id}/courts/${courtId}`, { token: owner.token, body: { name: 'Show court' }, headers: cmd(1) }), 200);
    expectStatus(await h.call('DELETE', `/v1/orgs/${orgId}/venues/${venue.id}/courts/${courtId}`, { token: owner.token, headers: cmd() }), 204);
    expect(await h.runtime.deps.repos.courts.list(venue.id)).toEqual([]);
    const audit = await h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.orgLogPartition(orgId) }, ConsistentRead: true });
    expect(audit.filter((e) => e.entityId === courtId).map((e) => e.action).sort()).toEqual(['venue_court_delete', 'venue_court_update']);
  });

  it("keeps another org's venues out of reach", async () => {
    const theirs = await createVenue('Their Hall', otherOrg, stranger);
    expectStatus(await h.call('GET', `/v1/orgs/${otherOrg}/venues/${theirs.id}`, { token: owner.token }), 403);
    // Reached through our own org path, their venue does not exist.
    expectStatus(await h.call('GET', `/v1/orgs/${orgId}/venues/${theirs.id}`, { token: owner.token }), 404);
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await setVenue(t, theirs.id), 404);
  });
});

describe('setTournamentVenue', () => {
  it('moves the tournament to the new venue and its use item with it', async () => {
    const t = (await h.tournament(owner, orgId, { name: 'Spring Open' })).id;
    await createCourt(h, owner, t, 1); // runs transition 3a: venue id = tournament id
    const venue = await createVenue('South Hall');
    const courtId = await addCourt(venue.id, 7);
    expect(expectStatus(await setVenue(t, venue.id), 200).body).toMatchObject({ id: venue.id });
    expect((await h.runtime.deps.repos.tournaments.get(t, { consistent: true }))?.venueId).toBe(venue.id);
    expect(await h.runtime.deps.table.get(keys.venueUse(t, t), { consistent: true })).toBeUndefined();
    expect(await h.runtime.deps.table.get(keys.venueUse(venue.id, t), { consistent: true })).toMatchObject({ holderName: 'Spring Open' });
    const courts = expectStatus(await h.call<{ items: CourtView[] }>('GET', `/v1/tournaments/${t}/courts`, { token: owner.token }), 200).body.items;
    expect(courts.map((c) => c.id)).toEqual([courtId]);
    expectStatus(await setVenue(t, venue.id), 200); // same venue: no-op
  });

  it('refuses while a court of the current venue holds one of its matches', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const courtId = await createCourt(h, owner, t, 1);
    await h.runtime.deps.table.update({
      Key: keys.court(t, courtId),
      UpdateExpression: 'SET currentMatch = :m, #status = :s',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':m': { scope: 'S#c#_', matchId: 'm1', bracketMatchId: '1', tournamentId: t }, ':s': 'in_use' },
    });
    const venue = await createVenue('East Hall');
    const res = expectStatus(await setVenue(t, venue.id), 409);
    expect(res.body).toMatchObject({ code: 'VENUE_IN_USE' });
  });
});

describe('setTournamentVenue with a plan', () => {
  it('refuses while an open match is planned on a court of the current venue', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const courtId = await createCourt(h, owner, t, 1);
    const [match] = playable(await generate(h, owner, await workspace(h, owner, t, 2)));
    const { version } = expectStatus(await h.call<{ version: number }>('GET', `/v1/tournaments/${t}/matches/${match.id}`, { token: owner.token }), 200).body;
    expectStatus(await h.call('PATCH', `/v1/tournaments/${t}/matches/${match.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-10T10:00:00Z', plannedCourtId: courtId }, headers: cmd(version) }), 200);
    const res = expectStatus(await setVenue(t, (await createVenue('Plan Hall')).id), 409);
    expect(res.body).toMatchObject({ code: 'VENUE_HAS_PLAN' });
  });

  it('refuses the switch when a plan lands between its read and its commit, and a plan after the switch', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const courtId = await createCourt(h, owner, t, 1);
    const [match] = playable(await generate(h, owner, await workspace(h, owner, t, 2)));
    const table = h.runtime.deps.table;
    const get = table.get.bind(table);
    let raced = false;
    // A plan committing right after the switch read the use item (what updateMatchSchedule's ADD does).
    table.get = (async (key: Parameters<typeof get>[0], options?: Parameters<typeof get>[1]) => {
      const item = await get(key, options);
      if (!raced && key.SK === keys.venueUse(t, t).SK && key.PK === keys.venueUse(t, t).PK) {
        raced = true;
        await table.update({ Key: keys.venueUse(t, t), UpdateExpression: 'ADD plans :one', ExpressionAttributeValues: { ':one': 1 } });
      }
      return item;
    }) as typeof table.get;
    try {
      expect(expectStatus(await setVenue(t, (await createVenue('Race Hall')).id), 409).body).toMatchObject({ code: 'VENUE_HAS_PLAN' });
    } finally {
      table.get = get;
    }
    expect(raced).toBe(true);

    // Without the use item (the switch committed first), planning a court of that venue is refused.
    await table.delete({ Key: keys.venueUse(t, t) });
    const { version } = expectStatus(await h.call<{ version: number }>('GET', `/v1/tournaments/${t}/matches/${match!.id}`, { token: owner.token }), 200).body;
    const res = await h.call('PATCH', `/v1/tournaments/${t}/matches/${match!.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-10T10:00:00Z', plannedCourtId: courtId }, headers: cmd(version) });
    expect(expectStatus(res, 409).body).toMatchObject({ code: 'VENUE_CHANGED' });
  });

  it("refuses VENUE_HAS_PLAN while the venue's ledger holds an open slot of this tournament, not another's", async () => {
    const t = (await h.tournament(owner, orgId)).id;
    await createCourt(h, owner, t, 1);
    const ws = await workspace(h, owner, t, 2);
    const [match] = playable(await generate(h, owner, ws));
    const slot = (by: string): string => `C1|540|570||${ws.categoryId}||${by}`;
    const ledger = { ...keys.ledger(t, '2026-12-10'), type: 'Ledger', ver: 1, windowsVer: 0, windows: [] };
    const target = await createVenue('Ledger Hall');
    await h.runtime.deps.table.put({ Item: { ...ledger, slots: { [match!.id]: slot(`t:${t}`) } } });
    expect(expectStatus(await setVenue(t, target.id), 409).body).toMatchObject({ code: 'VENUE_HAS_PLAN' });
    await h.runtime.deps.table.put({ Item: { ...ledger, slots: { 'their-match': slot('t:someone-else') } } });
    expectStatus(await setVenue(t, target.id), 200);
  });
});

describe('tournament court routes on a venue the tournament does not have to itself', () => {
  it('refuses court changes at an org venue and points to the venue routes', async () => {
    const venue = await createVenue('Org Hall');
    const courtId = await addCourt(venue.id, 1);
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await setVenue(t, venue.id), 200);
    const calls: [string, string, Record<string, unknown>?][] = [
      ['POST', `/v1/tournaments/${t}/courts`, { name: 'Court 2', number: 2 }],
      ['PATCH', `/v1/tournaments/${t}/courts/${courtId}`, { name: 'Renamed' }],
      ['DELETE', `/v1/tournaments/${t}/courts/${courtId}`],
    ];
    for (const [method, path, body] of calls) {
      const res = expectStatus(await h.call(method, path, { token: owner.token, ...(body ? { body } : {}), headers: cmd() }), 409);
      expect(res.body).toMatchObject({ code: 'VENUE_SHARED' });
      expect(JSON.stringify(res.body)).not.toContain('/orgs/');
    }
    // The event's own organizer (not in the org) and the org's partner key are refused the same way.
    const organizer = await h.user(`venue-routes-organizer-${t}`);
    expectStatus(await h.addMember(owner, t, organizer, 'organizer'), 201);
    const partner = (await h.partnerKey(owner, orgId, 'manage')).token;
    for (const token of [organizer.token, partner]) {
      const res = expectStatus(await h.call('PATCH', `/v1/tournaments/${t}/courts/${courtId}`, { token, body: { name: 'Hijacked' }, headers: cmd() }), 409);
      expect(res.body).toMatchObject({ code: 'VENUE_SHARED' });
    }
    expect(await h.runtime.deps.repos.courts.list(venue.id)).toEqual([expect.objectContaining({ id: courtId, name: 'Court 1' })]);
  });

  it('lets org staff put a court of the tournament\'s org venue into maintenance and back, and no one else', async () => {
    const venue = await createVenue('Maintenance Hall');
    const courtId = await addCourt(venue.id, 1);
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await setVenue(t, venue.id), 200);
    const path = `/v1/tournaments/${t}/courts/${courtId}/maintenance`;
    const organizer = await h.user(`venue-maint-organizer-${t}`);
    expectStatus(await h.addMember(owner, t, organizer, 'organizer'), 201);
    const partner = (await h.partnerKey(owner, orgId, 'manage')).token;
    for (const token of [organizer.token, partner]) {
      const res = expectStatus(await h.call('PUT', path, { token, body: { reason: 'leak' }, headers: cmd() }), 409);
      expect(res.body).toMatchObject({ code: 'VENUE_SHARED' });
      expect(JSON.stringify(res.body)).not.toContain('/orgs/');
    }
    expect(await h.runtime.deps.repos.courts.get(venue.id, courtId)).toMatchObject({ status: 'available' });
    expect(expectStatus(await h.call('PUT', path, { token: owner.token, body: { reason: 'leak' }, headers: cmd() }), 200).body).toMatchObject({ status: 'maintenance' });
    expectStatus(await h.call('DELETE', path, { token: organizer.token, headers: cmd() }), 409);
    expect(expectStatus(await h.call('DELETE', path, { token: owner.token, headers: cmd() }), 200).body).toMatchObject({ status: 'available' });
  });

  it('never reaches a court of an org venue the tournament does not play at', async () => {
    const other = await createVenue('Other Hall');
    const courtId = await addCourt(other.id, 1);
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.call('PUT', `/v1/tournaments/${t}/courts/${courtId}/maintenance`, { token: owner.token, body: {}, headers: cmd() }), 404);
    expect(await h.runtime.deps.repos.courts.get(other.id, courtId)).toMatchObject({ status: 'available' });
  });

  it('refuses court changes when another tournament also uses its own venue', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    await createCourt(h, owner, t, 1);
    await h.runtime.deps.table.put({ Item: { ...keys.venueUse(t, 'OTHER02'), type: 'VenueUse', venueId: t, tournamentId: 'OTHER02', holderName: 'Guest Cup', status: 'active' } });
    const res = expectStatus(await h.call('POST', `/v1/tournaments/${t}/courts`, { token: owner.token, body: { name: 'Court 2', number: 2 }, headers: cmd() }), 409);
    expect(res.body).toMatchObject({ code: 'VENUE_SHARED' });
  });
});

describe('consistency repair', () => {
  it('recreates the venue use item an older migration left out', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const venue = await createVenue('Repair Hall');
    expectStatus(await setVenue(t, venue.id), 200);
    await h.runtime.deps.table.delete({ Key: keys.venueUse(venue.id, t) });
    const check = (repair: boolean) => h.call<{ issues: { code: string; fixed: boolean }[] }>('POST', `/v1/tournaments/${t}/matches/consistency-check${repair ? '?repair=true' : ''}`, { token: owner.token, headers: cmd() });
    expect(expectStatus(await check(false), 200).body.issues).toContainEqual(expect.objectContaining({ code: 'MISSING_VENUE_USE', fixed: false }));
    expect(expectStatus(await check(true), 200).body.issues).toContainEqual(expect.objectContaining({ code: 'MISSING_VENUE_USE', fixed: true }));
    expect(await h.runtime.deps.table.get(keys.venueUse(venue.id, t), { consistent: true })).toMatchObject({ tournamentId: t, status: 'active' });
    expect(expectStatus(await check(false), 200).body.issues.map((i) => i.code)).not.toContain('MISSING_VENUE_USE');
  });

  it('does not recreate the use item of a venue the tournament moved away from during the repair', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const left = await createVenue('Left Hall');
    const joined = await createVenue('Joined Hall');
    expectStatus(await setVenue(t, left.id), 200);
    const stale = (await h.runtime.deps.repos.tournaments.get(t))!;
    await h.runtime.deps.table.delete({ Key: keys.venueUse(left.id, t) });
    expectStatus(await setVenue(t, joined.id), 200);
    // The repair read the tournament before the switch: it must not bring back USE#left/t.
    const ctx = { deps: h.runtime.deps } as unknown as RequestContext;
    expect(await repairVenueUse(ctx, stale, true)).toEqual([expect.objectContaining({ code: 'MISSING_VENUE_USE', fixed: false })]);
    expect(await h.runtime.deps.table.get(keys.venueUse(left.id, t), { consistent: true })).toBeUndefined();
    expect(await h.runtime.deps.table.get(keys.venueUse(joined.id, t), { consistent: true })).toBeDefined();
  });
});

describe('a court shared by two tournaments', () => {
  it("shows the other event's match as in use and refuses to release it", async () => {
    const venue = await createVenue('Shared Arena');
    const courtId = await addCourt(venue.id, 1);
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await setVenue(t, venue.id), 200);
    // The holder is still a draft, and the ref carries a name written when the match was called.
    const other = (await h.tournament(owner, orgId, { name: 'Fall Classic' })).id;
    await h.runtime.deps.table.update({
      Key: keys.court(venue.id, courtId),
      UpdateExpression: 'SET currentMatch = :m, #status = :s',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':m': { scope: 'S#c#_', matchId: 'm9', bracketMatchId: '9', tournamentId: other, holderName: 'Old Name' }, ':s': 'in_use' },
    });
    const read = async () => expectStatus(await h.call<CourtView & { currentMatch?: unknown }>('GET', `/v1/tournaments/${t}/courts/${courtId}`, { token: owner.token }), 200).body;

    const court = await read();
    expect(court).toMatchObject({ status: 'in_use', heldBy: { holderName: 'In use' } });
    expect(court.currentMatch).toBeUndefined();
    // Once published, the holder is named by its current name, never the stale one on the ref.
    expectStatus(await h.call('POST', `/v1/tournaments/${other}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    expect(await read()).toMatchObject({ heldBy: { holderName: 'Fall Classic' } });
    // The other event's on-deck call time and partner refs stay theirs.
    await h.runtime.deps.table.update({
      Key: keys.court(venue.id, courtId),
      UpdateExpression: 'SET onDeck = :d, externalRefs = :r',
      ExpressionAttributeValues: { ':d': { scope: 'S#c#_', matchId: 'm10', bracketMatchId: '10', tournamentId: other, calledAt: '2026-12-01T10:00:00.000Z' }, ':r': [{ system: 'partner', externalId: 'ext-1' }] },
    });
    const board = expectStatus(await h.call<{ courts: { court: CourtView & { externalRefs?: unknown }; calledAt: string | null }[] }>('GET', `/v1/tournaments/${t}/court-board`, { token: owner.token }), 200).body;
    const row = board.courts.find((c) => c.court.id === courtId);
    expect(row).toMatchObject({ calledAt: null, court: { heldBy: { holderName: 'Fall Classic' } } });
    expect(row?.court.externalRefs).toBeUndefined();
    const list = expectStatus(await h.call<{ items: CourtView[] }>('GET', `/v1/tournaments/${t}/courts`, { token: owner.token }), 200).body.items;
    expect(list.find((c) => c.id === courtId)).toMatchObject({ heldBy: { holderName: 'Fall Classic' } });

    const release = expectStatus(await h.call('POST', `/v1/tournaments/${t}/courts/${courtId}/release`, { token: owner.token, headers: cmd() }), 409);
    expect(release.body).toMatchObject({ code: 'COURT_HELD_ELSEWHERE' });
    // The match belongs to the other event, so this tournament may still change venue.
    expectStatus(await setVenue(t, (await createVenue('Overflow Hall')).id), 200);
  });
});

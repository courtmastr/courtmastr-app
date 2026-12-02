// @vitest-environment node
// Spec 06 6b: the organizer drags courts into order; the order is stored as Court.number, 1 to n, in one transaction.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TransactItem } from '../src/data/table';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus } from './support/workspace';

interface Court {
  id: string;
  name: string;
  number: number;
}
let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('court-reorder-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

describe('reorderCourts (tournament courts)', () => {
  let t: string;
  let courts: Court[];

  it('renumbers every court 1 to n in the order given', async () => {
    t = (await h.tournament(owner, orgId, { name: 'Reorder Open' })).id;
    courts = [];
    for (const n of [1, 2, 3]) courts.push(expectStatus(await h.call<Court>('POST', `/v1/tournaments/${t}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n } }), 201).body);
    const order = [courts[2]!.id, courts[0]!.id, courts[1]!.id];
    const result = expectStatus(await h.call<Court[]>('PUT', `/v1/tournaments/${t}/courts/order`, { token: owner.token, body: { courtIds: order } }), 200).body;
    expect(result.map((c) => [c.id, c.number])).toEqual([[order[0], 1], [order[1], 2], [order[2], 3]]);
    const listed = expectStatus(await h.call<{ items: Court[] }>('GET', `/v1/tournaments/${t}/courts`, { token: owner.token }), 200).body.items;
    expect(Object.fromEntries(listed.map((c) => [c.id, c.number]))).toEqual({ [order[0]!]: 1, [order[1]!]: 2, [order[2]!]: 3 });
  });

  it('refuses a list that misses or repeats a court', async () => {
    const missing = await h.call<{ code: string }>('PUT', `/v1/tournaments/${t}/courts/order`, { token: owner.token, body: { courtIds: [courts[0]!.id, courts[1]!.id] } });
    expect(expectStatus(missing, 422).body.code).toBe('ORDER_MISMATCH');
    const repeated = await h.call<{ code: string }>('PUT', `/v1/tournaments/${t}/courts/order`, { token: owner.token, body: { courtIds: [courts[0]!.id, courts[0]!.id, courts[1]!.id] } });
    expectStatus(repeated, 400);
  });

  it('sends a tournament at an org venue to the venue route', async () => {
    const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Shared Hall' }, headers: cmd() }), 201).body.id;
    const other = (await h.tournament(owner, orgId, { name: 'Venue Open' })).id;
    expectStatus(await h.call('PUT', `/v1/tournaments/${other}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
    const refused = await h.call<{ code: string }>('PUT', `/v1/tournaments/${other}/courts/order`, { token: owner.token, body: { courtIds: ['x'] } });
    expect(expectStatus(refused, 409).body.code).toBe('VENUE_SHARED');
  });
});

describe('reorderVenueCourts (org venue courts)', () => {
  it('renumbers the venue courts in the order given', async () => {
    const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'North Gym' }, headers: cmd() }), 201).body.id;
    for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
    const before = expectStatus(await h.call<{ courts: Court[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200).body.courts.sort((a, b) => a.number - b.number);
    const order = [before[1]!.id, before[0]!.id];
    const result = expectStatus(await h.call<Court[]>('PUT', `/v1/orgs/${orgId}/venues/${venueId}/courts/order`, { token: owner.token, body: { courtIds: order } }), 200).body;
    expect(result.map((c) => [c.id, c.number])).toEqual([[order[0], 1], [order[1], 2]]);
    const after = expectStatus(await h.call<{ courts: Court[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200).body.courts;
    expect(Object.fromEntries(after.map((c) => [c.id, c.number]))).toEqual({ [order[0]!]: 1, [order[1]!]: 2 });
  });
});

describe('a court added while reordering', () => {
  it('refuses the reorder (409 COURTS_CHANGED) instead of leaving a duplicate number', async () => {
    const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Race Hall' }, headers: cmd() }), 201).body.id;
    for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
    const before = expectStatus(await h.call<{ courts: Court[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200).body.courts.sort((a, b) => a.number - b.number);

    // Between the reorder's read and its write, another organizer adds Court 3.
    const table = h.runtime.deps.table;
    const transactWrite = table.transactWrite.bind(table);
    let added = false;
    table.transactWrite = async (items: readonly TransactItem[]): Promise<void> => {
      if (!added && items.some((i) => 'ConditionCheck' in i)) {
        added = true;
        await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: 'Court 3', number: 3 }, headers: cmd() });
      }
      await transactWrite(items);
    };
    try {
      const refused = await h.call<{ code: string }>('PUT', `/v1/orgs/${orgId}/venues/${venueId}/courts/order`, { token: owner.token, body: { courtIds: [before[1]!.id, before[0]!.id] } });
      expect(added).toBe(true);
      expect(expectStatus(refused, 409).body.code).toBe('COURTS_CHANGED');
    } finally {
      table.transactWrite = transactWrite;
    }
    const after = expectStatus(await h.call<{ courts: Court[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200).body.courts;
    expect(after.map((c) => c.number).sort()).toEqual([1, 2, 3]);
  });
});

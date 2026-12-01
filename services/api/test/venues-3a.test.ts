// @vitest-environment node
// Slice 3, PR 3a: transition 3a gives each existing tournament its own venue and moves its courts there with every
// attribute kept; a second run is a no-op; a floor write racing the move makes it retry on fresh data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import type { Item } from '../src/data/table';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { createCourt, expectStatus } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('venue-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const legacyCourt = (t: string, id: string, extra: Record<string, unknown> = {}): Item => ({
  ...keys.legacyCourt(t, id),
  type: 'Court',
  id,
  tournamentId: t,
  name: `Court ${id}`,
  number: Number(id.replace(/\D/g, '')) || 1,
  status: 'available',
  ver: 3,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra,
});

const listCourts = async (t: string) =>
  expectStatus(await h.call<{ items: { id: string; status: string; currentMatch?: unknown }[] }>('GET', `/v1/tournaments/${t}/courts`, { token: owner.token }), 200).body.items;

describe('transition 3a', () => {
  it('moves more courts than one transaction holds, in batches', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const table = h.runtime.deps.table;
    for (let i = 1; i <= 50; i += 1) await table.put({ Item: legacyCourt(t, `c${i}`, { number: i }) });
    await listCourts(t);
    expect(await h.runtime.deps.repos.courts.list(t)).toHaveLength(50);
    expect(await table.get(keys.legacyCourt(t, 'c50'), { consistent: true })).toBeUndefined();
    expect(await table.get(keys.transition(t, '3a'), { consistent: true })).toMatchObject({ movedCourts: 50 });
  });

  it('moves legacy courts to a venue named after the location, keeping ids and live state', async () => {
    const t = (await h.tournament(owner, orgId, { location: 'Grove Sports Hall', timezone: 'America/Chicago' })).id;
    const table = h.runtime.deps.table;
    const live = { currentMatch: { scope: 'S#c#_', matchId: 'm1', bracketMatchId: '7' }, status: 'in_use', ver: 9 };
    await table.put({ Item: legacyCourt(t, 'c1', live) });
    await table.put({ Item: legacyCourt(t, 'c2') });

    const courts = await listCourts(t);
    expect(courts.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(courts[0]).toMatchObject({ status: 'in_use' });

    expect(await table.get(keys.legacyCourt(t, 'c1'), { consistent: true })).toBeUndefined();
    expect(await table.get(keys.court(t, 'c1'), { consistent: true })).toMatchObject({ venueId: t, ver: 9, currentMatch: live.currentMatch });
    expect(await table.get(keys.venue(t), { consistent: true })).toMatchObject({ type: 'Venue', orgId, name: 'Grove Sports Hall', timezone: 'America/Chicago' });
    expect(await table.get(keys.orgVenue(orgId, t), { consistent: true })).toMatchObject({ venueId: t, name: 'Grove Sports Hall' });
    expect(await table.get(keys.venueUse(t, t), { consistent: true })).toMatchObject({ tournamentId: t, status: 'active' });
    expect(await table.get(keys.transition(t, '3a'), { consistent: true })).toMatchObject({ movedCourts: 2 });
    expect((await h.runtime.deps.repos.tournaments.get(t, { consistent: true }))?.venueId).toBe(t);
  });

  it('runs once: a second read changes nothing, and a tournament without location is named after itself', async () => {
    const t = (await h.tournament(owner, orgId, { name: 'Winter Open' })).id;
    await listCourts(t);
    const marker = await h.runtime.deps.table.get(keys.transition(t, '3a'), { consistent: true });
    expect(await h.runtime.deps.repos.venues.get(t)).toMatchObject({ name: 'Winter Open venue', ver: 1 });
    await listCourts(t);
    expect(await h.runtime.deps.table.get(keys.transition(t, '3a'), { consistent: true })).toEqual(marker);
  });

  it('new courts are created under the venue', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const courtId = await createCourt(h, owner, t, 1);
    expect(await h.runtime.deps.table.get(keys.court(t, courtId), { consistent: true })).toMatchObject({ venueId: t, tournamentId: t });
    expect(await h.runtime.deps.table.get(keys.legacyCourt(t, courtId), { consistent: true })).toBeUndefined();
  });

  it('a court write racing the move loses the first attempt and the retry copies the newer court', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const table = h.runtime.deps.table;
    await table.put({ Item: legacyCourt(t, 'c1') });
    const queryAll = table.queryAll.bind(table);
    let raced = false;
    table.queryAll = async (input) => {
      const items = await queryAll(input);
      if (!raced && String(input.ExpressionAttributeValues?.[':pk']) === `TOURN#${t}` && input.ExpressionAttributeValues?.[':prefix'] === 'COURT#') {
        raced = true;
        await table.put({ Item: legacyCourt(t, 'c1', { ver: 4, name: 'Renamed' }) });
      }
      return items;
    };
    try {
      const courts = await listCourts(t);
      expect(courts.map((c) => c.id)).toEqual(['c1']);
    } finally {
      table.queryAll = queryAll;
    }
    expect(raced).toBe(true);
    expect(await table.get(keys.court(t, 'c1'), { consistent: true })).toMatchObject({ ver: 4, name: 'Renamed' });
    expect(await table.get(keys.legacyCourt(t, 'c1'), { consistent: true })).toBeUndefined();
  });
});

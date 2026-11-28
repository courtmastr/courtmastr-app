// @vitest-environment node
// E5 categories, courts, levels (non-bracket parts) and seeds through the HTTP shim.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCategory, createCourt, expectStatus, generate, playable, workspace, type BracketView } from './support/workspace';

let h: Harness;
let owner: TestUser;
let checkin: TestUser;
let tournamentId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('cc-owner');
  checkin = await h.user('cc-checkin');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  expectStatus(await h.addMember(owner, tournamentId, checkin, 'checkin'), 201);
});

afterAll(async () => {
  await h.close();
});

const base = (): string => `/v1/tournaments/${tournamentId}`;

describe('categories', () => {
  it('updates allow-listed fields with If-Match and freezes the bracket shape once a bracket exists', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const path = `${base()}/categories/${ws.categoryId}`;
    const renamed = await h.call<Record<string, unknown>>('PATCH', path, { token: owner.token, body: { name: 'Renamed', format: 'round_robin' }, headers: { 'if-match': '"1"' } });
    expect(expectStatus(renamed, 200).body).toMatchObject({ name: 'Renamed', format: 'round_robin', version: 2 });
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { name: 'Stale' }, headers: { 'if-match': '"1"' } }), 412);
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { stageId: 'forged' } }), 400);
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { minParticipants: 9, maxParticipants: 4 } }), 422);
    await generate(h, owner, ws);
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { format: 'single_elimination' } }), 409);
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { name: 'Still fine' } }), 200);
  });

  it('keeps the category type (singles/doubles) apart from the item type on create, read and update', async () => {
    const categoryId = await createCategory(h, owner, tournamentId, { type: 'doubles' });
    const path = `${base()}/categories/${categoryId}`;
    expect(expectStatus(await h.call<Record<string, unknown>>('GET', path, { token: owner.token }), 200).body.type).toBe('doubles');
    const listed = await h.call<{ items: { id: string; type: string }[] }>('GET', `${base()}/categories`, { token: owner.token });
    expect(listed.body.items.find((c) => c.id === categoryId)?.type).toBe('doubles');
    expect(expectStatus(await h.call<Record<string, unknown>>('PATCH', path, { token: owner.token, body: { type: 'mixed_doubles' } }), 200).body.type).toBe('mixed_doubles');
    expect(expectStatus(await h.call<Record<string, unknown>>('GET', path, { token: owner.token }), 200).body.type).toBe('mixed_doubles');
    const item = (await h.scanTable()).find((i) => i.SK === `CAT#${categoryId}`);
    expect(item).toMatchObject({ type: 'Category', categoryType: 'mixed_doubles' });
  });

  it('opens and closes the check-in window (check-in staff may do it)', async () => {
    const categoryId = await createCategory(h, owner, tournamentId);
    const path = `${base()}/categories/${categoryId}/check-in-window`;
    const opened = await h.call<Record<string, unknown>>('PUT', path, { token: checkin.token, body: { open: true } });
    expect(expectStatus(opened, 200).body.checkInOpen).toBe(true);
    const closed = await h.call<Record<string, unknown>>('PUT', path, { token: owner.token, body: { open: false } });
    expect(expectStatus(closed, 200).body).toMatchObject({ checkInOpen: false });
    expect(closed.body.checkInClosedAt).toBeTypeOf('string');
  });

  it('deletes the bracket, the category and its registrations', async () => {
    const ws = await workspace(h, owner, tournamentId, 4);
    await generate(h, owner, ws);
    expectStatus(await h.call('DELETE', `${base()}/categories/${ws.categoryId}`, { token: owner.token, headers: cmd() }), 204);
    expectStatus(await h.call('GET', `${base()}/categories/${ws.categoryId}`, { token: owner.token }), 404);
    const items = await h.scanTable();
    expect(items.filter((i) => i.PK === `TOURN#${tournamentId}` && ws.registrationIds.some((r) => String(i.SK).includes(r)))).toEqual([]);
    expect(items.filter((i) => i.PK === `TOURN#${tournamentId}#BRKT` && i.categoryId === ws.categoryId && i.type === 'MatchState')).toEqual([]);
    expectStatus(await h.call('DELETE', `${base()}/categories/${ws.categoryId}`, { token: owner.token, headers: cmd() }), 404);
    const audit = items.find((i) => i.type === 'AuditEntry' && i.action === 'category_delete' && i.entityId === ws.categoryId);
    expect(audit).toBeDefined();
  });
});

describe('seeds', () => {
  it('sets unique seeds before the bracket and refuses afterwards', async () => {
    const ws = await workspace(h, owner, tournamentId, 3);
    const path = `${base()}/categories/${ws.categoryId}/seeds`;
    const [a, b, c] = ws.registrationIds;
    const set = await h.call<{ id: string; seed: number | null }[]>('PUT', path, { token: owner.token, body: { seeds: [{ registrationId: a, seed: 1 }, { registrationId: b, seed: 2 }] } });
    expect(expectStatus(set, 200).body.map((r) => r.seed)).toEqual([1, 2]);
    expectStatus(await h.call('PUT', path, { token: owner.token, body: { seeds: [{ registrationId: c, seed: 1 }] } }), 422);
    expectStatus(await h.call('PUT', path, { token: owner.token, body: { seeds: [{ registrationId: 'elsewhere', seed: 5 }] } }), 422);
    const swap = await h.call<{ id: string; seed: number | null }[]>('PUT', path, { token: owner.token, body: { seeds: [{ registrationId: a, seed: 2 }, { registrationId: b, seed: null }] } });
    expect(expectStatus(swap, 200).body.map((r) => r.seed ?? null)).toEqual([2, null]);
    await generate(h, owner, ws);
    expectStatus(await h.call('PUT', path, { token: owner.token, body: { seeds: [{ registrationId: c, seed: 3 }] } }), 409);
  });
});

describe('courts', () => {
  it('renames, renumbers (unique), enters and leaves maintenance and deletes an idle court', async () => {
    const courtId = await createCourt(h, owner, tournamentId, 11);
    await createCourt(h, owner, tournamentId, 12);
    const path = `${base()}/courts/${courtId}`;
    expect(expectStatus(await h.call<Record<string, unknown>>('PATCH', path, { token: owner.token, body: { name: 'Centre' } }), 200).body.name).toBe('Centre');
    expectStatus(await h.call('PATCH', path, { token: owner.token, body: { number: 12 } }), 409);
    const maintenance = await h.call<Record<string, unknown>>('PUT', `${path}/maintenance`, { token: owner.token, body: { reason: 'wet floor' } });
    expect(expectStatus(maintenance, 200).body).toMatchObject({ status: 'maintenance', maintenanceReason: 'wet floor' });
    const back = await h.call<Record<string, unknown>>('DELETE', `${path}/maintenance`, { token: owner.token });
    expect(expectStatus(back, 200).body).toMatchObject({ status: 'available', maintenanceReason: null });
    expectStatus(await h.call('DELETE', `${path}/maintenance`, { token: owner.token }), 200);
    expectStatus(await h.call('DELETE', path, { token: owner.token }), 204);
    expectStatus(await h.call('GET', path, { token: owner.token }), 404);
  });

  it('refuses maintenance and delete while a match is on the court and lists the court matches', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const bracket = await generate(h, owner, ws);
    const courtId = await createCourt(h, owner, tournamentId, 21);
    const match = bracket.matches[0];
    expectStatus(await h.call('PUT', `${base()}/matches/${match.id}/court-assignment`, { token: owner.token, body: { courtId }, headers: cmd(match.version) }), 200);
    expectStatus(await h.call('PUT', `${base()}/courts/${courtId}/maintenance`, { token: owner.token, body: {} }), 409);
    expectStatus(await h.call('DELETE', `${base()}/courts/${courtId}`, { token: owner.token }), 409);
    const listed = await h.call<{ items: { id: string }[] }>('GET', `${base()}/courts/${courtId}/matches`, { token: owner.token });
    expect(expectStatus(listed, 200).body.items.map((m) => m.id)).toEqual([match.id]);
    expectStatus(await h.call('GET', `${base()}/courts/no-court/matches`, { token: owner.token }), 404);
  });
});

describe('levels', () => {
  it('reads the level config and assignments and overrides one until the level bracket exists', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    await generate(h, owner, ws, { poolGroupCount: 2 });
    const bracketPath = `${base()}/categories/${ws.categoryId}/bracket`;
    for (let guard = 0; guard < 20; guard += 1) {
      const bracket = expectStatus(await h.call<BracketView>('GET', bracketPath, { token: owner.token }), 200).body;
      const open = playable(bracket);
      if (open.length === 0) break;
      for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1', 5), 200);
    }
    const levelsPath = `${base()}/categories/${ws.categoryId}/levels`;
    expectStatus(await h.call('GET', `${base()}/categories/${ws.categoryId}/level-config`, { token: owner.token }), 404);
    const plan = await h.call<{ levels: { id: string; name: string }[] }>('POST', levelsPath, {
      token: owner.token,
      body: { mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] },
      headers: cmd(),
    });
    expectStatus(plan, 200);
    const config = await h.call<Record<string, unknown>>('GET', `${base()}/categories/${ws.categoryId}/level-config`, { token: checkin.token });
    expect(expectStatus(config, 200).body).toMatchObject({ mode: 'global_bands', levelCount: 2, levelNames: ['Gold', 'Silver'] });
    const [gold, silver] = plan.body.levels;
    const assignments = await h.call<{ items: { registrationId: string; levelId: string }[] }>('GET', `${base()}/categories/${ws.categoryId}/level-assignments?levelId=${gold.id}`, {
      token: owner.token,
    });
    const goldItems = expectStatus(assignments, 200).body.items;
    expect(goldItems).toHaveLength(4);
    const moved = goldItems[0].registrationId;
    const override = await h.call<Record<string, unknown>>('PUT', `${base()}/categories/${ws.categoryId}/level-assignments/${moved}`, {
      token: owner.token,
      body: { levelId: silver.id, levelSeed: 1 },
    });
    expect(expectStatus(override, 200).body).toMatchObject({ levelId: silver.id, levelName: 'Silver', overridden: true, levelSeed: 1 });
    expectStatus(await h.call('PUT', `${base()}/categories/${ws.categoryId}/level-assignments/${moved}`, { token: owner.token, body: { levelId: 'no-level' } }), 404);
    expectStatus(await h.call('POST', `${levelsPath}/${silver.id}/bracket`, { token: owner.token, body: {}, headers: cmd() }), 201);
    expectStatus(await h.call('PUT', `${base()}/categories/${ws.categoryId}/level-assignments/${moved}`, { token: owner.token, body: { levelId: gold.id } }), 409);
  });
});

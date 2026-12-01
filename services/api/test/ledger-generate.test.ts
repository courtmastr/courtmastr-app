// @vitest-environment node
// Spec 03 PR 3b-3: venue-day preview and generate. Preview writes nothing; generate plans drafts through the ledger,
// keeps locked slots, respects court windows (own windows only on a managed court), plans a knockout final after its
// feeders plus rest, leaves matches another day plans alone, and a bracket flush keeps the plan claim.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bracketKeys } from '../src/data/bracket/scope';
import { loadMatchState } from '../src/matches/support';
import { loadLedger, PLAN_CLAIM_ATTRIBUTE } from '../src/schedule/ledger-store';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('ledger-generate-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const DAY = '2026-12-05';
const at = (hhmm: string): string => `${DAY}T${hhmm}:00.000Z`; // the venue runs on UTC

interface Assignment { matchId: string; courtId: string; startAt: string; endAt: string }
interface Preview { basedOnVersion: number; assignments: Assignment[]; unscheduled: { matchId: string; reason: string }[] }
interface View { version: number; slots: (Assignment & { locked: boolean })[] }
interface Generated { venueDay: View; unscheduled: { matchId: string; reason: string }[] }

let cup = 0;
const setup = async (): Promise<{ t: string; venueId: string; courts: string[]; categoryId: string; matches: string[]; all: string[] }> => {
  const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Gen Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  cup += 1;
  const t = (await h.tournament(owner, orgId, { name: `Gen Cup ${cup}` })).id;
  expectStatus(await h.call('PUT', `/v1/tournaments/${t}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  const courts = expectStatus(await h.call<{ courts: { id: string; number: number }[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200)
    .body.courts.sort((a, b) => a.number - b.number)
    .map((c) => c.id);
  const ws = await workspace(h, owner, t, 4);
  const bracket = await generate(h, owner, ws);
  return { t, venueId, courts, categoryId: ws.categoryId, matches: playable(bracket).map((m) => m.id), all: bracket.matches.map((m) => m.id) };
};

const base = (t: string): string => `/v1/tournaments/${t}/venue-days/${DAY}`;
const run = (categoryId: string, extra: Record<string, unknown> = {}) => ({ categoryIds: [categoryId], mode: 'sequential', startAt: at('09:00'), matchDurationMinutes: 30, minRestMinutes: 15, bufferMinutes: 0, ...extra });

describe('previewVenueDaySchedule', () => {
  it('plans every match without writing, the final after both semis plus rest', async () => {
    const { t, venueId, categoryId, matches, all } = await setup();
    const res = expectStatus(await h.call<Preview>('POST', `${base(t)}/schedule/preview`, { token: owner.token, body: run(categoryId), headers: cmd() }), 200);
    expect(res.body.basedOnVersion).toBe(0);
    expect(res.headers.get('etag')).toBe('"0"');
    const byId = new Map(res.body.assignments.map((a) => [a.matchId, a]));
    expect(matches.every((m) => byId.has(m))).toBe(true);
    const final = all.find((m) => !matches.includes(m))!;
    const semiEnd = Math.max(...matches.map((m) => Date.parse(byId.get(m)!.endAt)));
    expect(Date.parse(byId.get(final)!.startAt)).toBeGreaterThanOrEqual(semiEnd + 15 * 60_000);
    expect((await loadLedger(h.runtime.deps.table, venueId, DAY)).exists).toBe(false);
    expect((await getMatch(h, owner, t, matches[0]!)).plannedStartAt ?? null).toBeNull();
  });

  it('uses a managed court only inside the tournament window', async () => {
    const { t, venueId, courts, categoryId } = await setup();
    // Court 1: ours 10:00-11:00. Court 2: an external club all morning, so not ours at all.
    const own = expectStatus(await h.call<View>('POST', `${base(t)}/windows`, { token: owner.token, body: { courtId: courts[0], startAt: at('10:00'), endAt: at('11:00') }, headers: cmd(0) }), 200);
    expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/days/${DAY}/windows`, {
      token: owner.token,
      body: { courtId: courts[1], startAt: at('08:00'), endAt: at('12:00'), holder: { kind: 'external', name: 'Club' } },
      headers: cmd(own.body.version),
    }), 200);
    const res = expectStatus(await h.call<Preview>('POST', `${base(t)}/schedule/preview`, { token: owner.token, body: run(categoryId), headers: cmd() }), 200);
    expect(res.body.assignments.length).toBeGreaterThan(0);
    for (const a of res.body.assignments) {
      expect(a.courtId).toBe(courts[0]);
      expect(Date.parse(a.startAt)).toBeGreaterThanOrEqual(Date.parse(at('10:00')));
      expect(Date.parse(a.endAt)).toBeLessThanOrEqual(Date.parse(at('11:00')));
    }
  });
});

describe('generateVenueDaySchedule', () => {
  it('needs the version, writes drafts and plan copies, keeps a locked slot and replays by key', async () => {
    const { t, courts, categoryId, matches } = await setup();
    const url = `${base(t)}/schedule/generate`;
    expectStatus(await h.call('POST', url, { token: owner.token, body: run(categoryId), headers: cmd() }), 428);
    const key = uuid();
    const first = expectStatus(await h.call<Generated>('POST', url, { token: owner.token, body: run(categoryId), headers: cmd(0, key) }), 200);
    expect(first.body.venueDay.version).toBe(1);
    expect(first.body.venueDay.slots.map((s) => s.matchId)).toEqual(expect.arrayContaining(matches));
    expect(await getMatch(h, owner, t, matches[0]!)).toMatchObject({ scheduleStatus: 'draft' });
    const replay = expectStatus(await h.call<Generated>('POST', url, { token: owner.token, body: run(categoryId), headers: cmd(0, key) }), 200);
    expect(replay.body.venueDay.version).toBe(1);

    // Lock one semi where it is, then regenerate in the afternoon on court 2: the lock holds, the rest move.
    const locked = first.body.venueDay.slots.find((s) => s.matchId === matches[0])!;
    expectStatus(await h.call('POST', `${base(t)}/schedule/locks`, { token: owner.token, body: { matchIds: [matches[0]], locked: true }, headers: cmd(1) }), 200);
    const again = expectStatus(await h.call<Generated>('POST', url, { token: owner.token, body: run(categoryId, { startAt: at('14:00'), courtIds: [courts[1]] }), headers: cmd(2) }), 200);
    expect(again.body.venueDay.slots.find((s) => s.matchId === matches[0])).toMatchObject({ courtId: locked.courtId, startAt: locked.startAt, locked: true });
    const other = again.body.venueDay.slots.find((s) => s.matchId === matches[1])!;
    expect(other.courtId).toBe(courts[1]);
    expect(Date.parse(other.startAt)).toBeGreaterThanOrEqual(Date.parse(at('14:00')));
  });

  it('leaves a match planned on another day where it is', async () => {
    const { t, courts, categoryId, matches } = await setup();
    const other = `/v1/tournaments/${t}/venue-days/2026-12-06`;
    expectStatus(await h.call('PUT', `${other}/schedule/slots/${matches[0]}`, { token: owner.token, body: { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' }, headers: cmd(0) }), 200);
    const res = expectStatus(await h.call<Generated>('POST', `${base(t)}/schedule/generate`, { token: owner.token, body: run(categoryId), headers: cmd(0) }), 200);
    expect(res.body.unscheduled).toContainEqual(expect.objectContaining({ matchId: matches[0], reason: 'PLANNED_ON_OTHER_DAY' }));
    expect(res.body.venueDay.slots.map((s) => s.matchId)).not.toContain(matches[0]);
  });

  it('keeps the plan claim when a result rewrites the planned final', async () => {
    const { t, categoryId, matches, all } = await setup();
    expectStatus(await h.call('POST', `${base(t)}/schedule/generate`, { token: owner.token, body: run(categoryId), headers: cmd(0) }), 200);
    const final = all.find((m) => !matches.includes(m))!;
    const table = h.runtime.deps.table;
    const ms = await loadMatchState(table, t, final);
    const key = bracketKeys.matchState(t, ms.scope, ms.bracketMatchId);
    const claim = (await table.get(key, { consistent: true }))?.[PLAN_CLAIM_ATTRIBUTE];
    expect(claim).toMatch(new RegExp(`^${DAY}@`));
    expectStatus(await completeWith(h, owner, t, await getMatch(h, owner, t, matches[0]!)), 200);
    const after = await table.get(key, { consistent: true });
    expect(after?.participant1Id ?? after?.participant2Id).toBeTruthy();
    expect(after?.[PLAN_CLAIM_ATTRIBUTE]).toBe(claim);
  });
});

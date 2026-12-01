// @vitest-environment node
// Spec 03 PR 3b-4 part 1: the floor honours venue-day court windows. Assigning or calling onto a court another holder
// has now answers OUTSIDE_WINDOW with the holder and when it frees up; the tournament's own window and a court with no
// window today are fine. Another holder is named only by the venue-day policy, and when its window ends only to organizers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

interface Problem {
  readonly code: string;
  readonly detail?: string;
  readonly blockers?: { code: string; soft: boolean; courtId?: string | null; nextFreeAt?: string | null }[];
}

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('floor-windows-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const today = (): string => h.clock.now().toISOString().slice(0, 10);
const window = (courtId: string, from: string, to: string) => ({ courtId, startAt: `${today()}T${from}:00.000Z`, endAt: `${today()}T${to}:00.000Z` });

const setup = async (): Promise<{ t: string; venueId: string; courts: string[]; matches: string[] }> => {
  const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Window Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  for (const n of [1, 2, 3]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  const t = (await h.tournament(owner, orgId, { timezone: 'UTC', settings: { minRestTimeMinutes: 0 } })).id;
  expectStatus(await h.call('PUT', `/v1/tournaments/${t}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  const courts = expectStatus(await h.call<{ courts: { id: string; number: number }[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200)
    .body.courts.sort((a, b) => a.number - b.number)
    .map((c) => c.id);
  const ws = await workspace(h, owner, t, 8);
  const matches = playable(await generate(h, owner, ws)).filter((m) => m.round === 1).map((m) => m.id);
  return { t, venueId, courts, matches };
};

// Window commands take the ledger version as If-Match (0 before the day's first write).
const book = (t: string, body: Record<string, unknown>, version = 0, day = today()) => h.call('POST', `/v1/tournaments/${t}/venue-days/${day}/windows`, { token: owner.token, body, headers: cmd(version) });
const assign = async (t: string, matchId: string, courtId: string) =>
  h.call<Problem>('PUT', `/v1/tournaments/${t}/matches/${matchId}/court-assignment`, { token: owner.token, body: { courtId }, headers: cmd((await getMatch(h, owner, t, matchId)).version) });

describe('floor and venue-day court windows', () => {
  it('refuses a court another holder has now, and allows its own window and an unmanaged court', async () => {
    const { t, venueId, courts, matches } = await setup();
    const [c1, c2, c3] = courts;
    expectStatus(await book(t, window(c1, '00:00', '23:59')), 200);
    expectStatus(
      await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/days/${today()}/windows`, { token: owner.token, body: { ...window(c2, '00:00', '23:59'), holder: { kind: 'external', name: 'Smash Club' } }, headers: cmd(1) }),
      200,
    );

    const refused = await assign(t, matches[0], c2);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('OUTSIDE_WINDOW');
    expect(refused.body.blockers?.[0]).toMatchObject({ code: 'OUTSIDE_WINDOW', soft: false, courtId: c2, nextFreeAt: `${today()}T23:59:00.000Z` });
    // An outside group is never named (holderNamer); the organizer still learns when the court frees up.
    expect(refused.body.detail).not.toContain('Smash Club');
    expect(refused.body.detail).toContain('in use by another event');
    // A scorekeeper is refused the same way but is not told when another holder's window ends.
    const scorer = await h.user(`floor-windows-scorer-${t}`);
    expectStatus(await h.addMember(owner, t, scorer, 'scorekeeper'), 201);
    const scorerTry = await h.call<Problem>('PUT', `/v1/tournaments/${t}/matches/${matches[0]}/court-assignment`, { token: scorer.token, body: { courtId: c2 }, headers: cmd((await getMatch(h, owner, t, matches[0])).version) });
    expect(scorerTry.body.code).toBe('OUTSIDE_WINDOW');
    expect(scorerTry.body.blockers?.[0]?.nextFreeAt).toBeNull();
    expect(scorerTry.body.detail).not.toMatch(/until/);
    const called = await h.call<Problem>('POST', `/v1/tournaments/${t}/courts/${c2}/call`, { token: owner.token, body: { matchId: matches[0] }, headers: cmd((await getMatch(h, owner, t, matches[0])).version) });
    expect(called.body.code).toBe('OUTSIDE_WINDOW');

    expectStatus(await assign(t, matches[0], c1), 200);
    expectStatus(await assign(t, matches[1], c3), 200);
  });

  it('manages a court only on the days it has windows, and only inside the own window', async () => {
    const { t, courts, matches } = await setup();
    const tomorrow = new Date(Date.parse(`${today()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expectStatus(await book(t, { courtId: courts[0], startAt: `${tomorrow}T09:00:00.000Z`, endAt: `${tomorrow}T12:00:00.000Z` }, 0, tomorrow), 200);
    expectStatus(await assign(t, matches[0], courts[0]), 200);
    // An own window today that does not cover now: the court is managed and the tournament does not hold it now.
    const early = h.clock.now().getUTCHours() >= 1;
    expectStatus(await book(t, early ? window(courts[1], '00:00', '00:30') : window(courts[1], '23:00', '23:30')), 200);
    expect((await assign(t, matches[1], courts[1])).body.code).toBe('OUTSIDE_WINDOW');
  });
});

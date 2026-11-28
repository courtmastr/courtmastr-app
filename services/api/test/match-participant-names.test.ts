// @vitest-environment node
// Issue #241: the match reads a scorer uses carry participant display names, so a volunteer PIN session (which may
// not list registrations or players, SEC-08) can still show who is playing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { createCourt, expectStatus, generate, playable, workspace, type MatchView } from './support/workspace';

interface NamedMatch extends MatchView {
  readonly participant1Name?: string | null;
  readonly participant2Name?: string | null;
}

let h: Harness;
let owner: TestUser;
let volunteerToken: string;
let tournamentId: string;
let categoryId: string;
let courtId: string;
let first: MatchView;
let expected: Map<string, string>;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('names-owner');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId)).id;
  await h.setPin(owner, tournamentId, 'scorekeeper', '593817');
  volunteerToken = await h.volunteer(tournamentId, 'scorekeeper', '593817');
  const ws = await workspace(h, owner, tournamentId, 4, { seeded: true });
  categoryId = ws.categoryId;
  // workspace() registers players "P1 Test" .. "P4 Test" in order.
  expected = new Map(ws.registrationIds.map((registrationId, index) => [registrationId, `P${index + 1} Test`]));
  const bracket = await generate(h, owner, ws);
  first = playable(bracket)[0];
  courtId = await createCourt(h, owner, tournamentId, 1);
});

afterAll(async () => {
  await h.close();
});

const expectNames = (match: NamedMatch | undefined): void => {
  expect(match).toBeDefined();
  const m = match as NamedMatch;
  expect(m.participant1Id).toBeTruthy();
  expect(m.participant2Id).toBeTruthy();
  expect(m.participant1Name).toBe(expected.get(m.participant1Id as string));
  expect(m.participant2Name).toBe(expected.get(m.participant2Id as string));
};

describe('match reads carry participant display names', () => {
  it.each([['volunteer scorekeeper'], ['organizer']])('%s: listMatches, listCategoryMatches and getMatch', async (who) => {
    const token = who === 'organizer' ? owner.token : volunteerToken;
    const base = `/v1/tournaments/${tournamentId}`;

    const all = expectStatus(await h.call<{ items: NamedMatch[] }>('GET', `${base}/matches`, { token }), 200).body.items;
    expectNames(all.find((m) => m.id === first.id));
    // A slot nobody has reached yet has no name.
    const final = all.find((m) => m.round === 2) as NamedMatch;
    expect(final.participant1Id).toBeNull();
    expect(final.participant1Name).toBeNull();

    const inCategory = expectStatus(await h.call<{ items: NamedMatch[] }>('GET', `${base}/categories/${categoryId}/matches`, { token }), 200).body.items;
    expectNames(inCategory.find((m) => m.id === first.id));

    const one = expectStatus(await h.call<NamedMatch>('GET', `${base}/matches/${first.id}`, { token }), 200).body;
    expectNames(one);

    // Display names only: no contact fields ride along.
    expect(JSON.stringify([all, inCategory, one])).not.toMatch(/email|phone/i);
  });

  it('listCourtMatches carries the names for a volunteer', async () => {
    const base = `/v1/tournaments/${tournamentId}`;
    const current = expectStatus(await h.call<NamedMatch>('GET', `${base}/matches/${first.id}`, { token: owner.token }), 200).body;
    expectStatus(
      await h.call('PUT', `${base}/matches/${first.id}/court-assignment`, {
        token: owner.token,
        body: { courtId },
        headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${current.version}"` },
      }),
      200,
    );
    const onCourt = expectStatus(await h.call<{ items: NamedMatch[] }>('GET', `${base}/courts/${courtId}/matches`, { token: volunteerToken }), 200).body.items;
    expectNames(onCourt.find((m) => m.id === first.id));
  });

  it('getBracket carries the names on its matches (the bracket page loads no registrations)', async () => {
    const bracket = expectStatus(await h.call<{ matches: NamedMatch[] }>('GET', `/v1/tournaments/${tournamentId}/categories/${categoryId}/bracket`, { token: owner.token }), 200).body;
    expectNames(bracket.matches.find((m) => m.id === first.id));
    expect(JSON.stringify(bracket)).not.toMatch(/email|phone/i);
  });

  it('a volunteer still cannot list registrations or players', async () => {
    const base = `/v1/tournaments/${tournamentId}`;
    expect((await h.call('GET', `${base}/registrations`, { token: volunteerToken })).status).toBe(401);
    expect((await h.call('GET', `${base}/players`, { token: volunteerToken })).status).toBe(401);
  });
});

// @vitest-environment node
// Issue 299 (UX2-23, PD-6): a volunteer signs in on the mobile PIN screen with the 6-character tournament code (any
// case, hyphen optional) or the slug, plus the PIN. An unknown code answers exactly like a wrong PIN (SEC-05).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';

let h: Harness;
let owner: TestUser;
let tournament: { id: string; slug: string };
let joinCode: string;
const PIN = '482915';

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('join-owner');
  const orgId = await h.org(owner);
  const t = await h.tournament(owner, orgId);
  tournament = { id: t.id, slug: String(t.slug) };
  await h.setPin(owner, t.id, 'scorekeeper', PIN);
  const access = await h.call<{ joinCode: string | null }>('GET', `/v1/tournaments/${t.id}/volunteer-access`, { token: owner.token });
  expect(access.status).toBe(200);
  joinCode = String(access.body.joinCode);
});

afterAll(async () => {
  await h.close();
});

// A new address per call keeps the per-IP failure limits (SEC-05) out of the way.
let ipCounter = 0;
const signIn = (reference: string, pin = PIN): ReturnType<Harness['exchangePin']> => h.exchangePin({ tournamentId: reference, role: 'scorekeeper', pin, ip: `198.51.100.${(ipCounter += 1)}` });

describe('tournament join code on the volunteer PIN screen (issue 299)', () => {
  it('gives every tournament a stable 6-character code without look-alike characters', async () => {
    expect(joinCode).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    const again = await h.call<{ joinCode: string }>('GET', `/v1/tournaments/${tournament.id}/volunteer-access`, { token: owner.token });
    expect(again.body.joinCode).toBe(joinCode);
  });

  it.each([
    ['the code as shown', () => `${joinCode.slice(0, 3)}-${joinCode.slice(3)}`],
    ['the code in lower case without the hyphen', () => joinCode.toLowerCase()],
    ['the slug', () => tournament.slug],
    ['the internal ID', () => tournament.id],
  ])('signs in with %s and the PIN', async (_label, reference) => {
    const res = await signIn(reference());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const session = await h.call<{ tournamentId: string }>('GET', '/v1/volunteer-sessions/current', { token: (res.body as { sessionToken: string }).sessionToken });
    expect(session.body.tournamentId).toBe(tournament.id);
  });

  it('answers an unknown code exactly like a wrong PIN', async () => {
    const unknown = await signIn(joinCode === 'ZZZZZZ' ? 'YYYYYY' : 'ZZZZZZ');
    const wrongPin = await signIn(joinCode, '000000');
    expect(unknown.status).toBe(401);
    expect(wrongPin.status).toBe(401);
    expect((unknown.body as { code?: string }).code).toBe('INVALID_PIN');
    expect((wrongPin.body as { code?: string }).code).toBe('INVALID_PIN');
  });
});

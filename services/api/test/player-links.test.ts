// @vitest-environment node
// UI round 2 items 2, 15 and 23: roster entries link to the account by verified email (no UI step) or by a player
// code from the desk; a signed-in player reads their own entries and checks in without the venue QR while the
// tournament allows it; volunteers sign in with the short join code or the slug instead of the internal ID.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeShortCode, SHORT_CODE_ALPHABET } from '../src/workspace/short-codes';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus } from './support/workspace';

interface Problem {
  readonly code: string;
}

interface MyCheckIn {
  readonly tournament: { id: string; name: string };
  readonly selfCheckInEnabled: boolean;
  readonly entries: { registrationId: string; categoryName: string; partnerName: string | null; checkInOpen: boolean; checkedIn: boolean; checkedInAt: string | null; partnerPresent?: boolean }[];
}

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('pl-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const base = (t: string): string => `/v1/tournaments/${t}`;
const emailOf = (user: TestUser): string => `${user.sub}@example.test`;

const setup = async (settings: Record<string, unknown> = {}): Promise<{ t: string; singles: string; doubles: string }> => {
  const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, ...settings } })).id;
  const category = async (name: string, type: string): Promise<string> =>
    expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/categories`, { token: owner.token, body: { name, type, gender: 'open', ageGroup: 'open', format: 'single_elimination' } }), 201).body.id;
  return { t, singles: await category("Men's Singles", 'singles'), doubles: await category('Mixed Doubles', 'mixed_doubles') };
};

const rosterPlayer = async (t: string, firstName: string, email?: string): Promise<string> =>
  expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/players`, { token: owner.token, body: { firstName, lastName: 'Novak', ...(email ? { email } : {}) } }), 201).body.id;

const register = async (t: string, categoryId: string, playerId: string, partnerPlayerId?: string): Promise<string> =>
  expectStatus(
    await h.call<{ id: string }>('POST', `${base(t)}/registrations`, {
      token: owner.token,
      body: { categoryId, participantType: partnerPlayerId ? 'team' : 'player', playerId, ...(partnerPlayerId ? { partnerPlayerId } : {}), status: 'approved' },
    }),
    201,
  ).body.id;

const myCheckIn = async (user: TestUser, t: string): Promise<MyCheckIn> => expectStatus(await h.call<MyCheckIn>('GET', `/v1/me/check-in?tournamentId=${t}`, { token: user.token }), 200).body;

describe('automatic link by verified email (PD-2)', () => {
  it('links the organizer-entered roster entry on the next read, and never a foreign one', async () => {
    const liam = await h.user('pl-liam');
    const { t, singles } = await setup();
    const playerId = await rosterPlayer(t, 'Liam', emailOf(liam));
    const regId = await register(t, singles, playerId);

    // Signing in (GET /me) links the global player and the roster entry; My registrations then lists the entry.
    const me = expectStatus(await h.call<{ playerId: string | null }>('GET', '/v1/me', { token: liam.token }), 200).body;
    expect(me.playerId).toEqual(expect.any(String));
    const regs = expectStatus(await h.call<{ items: { id: string }[] }>('GET', '/v1/me/registrations', { token: liam.token }), 200).body.items;
    expect(regs.map((r) => r.id)).toContain(regId);

    // An entry added later with the same email links on the next read too.
    const { t: t2, singles: singles2 } = await setup();
    const regId2 = await register(t2, singles2, await rosterPlayer(t2, 'Liam', emailOf(liam)));
    const later = await myCheckIn(liam, t2);
    expect(later.entries.map((e) => e.registrationId)).toEqual([regId2]);

    // Another account sees nothing of it.
    const other = await h.user('pl-other');
    expect((await myCheckIn(other, t)).entries).toEqual([]);
    expect((await h.call<{ items: unknown[] }>('GET', '/v1/me/registrations', { token: other.token })).body.items).toEqual([]);
  });
});

describe('partner presence on My check-in (spec 07 7b ruling)', () => {
  it('shows only whether the partner in that entry is present: doubles yes or no, singles omits it, no one else', async () => {
    const mia = await h.user('pl-mia');
    const ola = await h.user('pl-ola');
    const { t, singles, doubles } = await setup();
    const miaP = await rosterPlayer(t, 'Mia', emailOf(mia));
    const noah = await rosterPlayer(t, 'Noah');
    const olaP = await rosterPlayer(t, 'Ola', emailOf(ola));
    const ivo = await rosterPlayer(t, 'Ivo');
    const miaSingles = await register(t, singles, miaP);
    const miaDoubles = await register(t, doubles, miaP, noah);
    const olaDoubles = await register(t, doubles, olaP, ivo);
    const present = async (playerId: string): Promise<void> => {
      expectStatus(await h.call('PUT', `${base(t)}/players/${playerId}/attendance`, { token: owner.token, headers: cmd(), body: { disposition: 'present' } }), 200);
    };
    const entry = (c: MyCheckIn, id: string) => c.entries.find((e) => e.registrationId === id);

    // Nobody present: the doubles entry says the partner is not here; the singles entry has no such field.
    let mine = await myCheckIn(mia, t);
    expect(entry(mine, miaDoubles)?.partnerPresent).toBe(false);
    expect(entry(mine, miaSingles)).not.toHaveProperty('partnerPresent');

    // Someone else's partner arriving changes nothing for Mia; Ola sees her own partner.
    await present(ivo);
    mine = await myCheckIn(mia, t);
    expect(mine.entries.map((e) => e.registrationId).sort()).toEqual([miaDoubles, miaSingles].sort());
    expect(entry(mine, miaDoubles)?.partnerPresent).toBe(false);
    expect(entry(await myCheckIn(ola, t), olaDoubles)?.partnerPresent).toBe(true);

    // Mia's partner arrives: true, and still nothing beyond present or not (no disposition or time of the partner).
    await present(noah);
    mine = await myCheckIn(mia, t);
    const d = entry(mine, miaDoubles);
    expect(d?.partnerPresent).toBe(true);
    expect(d?.checkedIn).toBe(false);
    expect(Object.keys(d ?? {}).filter((k) => k.toLowerCase().includes('partner')).sort()).toEqual(['partnerName', 'partnerPresent']);
  });
});

describe('player code fallback (PD-2)', () => {
  it('creates one stable code per roster entry and links it once', async () => {
    const { t, singles } = await setup();
    const playerId = await rosterPlayer(t, 'Ada', 'club-entered-different@example.test');
    const regId = await register(t, singles, playerId);
    const url = `${base(t)}/players/${playerId}/link-code`;
    const first = expectStatus(await h.call<{ code: string; displayCode: string }>('POST', url, { token: owner.token }), 200).body;
    expect(first.code).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(first.displayCode).toBe(`${first.code.slice(0, 4)}-${first.code.slice(4)}`);
    expect(expectStatus(await h.call<{ code: string }>('POST', url, { token: owner.token }), 200).body.code).toBe(first.code);

    const ada = await h.user('pl-ada');
    const stranger = await h.user('pl-stranger');
    expect((await h.call('POST', url, { token: stranger.token })).status).toBe(403);
    expect((await h.call<Problem>('POST', `${base(t)}/players/no-such-player/link-code`, { token: owner.token })).body.code).toBe('PLAYER_NOT_FOUND');

    const redeem = (user: TestUser, code: string) => h.call<Record<string, unknown> & Problem>('POST', '/v1/me/player-links', { token: user.token, body: { code } });
    expect((await redeem(ada, 'ABCD-EFGH')).body.code).toBe('PLAYER_CODE_NOT_FOUND');
    // Case, spaces and the hyphen do not matter.
    const linked = expectStatus(await redeem(ada, first.displayCode.toLowerCase()), 200).body;
    expect(linked).toMatchObject({ tournamentId: t, playerId, playerName: 'Ada Novak' });
    expectStatus(await redeem(ada, first.code), 200);
    expect((await redeem(stranger, first.code)).body.code).toBe('PLAYER_ALREADY_LINKED');
    expect((await myCheckIn(ada, t)).entries.map((e) => e.registrationId)).toEqual([regId]);
  });
});

describe('player self check-in without the venue QR (PD-4)', () => {
  it('checks in only the caller while the setting is on and check-in is open; needs the QR when it is off', async () => {
    const chloe = await h.user('pl-chloe');
    const daniel = await h.user('pl-daniel');
    const { t, doubles } = await setup();
    const regId = await register(t, doubles, await rosterPlayer(t, 'Chloe', emailOf(chloe)), await rosterPlayer(t, 'Daniel', emailOf(daniel)));

    const before = await myCheckIn(chloe, t);
    expect(before).toMatchObject({ selfCheckInEnabled: true, tournament: { id: t } });
    expect(before.entries).toEqual([expect.objectContaining({ registrationId: regId, categoryName: 'Mixed Doubles', partnerName: 'Daniel Novak', checkInOpen: false, checkedIn: false })]);

    const selfCheckIn = (user: TestUser) => h.call<Record<string, unknown> & Problem>('POST', `${base(t)}/registrations/${regId}/self-check-in`, { token: user.token, body: {}, headers: cmd() });
    expect((await selfCheckIn(chloe)).body.code).toBe('CHECK_IN_CLOSED');
    expectStatus(await h.call('PUT', `${base(t)}/categories/${doubles}/check-in-window`, { token: owner.token, body: { open: true } }), 200);
    const done = expectStatus(await selfCheckIn(chloe), 200).body;
    expect(done).toMatchObject({ checkedIn: false, participants: [{ participantKey: 'player', present: true }, { participantKey: 'partner', present: false }] });
    const after = await myCheckIn(chloe, t);
    expect(after.entries[0]).toMatchObject({ checkedIn: true, checkedInAt: expect.any(String) });
    expect((await myCheckIn(daniel, t)).entries[0]).toMatchObject({ checkedIn: false });

    expectStatus(await h.call('PATCH', `${base(t)}/settings`, { token: owner.token, body: { allowSelfCheckIn: false } }), 200);
    expect((await myCheckIn(daniel, t)).selfCheckInEnabled).toBe(false);
    expect((await selfCheckIn(daniel)).body.code).toBe('VENUE_CODE_REQUIRED');
  });
});

describe('tournament join code on the PIN screen (PD-6)', () => {
  it('shows a stable 6-character code and accepts it, the slug and the ID; unknown codes fail like a wrong PIN', async () => {
    const created = await h.tournament(owner, orgId);
    const t = created.id;
    const access = expectStatus(await h.call<{ joinCode: string }>('GET', `${base(t)}/volunteer-access`, { token: owner.token }), 200).body;
    expect(access.joinCode).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(expectStatus(await h.call<{ joinCode: string }>('GET', `${base(t)}/volunteer-access`, { token: owner.token }), 200).body.joinCode).toBe(access.joinCode);
    await h.setPin(owner, t, 'scorekeeper', '482913');

    const typed = `${access.joinCode.slice(0, 3)}-${access.joinCode.slice(3)}`.toLowerCase();
    for (const [i, reference] of [typed, String(created.slug), t].entries()) {
      const res = await h.exchangePin({ tournamentId: reference, role: 'scorekeeper', pin: '482913', ip: `198.51.100.${30 + i}` });
      expect(expectStatus(res, 201).body).toMatchObject({ tournamentId: t });
    }
    const unknown = await h.exchangePin({ tournamentId: 'ZZZ-ZZZ', role: 'scorekeeper', pin: '482913', ip: '198.51.100.40' });
    expect(unknown.status).toBe(401);
    expect((unknown.body as unknown as Problem).code).toBe('INVALID_PIN');
  });

  it('normalizes typed codes and never uses look-alike characters', () => {
    expect(SHORT_CODE_ALPHABET).not.toMatch(/[01OIL]/);
    expect(normalizeShortCode(' sgp-4k7 ', 6)).toBe('SGP4K7');
    expect(normalizeShortCode('SGP-4K0', 6)).toBeNull();
    expect(normalizeShortCode('SGP4K', 6)).toBeNull();
  });
});

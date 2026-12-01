// @vitest-environment node
// Mobile MVP endpoints through the HTTP shim: My matches (queue rank and start estimate), push devices, alert
// preferences, the venue check-in code with player self check-in (`self` + venue QR), the court scorer link and the
// public app-link resolve.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { MAX_DEVICES } from '../src/workspace/devices';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

interface Problem {
  readonly code: string;
}

interface MyMatch {
  readonly match: MatchView & { participant1Name?: string | null; participant2Name?: string | null; categoryName?: string | null; courtName?: string | null };
  readonly tournament: { id: string; name: string; slug: string; status: string };
  readonly registrationId: string;
  readonly side: 1 | 2;
  readonly opponentName: string | null;
  readonly queuePosition: number | null;
  readonly estimatedStartAt: string | null;
}

interface AppLink {
  readonly kind: string;
  readonly code: string;
  readonly url: string;
  readonly tournamentId: string;
  readonly courtId: string | null;
  readonly expiresAt: string;
}

let h: Harness;
let owner: TestUser;
let player: TestUser;
let partner: TestUser;
let stranger: TestUser;
let scorekeeper: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('mob-owner');
  player = await h.user('mob-player');
  partner = await h.user('mob-partner');
  stranger = await h.user('mob-stranger');
  scorekeeper = await h.user('mob-scorekeeper');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const base = (t: string): string => `/v1/tournaments/${t}`;

/** A tournament open for registration (My matches upcoming reads registration and active tournaments only). */
const openTournament = async (settings: Record<string, unknown> = {}): Promise<string> => {
  const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, ...settings } })).id;
  expectStatus(await h.call('POST', `${base(t)}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  return t;
};

/** Links the registration's player to `user` the way createTournamentPlayer does (roster userId + USER#u/TPLAYER). */
const link = async (t: string, registrationId: string, user: TestUser, slot: 'playerId' | 'partnerPlayerId' = 'playerId'): Promise<string> => {
  const reg = expectStatus(await h.call<Record<string, string>>('GET', `${base(t)}/registrations/${registrationId}`, { token: owner.token }), 200).body;
  const playerId = reg[slot] as string;
  await h.runtime.deps.table.update({ Key: keys.player(t, playerId), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': user.id } });
  await h.runtime.deps.table.put({ Item: { ...keys.userTournamentPlayer(user.id, t, playerId), type: 'UserTournamentPlayer', userId: user.id, tournamentId: t, playerId, linkedAt: h.clock.now().toISOString() } });
  return playerId;
};

const myMatches = async (user: TestUser, query = ''): Promise<MyMatch[]> =>
  expectStatus(await h.call<{ items: MyMatch[] }>('GET', `/v1/me/matches${query}`, { token: user.token }), 200).body.items;

describe('GET /me/matches', () => {
  it('lists the caller’s upcoming matches with names, side, queue rank and a start estimate', async () => {
    const t = await openTournament({ matchDurationMinutes: 20 });
    const ws = await workspace(h, owner, t, 8, { seeded: true });
    const bracket = await generate(h, owner, ws);
    const firstRound = bracket.matches.filter((m) => m.round === 1);
    expect(firstRound).toHaveLength(4);
    // The caller plays the third first-round match, on side 2.
    const mine = firstRound[2] as MatchView;
    await link(t, mine.participant2Id as string, player);

    const [row, ...rest] = await myMatches(player);
    expect(rest).toHaveLength(0);
    expect(row.match.id).toBe(mine.id);
    expect(row.side).toBe(2);
    expect(row.registrationId).toBe(mine.participant2Id);
    expect(row.opponentName).toBe(row.match.participant1Name);
    expect(typeof row.opponentName).toBe('string');
    expect(row.match.categoryName).toEqual(expect.any(String));
    expect(row.tournament).toMatchObject({ id: t, status: 'registration' });
    // Four queued first-round matches, no courts yet: rank 3 on the one assumed court waits 2.5 average matches.
    expect(row.queuePosition).toBe(3);
    const now = h.clock.now().getTime();
    expect(Date.parse(row.estimatedStartAt as string) - now).toBeGreaterThanOrEqual(50 * 60_000);
    expect(Date.parse(row.estimatedStartAt as string) - now).toBeLessThan(51 * 60_000);

    // Four free courts: every queued match can start now.
    const courtIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) courtIds.push(await createCourt(h, owner, t, i));
    const [withCourts] = await myMatches(player, `?tournamentId=${t}`);
    expect(Math.abs(Date.parse(withCourts.estimatedStartAt as string) - h.clock.now().getTime())).toBeLessThan(5_000);

    // Called to Court 2 (on deck, spec 02): the player's row names the court to report to.
    const held = await getMatch(h, owner, t, mine.id);
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/courts/${courtIds[1]}/call`, { token: owner.token, body: { matchId: mine.id }, headers: cmd(held.version) }), 200);
    const [called] = await myMatches(player, `?tournamentId=${t}`);
    expect(called.match).toMatchObject({ calledCourtId: courtIds[1], calledCourtName: 'Court 2' });

    // Other users see nothing; other tournaments filter it out.
    expect(await myMatches(stranger)).toHaveLength(0);
    expect(await myMatches(player, '?tournamentId=no-such-tournament')).toHaveLength(0);
  });

  it('moves a finished match from upcoming to completed, and lists both under all', async () => {
    const t = await openTournament();
    const ws = await workspace(h, owner, t, 2);
    const [final] = (await generate(h, owner, ws)).matches;
    await link(t, final.participant1Id as string, partner);
    expect((await myMatches(partner, `?tournamentId=${t}`)).map((m) => m.match.id)).toEqual([final.id]);

    expectStatus(await completeWith(h, owner, t, final), 200);
    expect(await myMatches(partner, `?tournamentId=${t}`)).toHaveLength(0);
    const [done] = await myMatches(partner, `?status=completed&tournamentId=${t}`);
    expect(done).toMatchObject({ side: 1, queuePosition: null, estimatedStartAt: null });
    expect(done.match.status).toBe('completed');
    expect((await myMatches(partner, `?status=all&tournamentId=${t}`)).map((m) => m.match.id)).toEqual([final.id]);
    expect(await myMatches(partner, `?status=live&tournamentId=${t}`)).toHaveLength(0);
  });

  it('rejects an unknown status and an anonymous caller', async () => {
    expect((await h.call('GET', '/v1/me/matches?status=soon', { token: player.token })).status).toBe(400);
    expect((await h.call('GET', '/v1/me/matches')).status).toBe(401);
  });
});

describe('PUT/DELETE /me/devices/{deviceId}', () => {
  it('creates, refreshes (keeping the endpoint for the same token), never returns the token, and deletes', async () => {
    const created = expectStatus(await h.call<Record<string, unknown>>('PUT', '/v1/me/devices/install-1', { token: player.token, body: { platform: 'ios', pushToken: 'a1b2c3d4e5f6', apnsSandbox: true, appVersion: '1.0.0', locale: 'es-US' } }), 201).body;
    expect(created).toMatchObject({ deviceId: 'install-1', platform: 'ios', apnsSandbox: true, appVersion: '1.0.0', locale: 'es-US' });
    expect(JSON.stringify(created)).not.toContain('a1b2c3d4e5f6');
    const key = keys.device(player.id, 'install-1');
    await h.runtime.deps.table.update({ Key: key, UpdateExpression: 'SET endpointArn = :a', ExpressionAttributeValues: { ':a': 'arn:aws:sns:us-east-1:0:endpoint/APNS/x/1' } });

    expectStatus(await h.call('PUT', '/v1/me/devices/install-1', { token: player.token, body: { platform: 'ios', pushToken: 'a1b2c3d4e5f6', apnsSandbox: true } }), 200);
    expect((await h.runtime.deps.table.get(key))?.endpointArn).toBe('arn:aws:sns:us-east-1:0:endpoint/APNS/x/1');
    expectStatus(await h.call('PUT', '/v1/me/devices/install-1', { token: player.token, body: { platform: 'ios', pushToken: 'ffff0000ffff', apnsSandbox: true } }), 200);
    const rotated = await h.runtime.deps.table.get(key);
    expect(rotated?.endpointArn).toBeUndefined();
    expect(rotated?.pushToken).toBe('ffff0000ffff');

    expectStatus(await h.call('DELETE', '/v1/me/devices/install-1', { token: player.token }), 204);
    expect(await h.runtime.deps.table.get(key)).toBeUndefined();
    expectStatus(await h.call('DELETE', '/v1/me/devices/install-1', { token: player.token }), 204);
  });

  it(`keeps at most ${MAX_DEVICES} devices, dropping the least recently refreshed`, async () => {
    const user = await h.user('mob-many-devices');
    for (let i = 0; i <= MAX_DEVICES; i += 1) {
      h.clock.advance(1000);
      expectStatus(await h.call('PUT', `/v1/me/devices/d${i}`, { token: user.token, body: { platform: 'android', pushToken: `fcm-token-${i}-abcdef` } }), 201);
    }
    const items = await h.runtime.deps.table.queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :p)', ExpressionAttributeValues: { ':pk': `USER#${user.id}`, ':p': 'DEVICE#' } });
    expect(items).toHaveLength(MAX_DEVICES);
    expect(items.map((d) => d.deviceId)).not.toContain('d0');
  });

  it('validates the body (closed schema, token shape, platform)', async () => {
    const put = (body: unknown) => h.call('PUT', '/v1/me/devices/install-2', { token: player.token, body });
    expect((await put({ platform: 'windows', pushToken: 'abcdefgh' })).status).toBe(400);
    expect((await put({ platform: 'ios', pushToken: 'short' })).status).toBe(400);
    expect((await put({ platform: 'ios', pushToken: 'abcdefgh', userId: stranger.id })).status).toBe(400);
  });
});

describe('/me/notification-preferences', () => {
  it('starts with every alert on and merges updates', async () => {
    const user = await h.user('mob-prefs');
    const initial = expectStatus(await h.call<Record<string, unknown>>('GET', '/v1/me/notification-preferences', { token: user.token }), 200).body;
    expect(initial).toMatchObject({ push: true, updatedAt: null });
    expect(Object.values(initial.types as Record<string, boolean>).every(Boolean)).toBe(true);

    const muted = expectStatus(await h.call<{ push: boolean; types: Record<string, boolean> }>('PATCH', '/v1/me/notification-preferences', { token: user.token, body: { types: { announcement: false, match_next_up: false } } }), 200).body;
    expect(muted.types).toMatchObject({ announcement: false, match_next_up: false, match_ready: true });
    const off = expectStatus(await h.call<{ push: boolean; types: Record<string, boolean> }>('PATCH', '/v1/me/notification-preferences', { token: user.token, body: { push: false } }), 200).body;
    expect(off).toMatchObject({ push: false, types: { announcement: false, match_ready: true } });
    expect((await h.call('PATCH', '/v1/me/notification-preferences', { token: user.token, body: {} })).status).toBe(400);
    expect((await h.call('PATCH', '/v1/me/notification-preferences', { token: user.token, body: { types: { spam: true } } })).status).toBe(400);
  });
});

describe('venue check-in code and player self check-in', () => {
  it('checks in only the caller’s own player, with a current venue code, while check-in is open', async () => {
    const t = await openTournament();
    const categoryRes = await h.call<{ id: string }>('POST', `${base(t)}/categories`, {
      token: owner.token,
      body: { name: 'Doubles', type: 'doubles', gender: 'open', ageGroup: 'open', format: 'single_elimination' },
    });
    const categoryId = expectStatus(categoryRes, 201).body.id;
    const p1 = expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/players`, { token: owner.token, body: { firstName: 'Ana', lastName: 'Test' } }), 201).body.id;
    const p2 = expectStatus(await h.call<{ id: string }>('POST', `${base(t)}/players`, { token: owner.token, body: { firstName: 'Bea', lastName: 'Test' } }), 201).body.id;
    const regId = expectStatus(
      await h.call<{ id: string }>('POST', `${base(t)}/registrations`, { token: owner.token, body: { categoryId, participantType: 'team', playerId: p1, partnerPlayerId: p2, teamName: 'Ana and Bea', status: 'approved' } }),
      201,
    ).body.id;
    await link(t, regId, player, 'playerId');
    await link(t, regId, partner, 'partnerPlayerId');

    const code = expectStatus(await h.call<AppLink>('POST', `${base(t)}/venue-check-in-codes`, { token: owner.token, body: { validHours: 6 } }), 201).body;
    expect(code).toMatchObject({ kind: 'venue_check_in', tournamentId: t, courtId: null });
    expect(code.url).toBe(`https://localhost:3002/l/${code.code}`);
    expect(Math.abs(Date.parse(code.expiresAt) - h.clock.now().getTime() - 6 * 3600_000)).toBeLessThan(5_000);
    expect((await h.call<Problem>('POST', `${base(t)}/venue-check-in-codes`, { token: owner.token, body: { validHours: 100 } })).body.code).toBe('VALID_HOURS_TOO_LONG');
    expect((await h.call('POST', `${base(t)}/venue-check-in-codes`, { token: player.token, body: {} })).status).toBe(403);

    const selfCheckIn = (user: TestUser, venueCode: string) => h.call<Record<string, unknown> & Problem>('POST', `${base(t)}/registrations/${regId}/self-check-in`, { token: user.token, body: { venueCode }, headers: cmd() });
    expect((await selfCheckIn(player, code.code)).body.code).toBe('CHECK_IN_CLOSED');
    expectStatus(await h.call('PUT', `${base(t)}/categories/${categoryId}/check-in-window`, { token: owner.token, body: { open: true } }), 200);

    // A stranger is not a player of the entry; a tampered or foreign code is refused.
    expect((await selfCheckIn(stranger, code.code)).status).toBe(403);
    const [prefix, payload, signature] = code.code.split('.');
    const tampered = `${prefix}.${payload}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
    expect((await selfCheckIn(player, tampered)).body.code).toBe('VENUE_CODE_INVALID');
    const otherT = await openTournament();
    const foreign = expectStatus(await h.call<AppLink>('POST', `${base(otherT)}/venue-check-in-codes`, { token: owner.token }), 201).body.code;
    expect((await selfCheckIn(player, foreign)).body.code).toBe('VENUE_CODE_INVALID');

    const first = expectStatus(await selfCheckIn(player, code.code), 200).body;
    expect(first).toMatchObject({ registrationId: regId, checkedIn: false, participants: [{ participantKey: 'player', present: true }, { participantKey: 'partner', present: false }] });
    const both = expectStatus(await selfCheckIn(partner, code.code), 200).body;
    expect(both).toMatchObject({ checkedIn: true });
    const registration = expectStatus(await h.call<Record<string, unknown>>('GET', `${base(t)}/registrations/${regId}`, { token: owner.token }), 200).body;
    expect(registration).toMatchObject({ status: 'checked_in', checkInSource: 'self' });

    // The code expires.
    h.clock.advance(6 * 3600_000 + 1);
    expect((await selfCheckIn(player, code.code)).body.code).toBe('VENUE_CODE_INVALID');
  });
});

describe('court scorer link and the public resolve', () => {
  it('signs a court link for organizers and resolves any code to public names only', async () => {
    const t = await openTournament();
    expectStatus(await h.addMember(owner, t, scorekeeper, 'scorekeeper'), 201);
    const courtId = await createCourt(h, owner, t, 7);
    expect((await h.call('POST', `${base(t)}/courts/${courtId}/scorer-links`, { token: scorekeeper.token, body: {} })).status).toBe(403);
    expect((await h.call<Problem>('POST', `${base(t)}/courts/no-court/scorer-links`, { token: owner.token, body: {} })).body.code).toBe('COURT_NOT_FOUND');
    const link = expectStatus(await h.call<AppLink>('POST', `${base(t)}/courts/${courtId}/scorer-links`, { token: owner.token }), 201).body;
    expect(link).toMatchObject({ kind: 'court_scorer', tournamentId: t, courtId });
    expect(Math.abs(Date.parse(link.expiresAt) - h.clock.now().getTime() - 24 * 3600_000)).toBeLessThan(5_000);

    const resolve = (code: string) => h.call<Record<string, unknown> & Problem>('POST', '/v1/public/app-link-resolutions', { body: { code } });
    const resolved = expectStatus(await resolve(link.code), 200).body;
    expect(resolved).toEqual({ kind: 'court_scorer', tournamentId: t, slug: expect.any(String), tournamentName: expect.any(String), courtId, courtName: 'Court 7', expiresAt: link.expiresAt });
    const venue = expectStatus(await h.call<AppLink>('POST', `${base(t)}/venue-check-in-codes`, { token: owner.token }), 201).body;
    expect(expectStatus(await resolve(venue.code), 200).body).toMatchObject({ kind: 'venue_check_in', courtId: null, courtName: null });

    expect((await resolve(`${link.code.slice(0, -2)}xx`)).body.code).toBe('LINK_INVALID');
    expect((await resolve('not-a-code')).status).toBe(400);
    expectStatus(await h.call('DELETE', `${base(t)}/courts/${courtId}`, { token: owner.token }), 204);
    expect((await resolve(link.code)).body.code).toBe('LINK_INVALID');
  });
});

// Keeps getMatch imported for readers following the queue examples in e6.
void getMatch;

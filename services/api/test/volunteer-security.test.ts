// @vitest-environment node
// Volunteer access security requirements through the local HTTP shim:
// - SEC-04: the session token is never stored, never logged and never returned by any read.
// - SEC-05: PINs are 6-8 digits; failed exchanges lock out per IP+tournament (5), per IP (10) and per tournament
//   role (20, which also locks the role, alerts organizers and is audited) in each 15-minute window.
// - SEC-06: a scorekeeper (member or volunteer) of tournament A cannot act on tournament B.
// - SEC-08: a kiosk token is accepted only on the kiosk routes and its own session routes.
// Unimplemented operations answer 501 only after authentication and authorization, so a 501 (or a handler's own
// 200/404) means "allowed".
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PIN_FAILURE_WINDOW_SECONDS } from '../src/volunteer/sessions';
import { startHarness, type Harness, type TestUser } from './support/harness';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('vs-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const codeOf = (body: unknown): string | undefined => (body as { code?: string } | undefined)?.code;

/** Moves the clock to just after the start of a fresh 15-minute failure window. */
const freshWindow = (): void => {
  const nowSeconds = Math.floor(h.clock.now().getTime() / 1000);
  h.clock.advance(PIN_FAILURE_WINDOW_SECONDS - (nowSeconds % PIN_FAILURE_WINDOW_SECONDS) + 1);
};

const newTournament = async (pins: { scorekeeper?: string; checkin?: string } = {}): Promise<string> => {
  const t = await h.tournament(owner, orgId);
  if (pins.scorekeeper) await h.setPin(owner, t.id, 'scorekeeper', pins.scorekeeper);
  if (pins.checkin) await h.setPin(owner, t.id, 'checkin', pins.checkin);
  return t.id;
};

describe('SEC-04: the volunteer session token is never stored or returned by a read', () => {
  it('leaves no trace of the token or the PIN in the table, the logs or any read', async () => {
    const pin = '730418';
    const tournamentId = await newTournament({ scorekeeper: pin });
    const issued = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin });
    expect(issued.status).toBe(201);
    const token = (issued.body as { sessionToken: string }).sessionToken;
    const signature = token.split('~')[2];
    expect(signature.length).toBeGreaterThan(20);
    const refreshed = await h.call<{ sessionToken: string }>('POST', '/v1/volunteer-sessions/current/refresh', { token });
    const secrets = [token, signature, refreshed.body.sessionToken, refreshed.body.sessionToken.split('~')[2]];

    const items = await h.scanTable();
    const dump = JSON.stringify(items);
    for (const secret of secrets) expect(dump).not.toContain(secret);
    expect(dump).not.toContain(pin);

    // The session item holds the id, revision and timestamps only.
    const sessions = items.filter((i) => i.type === 'VolunteerSession' && i.PK === `TOURN#${tournamentId}`);
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) {
      expect(Object.keys(session).some((k) => /token|signature|pin$/i.test(k))).toBe(false);
    }
    // The secret item holds a salted scrypt hash, never the PIN or a mask.
    const secret = items.find((i) => i.PK === `TOURN#${tournamentId}` && i.SK === 'PRIVATE#VOL#scorekeeper');
    expect(String(secret?.pinHash)).toMatch(/^scrypt\$/);
    expect(Object.keys(secret ?? {}).some((k) => /mask|plain|cipher/i.test(k))).toBe(false);

    const reads = [
      await h.call('GET', '/v1/volunteer-sessions/current', { token }),
      await h.call('GET', `/v1/tournaments/${tournamentId}/volunteer-access`, { token: owner.token }),
      await h.call('GET', `/v1/tournaments/${tournamentId}`, { token: owner.token }),
      await h.call('GET', `/v1/tournaments/${tournamentId}/members`, { token: owner.token }),
      await h.call('GET', '/v1/me', { token: owner.token }),
    ];
    for (const read of reads) {
      expect(read.status).toBe(200);
      const text = JSON.stringify(read.body);
      for (const s of secrets) expect(text).not.toContain(s);
      expect(text).not.toContain(pin);
      expect(text).not.toMatch(/scrypt|pinHash/);
    }

    const logs = JSON.stringify(h.logger.entries);
    for (const s of secrets) expect(logs).not.toContain(s);
    expect(logs).not.toContain(pin);
  });

  it('rejects a token whose payload was edited (another tournament, role, mode or revision)', async () => {
    const tournamentId = await newTournament({ scorekeeper: '591736', checkin: '264907' });
    const other = await newTournament({ scorekeeper: '591736' });
    const token = await h.volunteer(tournamentId, 'checkin', '264907');
    const [prefix, payload, sig] = token.split('~');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>;
    for (const edit of [{ t: other }, { r: 'scorekeeper' }, { m: 'kiosk' }, { rev: 99 }, { exp: Number(claims.exp) + 86_400_000 }]) {
      const forged = `${prefix}~${Buffer.from(JSON.stringify({ ...claims, ...edit })).toString('base64url')}~${sig}`;
      const res = await h.call('GET', '/v1/volunteer-sessions/current', { token: forged });
      expect(res.status, JSON.stringify(edit)).toBe(401);
    }
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token })).status).toBe(200);
  });
});

describe('SEC-05: PIN length and brute-force lockout', () => {
  beforeEach(() => {
    freshWindow();
  });

  it('rejects 4-5 and 9 digit PINs (400) on set and on exchange', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319' });
    for (const pin of ['1234', '12345', '123456789', '12a456']) {
      const set = await h.call('PUT', `/v1/tournaments/${tournamentId}/volunteer-access/scorekeeper`, { token: owner.token, body: { enabled: true, pin } });
      expect(set.status, `set ${pin}`).toBe(400);
      const exchange = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin });
      expect(exchange.status, `exchange ${pin}`).toBe(400);
    }
    // Validation failures do not count as PIN failures.
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319' })).status).toBe(201);
  });

  it('answers a wrong PIN, an unknown tournament and a disabled role with the same 401 INVALID_PIN', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319' });
    const wrong = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480318', ip: '198.51.100.40' });
    const unknown = await h.exchangePin({ tournamentId: 'no-such-tournament', role: 'scorekeeper', pin: '480319', ip: '198.51.100.40' });
    const disabled = await h.exchangePin({ tournamentId, role: 'checkin', pin: '480319', ip: '198.51.100.40' });
    for (const res of [wrong, unknown, disabled]) {
      expect(res.status).toBe(401);
      expect(codeOf(res.body)).toBe('INVALID_PIN');
    }
    const shape = (body: unknown): unknown => {
      const { correlationId: _c, instance: _i, ...rest } = body as Record<string, unknown>;
      return rest;
    };
    expect(shape(unknown.body)).toEqual(shape(wrong.body));
    expect(shape(disabled.body)).toEqual(shape(wrong.body));
  });

  it('PINIPT: 5 failures from one IP lock that IP out of the tournament role, even with the right PIN', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319', checkin: '916204' });
    const ip = '198.51.100.50';
    for (let i = 0; i < 5; i += 1) expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000001', ip })).status).toBe(401);
    const locked = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip });
    expect(locked.status).toBe(429);
    expect(codeOf(locked.body)).toBe('PIN_LOCKED');
    const retryAfter = Number(locked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(PIN_FAILURE_WINDOW_SECONDS);

    // Another IP, and the same IP on the other role, are unaffected; the next window starts clean.
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.51' })).status).toBe(201);
    expect((await h.exchangePin({ tournamentId, role: 'checkin', pin: '916204', ip })).status).toBe(201);
    h.clock.advance(PIN_FAILURE_WINDOW_SECONDS);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip })).status).toBe(201);
  });

  it('PINIP: 10 failures from one IP across tournaments lock that IP out everywhere', async () => {
    const t1 = await newTournament({ scorekeeper: '480319', checkin: '916204' });
    const t2 = await newTournament({ scorekeeper: '480319', checkin: '916204' });
    const ip = '198.51.100.60';
    const attempts: [string, 'scorekeeper' | 'checkin'][] = [
      ...Array.from({ length: 4 }, (): [string, 'scorekeeper'] => [t1, 'scorekeeper']),
      ...Array.from({ length: 4 }, (): [string, 'checkin'] => [t1, 'checkin']),
      ...Array.from({ length: 2 }, (): [string, 'scorekeeper'] => [t2, 'scorekeeper']),
    ];
    for (const [tournamentId, role] of attempts) expect((await h.exchangePin({ tournamentId, role, pin: '000002', ip })).status).toBe(401);
    const locked = await h.exchangePin({ tournamentId: t2, role: 'checkin', pin: '916204', ip });
    expect(locked.status).toBe(429);
    expect(codeOf(locked.body)).toBe('PIN_LOCKED');
    expect((await h.exchangePin({ tournamentId: t2, role: 'checkin', pin: '916204', ip: '198.51.100.61' })).status).toBe(201);
  });

  it('PIN: 20 failures on a tournament role lock the role for everyone, alert organizers and audit; the lock expires after 15 min', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319' });
    const session = await h.volunteer(tournamentId, 'scorekeeper', '480319', { ip: '198.51.100.70' });
    // 5 IPs x 4 failures: no single IP reaches its own bucket.
    for (let ipIndex = 0; ipIndex < 5; ipIndex += 1) {
      for (let i = 0; i < 4; i += 1) {
        const res = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000003', ip: `203.0.113.${100 + ipIndex}` });
        expect(res.status).toBe(401);
      }
    }
    const locked = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.71' });
    expect(locked.status).toBe(429);
    expect(codeOf(locked.body)).toBe('PIN_LOCKED');

    const access = await h.call<{ scorekeeper: { lockedUntil: string | null } }>('GET', `/v1/tournaments/${tournamentId}/volunteer-access`, { token: owner.token });
    expect(access.body.scorekeeper.lockedUntil).not.toBeNull();
    expect(Date.parse(access.body.scorekeeper.lockedUntil ?? '') - h.clock.now().getTime()).toBeGreaterThan(14 * 60 * 1000);

    const log = (await h.scanTable()).filter((i) => i.PK === `TOURN#${tournamentId}#LOG`);
    const alerts = log.filter((i) => i.type === 'Alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: 'critical', status: 'active', details: expect.objectContaining({ role: 'scorekeeper', failures: 20 }) });
    expect(log.filter((i) => i.action === 'volunteer_pin_lockout')).toHaveLength(1);

    // Existing sessions keep working (the lock is on new exchanges, not on the PIN revision).
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: session })).status).toBe(200);

    // The lock lasts 15 minutes from the 20th failure.
    h.clock.advance(PIN_FAILURE_WINDOW_SECONDS + 1);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.72' })).status).toBe(201);
  });

  it('a scorekeeper with the tournament court QR code signs in through a role lock; other codes do not help', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319', checkin: '915274' });
    const other = await newTournament({ scorekeeper: '480319' });
    const courtLink = async (t: string): Promise<string> => {
      const court = await h.call<{ id: string }>('POST', `/v1/tournaments/${t}/courts`, { token: owner.token, body: { name: 'Court 1', number: 1 } });
      expect(court.status).toBe(201);
      const link = await h.call<{ code: string }>('POST', `/v1/tournaments/${t}/courts/${court.body.id}/scorer-links`, { token: owner.token });
      expect(link.status).toBe(201);
      return link.body.code;
    };
    const linkCode = await courtLink(tournamentId);
    const otherCode = await courtLink(other);
    // Someone fills the public bucket from 5 addresses: the role locks.
    for (let n = 0; n < 20; n += 1) {
      expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000003', ip: `203.0.113.${120 + (n % 5)}` })).status).toBe(401);
    }
    const lockedOut = async (code?: string): Promise<void> => {
      const res = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.80', linkCode: code });
      expect(res.status).toBe(429);
      expect(codeOf(res.body)).toBe('PIN_LOCKED');
    };
    await lockedOut();
    await lockedOut(otherCode); // another tournament's code
    await lockedOut(`${linkCode.slice(0, -2)}AA`); // forged signature
    const venue = await h.call<{ code: string }>('POST', `/v1/tournaments/${tournamentId}/venue-check-in-codes`, { token: owner.token });
    expect(venue.status).toBe(201);
    await lockedOut(venue.body.code); // the venue poster's code is public: it is not a court code
    // The court QR code never replaces the PIN, and a right PIN with it signs in.
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000003', ip: '198.51.100.81', linkCode })).status).toBe(401);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.82', linkCode })).status).toBe(201);

    // The QR path has its own 10-failure bucket: 9 more wrong PINs fill it, then even the right PIN waits.
    for (let n = 0; n < 9; n += 1) {
      expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000003', ip: `203.0.113.${130 + (n % 5)}`, linkCode })).status).toBe(401);
    }
    const full = await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.83', linkCode });
    expect(full.status).toBe(429);
    expect(codeOf(full.body)).toBe('PIN_LOCKED');

    // The court code does nothing for the check-in role or for kiosk mode.
    for (let n = 0; n < 20; n += 1) {
      expect((await h.exchangePin({ tournamentId, role: 'checkin', pin: '000003', ip: `203.0.113.${200 + (n % 5)}` })).status).toBe(401);
    }
    for (const mode of ['staff', 'kiosk'] as const) {
      const res = await h.exchangePin({ tournamentId, role: 'checkin', pin: '915274', mode, ip: '198.51.100.84', linkCode });
      expect(res.status).toBe(429);
      expect(codeOf(res.body)).toBe('PIN_LOCKED');
    }
  });

  it('A-03: a parallel burst of wrong PINs gets no more PIN comparisons than the bucket limits', async () => {
    // Every 401 INVALID_PIN is a PIN that reached verification; the rest must be refused before the comparison.
    const t1 = await newTournament({ scorekeeper: '480319' });
    const oneIp = await Promise.all(Array.from({ length: 40 }, () => h.exchangePin({ tournamentId: t1, role: 'scorekeeper', pin: '000005', ip: '198.51.100.90' })));
    expect(oneIp.filter((r) => r.status === 401).length).toBeLessThanOrEqual(5);
    expect(oneIp.every((r) => r.status === 401 || (r.status === 429 && codeOf(r.body) === 'PIN_LOCKED'))).toBe(true);

    const t2 = await newTournament({ scorekeeper: '480319' });
    const manyIps = await Promise.all(
      Array.from({ length: 40 }, (_v, i) => h.exchangePin({ tournamentId: t2, role: 'scorekeeper', pin: '000006', ip: `203.0.113.${140 + i}` })),
    );
    expect(manyIps.filter((r) => r.status === 401).length).toBeLessThanOrEqual(20);
    expect((await h.exchangePin({ tournamentId: t2, role: 'scorekeeper', pin: '480319', ip: '198.51.100.91' })).status).toBe(429);
  });

  it('A-03: a correct PIN does not use up the failure budget', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319' });
    const ip = '198.51.100.95';
    for (let i = 0; i < 4; i += 1) expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000007', ip })).status).toBe(401);
    // Sequential: a correct PIN holds a slot only while it is being compared, then gives it back.
    for (let i = 0; i < 3; i += 1) expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip })).status).toBe(201);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000007', ip })).status).toBe(401);
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip })).status).toBe(429);
  });

  it('setting a new PIN clears the role lock at once', async () => {
    const tournamentId = await newTournament({ scorekeeper: '480319' });
    for (let ipIndex = 0; ipIndex < 5; ipIndex += 1) {
      for (let i = 0; i < 4; i += 1) await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '000004', ip: `203.0.113.${120 + ipIndex}` });
    }
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '480319', ip: '198.51.100.80' })).status).toBe(429);
    await h.setPin(owner, tournamentId, 'scorekeeper', '652097');
    const access = await h.call<{ scorekeeper: { lockedUntil: string | null } }>('GET', `/v1/tournaments/${tournamentId}/volunteer-access`, { token: owner.token });
    expect(access.body.scorekeeper.lockedUntil).toBeNull();
    expect((await h.exchangePin({ tournamentId, role: 'scorekeeper', pin: '652097', ip: '198.51.100.81' })).status).toBe(201);
  });
});

describe('SEC-06: a scorekeeper of tournament A cannot act on tournament B', () => {
  let a: string;
  let b: string;
  let memberScorekeeper: TestUser;
  let volunteerToken: string;

  beforeAll(async () => {
    freshWindow();
    a = await newTournament({ scorekeeper: '307159' });
    b = await newTournament({ scorekeeper: '307159' });
    memberScorekeeper = await h.user('sec06-sk');
    expect((await h.addMember(owner, a, memberScorekeeper, 'scorekeeper')).status).toBe(201);
    volunteerToken = await h.volunteer(a, 'scorekeeper', '307159', { ip: '198.51.100.90' });
  });

  it('member and volunteer scorekeepers pass authz on A and are denied on B', async () => {
    for (const token of [memberScorekeeper.token, volunteerToken]) {
      // The match and court do not exist: 404 from the handler means authorization passed.
      expect((await h.call('GET', `/v1/tournaments/${a}/matches/m1`, { token })).status).toBe(404);
      expect((await h.call('GET', `/v1/tournaments/${b}/matches/m1`, { token })).status).toBe(403);
      expect((await h.call('GET', `/v1/tournaments/${a}/courts/c1`, { token })).status).toBe(404);
      expect((await h.call('GET', `/v1/tournaments/${b}/courts/c1`, { token })).status).toBe(403);
      expect((await h.call('GET', `/v1/tournaments/${b}/categories`, { token })).status).toBe(403);
    }
  });

  it('a scorekeeper cannot manage B (members, PINs, sessions) or A (organizer-only)', async () => {
    for (const t of [a, b]) {
      const members = await h.call('GET', `/v1/tournaments/${t}/members`, { token: memberScorekeeper.token });
      expect(members.status, t).toBe(403);
      expect((await h.call('PUT', `/v1/tournaments/${t}/volunteer-access/scorekeeper`, { token: memberScorekeeper.token, body: { enabled: false } })).status).toBe(403);
      expect((await h.call('DELETE', `/v1/tournaments/${t}/volunteer-access/scorekeeper/sessions`, { token: memberScorekeeper.token })).status).toBe(403);
    }
    // A volunteer token is not a Cognito credential: tournament management is 401 for it.
    expect((await h.call('GET', `/v1/tournaments/${b}/volunteer-access`, { token: volunteerToken })).status).toBe(401);
    // The volunteer session is still A's.
    const current = await h.call<{ tournamentId: string }>('GET', '/v1/volunteer-sessions/current', { token: volunteerToken });
    expect(current.body.tournamentId).toBe(a);
  });

  it('revoking A sessions does not touch B sessions', async () => {
    const bToken = await h.volunteer(b, 'scorekeeper', '307159', { ip: '198.51.100.91' });
    const aToken = await h.volunteer(a, 'scorekeeper', '307159', { ip: '198.51.100.91' });
    expect((await h.call('DELETE', `/v1/tournaments/${a}/volunteer-access/scorekeeper/sessions`, { token: owner.token })).status).toBe(204);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: aToken })).status).toBe(401);
    expect((await h.call('GET', '/v1/volunteer-sessions/current', { token: bToken })).status).toBe(200);
  });
});

describe('SEC-08: a kiosk token works only on kiosk and its own session routes', () => {
  let tournamentId: string;
  let kiosk: string;
  let staffCheckin: string;

  beforeAll(async () => {
    freshWindow();
    tournamentId = await newTournament({ checkin: '842613' });
    kiosk = await h.volunteer(tournamentId, 'checkin', '842613', { mode: 'kiosk', ip: '198.51.100.95' });
    staffCheckin = await h.volunteer(tournamentId, 'checkin', '842613', { ip: '198.51.100.95' });
  });

  it('is rejected on staff check-in and read routes that a staff check-in session may use', async () => {
    // Expected staff answers once authorization passed: 200, or 404 for a missing id.
    const staffRoutes: [string, string, number][] = [
      ['DELETE', `/v1/tournaments/${tournamentId}/registrations/r1/check-in`, 404],
      ['GET', `/v1/tournaments/${tournamentId}/categories`, 200],
      ['GET', `/v1/tournaments/${tournamentId}/categories/c1`, 404],
    ];
    for (const [method, path, staffStatus] of staffRoutes) {
      expect((await h.call(method, path, { token: kiosk })).status, `kiosk ${method} ${path}`).toBe(403);
      expect((await h.call(method, path, { token: staffCheckin })).status, `staff ${method} ${path}`).toBe(staffStatus);
    }
    // Scorekeeping and Cognito-only routes are closed to it as well.
    expect((await h.call('GET', `/v1/tournaments/${tournamentId}/matches/m1`, { token: kiosk })).status).toBe(403);
    expect((await h.call('GET', `/v1/tournaments/${tournamentId}/members`, { token: kiosk })).status).toBe(401);
    expect((await h.call('GET', '/v1/me', { token: kiosk })).status).toBe(401);
  });

  it('passes authorization on the kiosk routes of its own tournament only', async () => {
    expect((await h.call('GET', `/v1/tournaments/${tournamentId}/kiosk/check-in-candidates?q=smith`, { token: kiosk })).status).toBe(200);
    const other = await newTournament();
    expect((await h.call('GET', `/v1/tournaments/${other}/kiosk/check-in-candidates?q=smith`, { token: kiosk })).status).toBe(403);
  });

  it('may read, refresh and end its own session', async () => {
    const current = await h.call<{ mode: string }>('GET', '/v1/volunteer-sessions/current', { token: kiosk });
    expect(current.body.mode).toBe('kiosk');
    const refreshed = await h.call<{ sessionToken: string; mode: string }>('POST', '/v1/volunteer-sessions/current/refresh', { token: kiosk });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.mode).toBe('kiosk');
    expect((await h.call('DELETE', `/v1/tournaments/${tournamentId}/registrations/r1/check-in`, { token: refreshed.body.sessionToken })).status).toBe(403);
    expect((await h.call('DELETE', '/v1/volunteer-sessions/current', { token: refreshed.body.sessionToken })).status).toBe(204);
  });
});

describe('the session description', () => {
  it("carries the tournament's default scoring, so a PIN scorer knows when a game is won", async () => {
    const tournamentId = await newTournament({ scorekeeper: '318274' });
    const token = await h.volunteer(tournamentId, 'scorekeeper', '318274');
    const tournament = await h.call<{ settings: { gamesPerMatch: number; pointsToWin: number; mustWinBy: number; maxPoints?: number | null } }>(
      'GET', `/v1/tournaments/${tournamentId}`, { token: owner.token },
    );
    const { gamesPerMatch, pointsToWin, mustWinBy, maxPoints } = tournament.body.settings;
    const described = await h.call<{ scoring?: unknown; tournamentId: string }>('GET', '/v1/volunteer-sessions/current', { token });
    expect(described.status).toBe(200);
    expect(described.body.scoring).toEqual({ gamesPerMatch, pointsToWin, mustWinBy, maxPoints: maxPoints ?? null });
  });
});

// @vitest-environment node
// Unit tests for the volunteer building blocks (PIN hashing, session token format, secret providers) and the Lambda
// request authorizer, which runs against a real local runtime so its verifiers are the production ones.
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequestAuthorizer, decideAccess } from '../src/authorizers/request-authorizer';
import { envSecretProvider, secretProviderFromEnv, ssmSecretProvider, staticSecretProvider, type ParameterSender } from '../src/secrets';
import { createPinHasher, generatePin, isWeakPin, PIN_PATTERN, TEST_SCRYPT_COST } from '../src/volunteer/pin';
import {
  InvalidVolunteerToken,
  looksLikeVolunteerToken,
  REFRESH_WINDOW_MS,
  signVolunteerToken,
  TOKEN_TTL_MS,
  verifyVolunteerTokenSignature,
  type VolunteerTokenPayload,
} from '../src/volunteer/token';
import { startHarness, type Harness } from './support/harness';

const PEPPER = 'unit-test-pepper-0123456789abcdef0123456789';
const KEY = 'unit-test-session-key-0123456789abcdef012345';

describe('PIN hasher', () => {
  const hasher = createPinHasher(() => Promise.resolve(PEPPER), TEST_SCRYPT_COST);

  it('hashes with a random salt and verifies only the same PIN under the same pepper', async () => {
    const a = await hasher.hash('480319');
    const b = await hasher.hash('480319');
    expect(a).toMatch(/^scrypt\$1024\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('480319');
    expect(await hasher.verify('480319', a)).toBe(true);
    expect(await hasher.verify('480318', a)).toBe(false);
    const otherPepper = createPinHasher(() => Promise.resolve(`${PEPPER}x`), TEST_SCRYPT_COST);
    expect(await otherPepper.verify('480319', a)).toBe(false);
  });

  it('refuses to hash PINs outside 6-8 digits and treats malformed hashes as a mismatch', async () => {
    for (const pin of ['1234', '12345', '123456789', 'abcdef']) await expect(hasher.hash(pin)).rejects.toThrow();
    const good = await hasher.hash('48031952');
    expect(await hasher.verify('48031952', good)).toBe(true);
    for (const stored of ['', 'plain', 'scrypt$1024$8$1$salt', `bcrypt${good.slice(6)}`, good.replace('$1024$', '$9999999999$')]) {
      expect(await hasher.verify('48031952', stored), stored).toBe(false);
    }
    expect(await hasher.verifyDummy('480319')).toBe(false);
    expect(await hasher.verifyDummy('not-a-pin')).toBe(false);
  });

  it('flags repeated digits and runs as weak, and generates strong 6-digit PINs', () => {
    for (const pin of ['000000', '999999', '123456', '234567', '987654', '890123', '12345678']) expect(isWeakPin(pin), pin).toBe(true);
    for (const pin of ['480319', '112233', '135791', '24681357']) expect(isWeakPin(pin), pin).toBe(false);
    const pins = new Set(Array.from({ length: 200 }, () => generatePin()));
    for (const pin of pins) {
      expect(pin).toMatch(PIN_PATTERN);
      expect(pin).toHaveLength(6);
      expect(isWeakPin(pin)).toBe(false);
    }
    expect(pins.size).toBeGreaterThan(190);
  });
});

describe('volunteer session token', () => {
  const now = Date.UTC(2026, 11, 5, 9, 0, 0);
  const payload: VolunteerTokenPayload = {
    tournamentId: 'T1',
    role: 'checkin',
    mode: 'kiosk',
    sessionId: 'S1',
    pinRevision: 3,
    issuedAtMs: now,
    expiresAtMs: now + TOKEN_TTL_MS,
  };

  it('round-trips the claims and never looks like a JWT', () => {
    const token = signVolunteerToken(payload, KEY);
    expect(looksLikeVolunteerToken(token)).toBe(true);
    expect(token.split('.')).toHaveLength(1);
    expect(verifyVolunteerTokenSignature(token, [KEY], now + 1000)).toEqual(payload);
  });

  it('accepts a previous key during rotation and rejects unknown keys, tampering and expiry', () => {
    const token = signVolunteerToken(payload, KEY);
    expect(verifyVolunteerTokenSignature(token, ['new-key-0123456789abcdef0123456789abcd', KEY], now).sessionId).toBe('S1');
    expect(() => verifyVolunteerTokenSignature(token, ['another-key-0123456789abcdef0123456789'], now)).toThrow(InvalidVolunteerToken);
    const [prefix, body, sig] = token.split('~');
    const forgedBody = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), r: 'scorekeeper' })).toString('base64url');
    expect(() => verifyVolunteerTokenSignature(`${prefix}~${forgedBody}~${sig}`, [KEY], now)).toThrow('bad signature');
    expect(() => verifyVolunteerTokenSignature(token, [KEY], payload.expiresAtMs)).toThrow('expired');
    for (const bad of ['', 'cmv1', 'cmv1~a', 'cmv1~a~b~c', 'cmv2~a~b', `cmv1~${body}~${sig}!`, `cmv1~${'a'.repeat(5000)}~b`]) {
      expect(() => verifyVolunteerTokenSignature(bad, [KEY], now), bad.slice(0, 20)).toThrow(InvalidVolunteerToken);
    }
  });

  it('rejects correctly signed tokens with impossible claims (kiosk scorekeeper, > 12 h lifetime, bad ids)', () => {
    const cases: Partial<VolunteerTokenPayload>[] = [
      { role: 'scorekeeper', mode: 'kiosk' },
      { expiresAtMs: now + REFRESH_WINDOW_MS + 1 },
      { tournamentId: 'T#META' },
      { sessionId: '' },
    ];
    for (const edit of cases) {
      const token = signVolunteerToken({ ...payload, ...edit }, KEY);
      expect(() => verifyVolunteerTokenSignature(token, [KEY], now), JSON.stringify(edit)).toThrow(InvalidVolunteerToken);
    }
  });
});

describe('secret providers', () => {
  it('static and env providers refuse missing or short secrets', async () => {
    const provider = staticSecretProvider({ volunteerPinPepper: PEPPER, volunteerSessionKey: 'short' });
    expect(await provider.get('volunteerPinPepper')).toBe(PEPPER);
    await expect(provider.get('volunteerSessionKey')).rejects.toThrow(/shorter than 32/);
    const env = envSecretProvider({ VOLUNTEER_PIN_PEPPER: PEPPER });
    expect(await env.get('volunteerPinPepper')).toBe(PEPPER);
    await expect(env.get('volunteerSessionKey')).rejects.toThrow(/missing/);
  });

  it('SSM provider decrypts, caches for the TTL and retries after a failure', async () => {
    let calls = 0;
    let fail = true;
    let nowMs = 0;
    const client: ParameterSender = {
      send: (command: GetParameterCommand) => {
        calls += 1;
        expect(command.input.WithDecryption).toBe(true);
        if (command.input.Name === '/cm/pepper' && fail) {
          fail = false;
          return Promise.reject(new Error('throttled'));
        }
        return Promise.resolve({ Parameter: { Value: command.input.Name === '/cm/pepper' ? PEPPER : KEY } });
      },
    };
    const provider = ssmSecretProvider({
      parameterNames: { volunteerPinPepper: '/cm/pepper', volunteerSessionKey: '/cm/session' },
      client,
      cacheTtlMs: 1000,
      clock: { now: () => new Date(nowMs) },
    });
    await expect(provider.get('volunteerPinPepper')).rejects.toThrow('throttled');
    expect(await provider.get('volunteerPinPepper')).toBe(PEPPER);
    expect(await provider.get('volunteerPinPepper')).toBe(PEPPER);
    expect(calls).toBe(2);
    nowMs = 1001;
    expect(await provider.get('volunteerPinPepper')).toBe(PEPPER);
    expect(calls).toBe(3);
  });

  it('wires SSM only when both parameter names are configured', async () => {
    const env = secretProviderFromEnv({ VOLUNTEER_PIN_PEPPER: PEPPER, VOLUNTEER_PIN_PEPPER_PARAM: '/only/one' });
    expect(await env.get('volunteerPinPepper')).toBe(PEPPER);
  });
});

describe('request authorizer', () => {
  let h: Harness;
  let tournamentId: string;
  let otherTournamentId: string;
  let userToken: string;
  let scorekeeper: string;
  let kiosk: string;

  beforeAll(async () => {
    h = await startHarness();
    const owner = await h.user('authorizer-owner');
    const orgId = await h.org(owner);
    tournamentId = (await h.tournament(owner, orgId)).id;
    otherTournamentId = (await h.tournament(owner, orgId)).id;
    await h.setPin(owner, tournamentId, 'scorekeeper', '480319');
    await h.setPin(owner, tournamentId, 'checkin', '916204');
    userToken = owner.token;
    scorekeeper = await h.volunteer(tournamentId, 'scorekeeper', '480319');
    kiosk = await h.volunteer(tournamentId, 'checkin', '916204', { mode: 'kiosk' });
  });

  afterAll(async () => {
    await h.close();
  });

  const decide = (routeKey: string, token: string | undefined, path: Record<string, string> = {}) =>
    decideAccess({ routeKey, authorization: token ? `Bearer ${token}` : undefined, pathParameters: path }, h.runtime.deps);

  it('allows a volunteer token on its own tournament and passes its claims as context', async () => {
    const decision = await decide('GET /tournaments/{tournamentId}/matches/{matchId}', scorekeeper, { tournamentId, matchId: 'm1' });
    expect(decision).toMatchObject({ isAuthorized: true, context: { principal: 'volunteer', tournamentId, role: 'scorekeeper', mode: 'staff' } });
    const withBase = await decide('GET /v1/tournaments/{tournamentId}/matches/{matchId}', scorekeeper, { tournamentId, matchId: 'm1' });
    expect(withBase.isAuthorized).toBe(true);
  });

  it('allows a Cognito token and leaves membership checks to the app', async () => {
    const decision = await decide('GET /tournaments/{tournamentId}/matches/{matchId}', userToken, { tournamentId: otherTournamentId, matchId: 'm1' });
    expect(decision).toMatchObject({ isAuthorized: true, context: { principal: 'user' } });
  });

  it('denies another tournament, the wrong role, kiosk off kiosk routes, bad credentials and unknown routes', async () => {
    const denials: [string, string | undefined, Record<string, string>][] = [
      ['GET /tournaments/{tournamentId}/matches/{matchId}', scorekeeper, { tournamentId: otherTournamentId, matchId: 'm1' }],
      ['DELETE /tournaments/{tournamentId}/registrations/{registrationId}/check-in', scorekeeper, { tournamentId, registrationId: 'r1' }],
      ['DELETE /tournaments/{tournamentId}/registrations/{registrationId}/check-in', kiosk, { tournamentId, registrationId: 'r1' }],
      ['GET /tournaments/{tournamentId}/categories', kiosk, { tournamentId }],
      ['GET /tournaments/{tournamentId}/matches/{matchId}', undefined, { tournamentId, matchId: 'm1' }],
      ['GET /tournaments/{tournamentId}/matches/{matchId}', 'cmv1~e30~AAAA', { tournamentId, matchId: 'm1' }],
      ['GET /tournaments/{tournamentId}/matches/{matchId}', scorekeeper, { tournamentId: 'T#META', matchId: 'm1' }],
      ['GET /me', scorekeeper, {}],
      ['GET /nowhere', userToken, {}],
    ];
    for (const [routeKey, token, path] of denials) {
      const decision = await decide(routeKey, token, path);
      expect(decision.isAuthorized, `${routeKey} ${JSON.stringify(path)}`).toBe(false);
    }
  });

  it('allows kiosk tokens on kiosk routes and their own session routes', async () => {
    expect((await decide('GET /tournaments/{tournamentId}/kiosk/check-in-candidates', kiosk, { tournamentId })).isAuthorized).toBe(true);
    expect((await decide('GET /volunteer-sessions/current', kiosk)).isAuthorized).toBe(true);
    expect((await decide('POST /public/volunteer-sessions', undefined)).isAuthorized).toBe(true);
  });

  it('denies a revoked session, and the adapter throws (uncached) on an internal failure', async () => {
    const token = await h.volunteer(tournamentId, 'scorekeeper', '480319');
    await h.call('DELETE', '/v1/volunteer-sessions/current', { token });
    expect((await decide('GET /volunteer-sessions/current', token)).isAuthorized).toBe(false);

    const authorizer = createRequestAuthorizer(h.runtime.deps);
    const allowed = await authorizer({ type: 'REQUEST', routeKey: 'GET /volunteer-sessions/current', headers: { authorization: `Bearer ${scorekeeper}` } });
    expect(allowed.isAuthorized).toBe(true);
    const denied = await authorizer({ type: 'REQUEST', routeKey: 'GET /volunteer-sessions/current', headers: { Authorization: `Bearer ${token}` } });
    expect(denied).toEqual({ isAuthorized: false });

    // A-04: a failed lookup is thrown, so API Gateway caches no deny for this token.
    const broken = createRequestAuthorizer({
      ...h.runtime.deps,
      partnerKeys: { ...h.runtime.deps.partnerKeys, verify: async () => Promise.reject(new Error('DynamoDB unavailable')) },
    });
    const a04Admin = await h.user('a04Admin');
    const partner = await h.partnerKey(a04Admin, await h.org(a04Admin), 'read');
    await expect(broken({ type: 'REQUEST', routeKey: 'GET /tournaments/{tournamentId}', headers: { authorization: `Bearer ${partner.token}` } })).rejects.toThrow('DynamoDB unavailable');
  });
});

// @vitest-environment node
// E10 observability: the logger's redaction list and invocation ids, the EMF metric lines, the per-request metrics
// (scoring commands, conflicts, replays, rate limits) and the client-error ingestion route.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { beginInvocation, MemoryLogger, REDACTED, redactAttributes, redactText } from '../src/logging';
import { createEmfMetrics, emfDocument, metricsFromEnv, noopMetrics, requestMetrics } from '../src/metrics';
import { OPERATIONS } from '@courtmastr/api-schema';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

describe('log redaction', () => {
  it('masks sensitive attribute names at any depth and keeps ids', () => {
    const out = redactAttributes({
      tournamentId: 't1',
      pinRevision: 3,
      email: 'a@b.co',
      body: { newPin: '123456', accessToken: 'x', player: { firstName: 'Ann', lastName: 'Lee', id: 'p1' } },
      headers: { authorization: 'Bearer abc', 'user-agent': 'UA' },
      sourceIp: '10.0.0.1',
      list: [{ phone: '555' }],
    });
    expect(out).toEqual({
      tournamentId: 't1',
      pinRevision: 3,
      email: REDACTED,
      body: { newPin: REDACTED, accessToken: REDACTED, player: { firstName: REDACTED, lastName: REDACTED, id: 'p1' } },
      headers: { authorization: REDACTED, 'user-agent': REDACTED },
      sourceIp: REDACTED,
      list: [{ phone: REDACTED }],
    });
  });

  it('masks emails and credentials inside free text and errors', () => {
    expect(redactText('user ann@example.com failed with Bearer eyJhbGciOi.eyJzdWIi.c2ln')).toBe('user [email] failed with Bearer [REDACTED]');
    expect(redactText('token eyJhbGciOi.eyJzdWIi.c2ln and cmv1~payload~sig')).toBe('token [jwt] and [volunteer-token]');
    const err = redactAttributes({ error: new TypeError('no profile for bob@example.org') }).error as { name: string; message: string };
    expect(err).toMatchObject({ name: 'TypeError', message: 'no profile for [email]' });
  });

  it('adds the Lambda request id of the current invocation to every entry', () => {
    const logger = new MemoryLogger();
    beginInvocation({ awsRequestId: 'aws-1' }, 'apigw-1');
    logger.child({ requestId: 'r1' }).info('hello', { email: 'x@y.zz' });
    beginInvocation(undefined);
    logger.info('next');
    expect(logger.entries[0].attributes).toEqual({ awsRequestId: 'aws-1', correlationId: 'apigw-1', requestId: 'r1', email: REDACTED });
    expect(logger.entries[1].attributes).toEqual({});
  });
});

describe('EMF metrics', () => {
  it('writes one EMF document per emission with the Environment dimension', () => {
    const lines: string[] = [];
    const sink = createEmfMetrics({ environment: 'staging', write: (line) => lines.push(line), now: () => 1700000000000 });
    sink.count({ ScoringCommand: 1, Conflict409: 1, RateLimited: 0 }, { OperationId: 'scorePoint' });
    sink.count({});
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      _aws: {
        Timestamp: 1700000000000,
        CloudWatchMetrics: [{ Namespace: 'CourtMastr', Dimensions: [['Environment', 'OperationId']], Metrics: [{ Name: 'ScoringCommand', Unit: 'Count' }, { Name: 'Conflict409', Unit: 'Count' }] }],
      },
      Environment: 'staging',
      OperationId: 'scorePoint',
      ScoringCommand: 1,
      Conflict409: 1,
    });
    expect(emfDocument('X', { ClientError: 2 }, { Environment: 'prod' }, 1)).toMatchObject({ ClientError: 2, Environment: 'prod' });
  });

  it('is EMF only in a deployed function', () => {
    expect(metricsFromEnv({})).toBe(noopMetrics);
    expect(metricsFromEnv({ COURTMASTR_ENV: 'prod' })).not.toBe(noopMetrics);
  });

  it('maps a response to scoring, conflict, replay and rate-limit counts', () => {
    const scorePoint = OPERATIONS.scorePoint;
    const getMe = OPERATIONS.getMe;
    expect(requestMetrics(scorePoint, { status: 200 })).toEqual({ ScoringCommand: 1 });
    expect(requestMetrics(scorePoint, { status: 503 })).toEqual({ ScoringCommand: 1, ScoringCommandError: 1 });
    expect(requestMetrics(scorePoint, { status: 409 })).toEqual({ ScoringCommand: 1, Conflict409: 1 });
    expect(requestMetrics(getMe, { status: 412 })).toEqual({ PreconditionFailed412: 1 });
    expect(requestMetrics(getMe, { status: 428 })).toEqual({ PreconditionRequired428: 1 });
    expect(requestMetrics(getMe, { status: 429 })).toEqual({ RateLimited: 1 });
    expect(requestMetrics(getMe, { status: 201, headers: { 'idempotent-replayed': 'true' } })).toEqual({ IdempotentReplay: 1 });
    expect(requestMetrics(undefined, { status: 404 })).toEqual({});
  });
});

describe('through the API', () => {
  let h: Harness;
  let owner: TestUser;
  let tournamentId: string;

  beforeAll(async () => {
    h = await startHarness();
    owner = await h.user('obs-owner');
    tournamentId = (await h.tournament(owner, await h.org(owner))).id;
  });

  afterAll(async () => {
    await h.close();
  });

  afterEach(() => {
    beginInvocation(undefined);
  });

  it('logs the ADR-001 4.9 request fields and counts scoring commands, 412s and replays', async () => {
    const bracket = await generate(h, owner, await workspace(h, owner, tournamentId, 2));
    const [match] = playable(bracket);
    const current = await getMatch(h, owner, tournamentId, match.id);
    const path = `/v1/tournaments/${tournamentId}/matches/${match.id}/complete`;
    const body = { scores: [1, 2].map((gameNumber) => ({ gameNumber, score1: 21, score2: 0 })) };
    const before = h.logger.entries.length;

    expectStatus(await h.call('POST', path, { token: owner.token, body, headers: cmd(current.version + 5) }), 412);
    const key = uuid();
    expectStatus(await h.call('POST', path, { token: owner.token, body, headers: cmd(current.version, key) }), 200);
    const replay = await h.call('POST', path, { token: owner.token, body, headers: cmd(current.version, key) });
    expect(replay.headers.get('idempotent-replayed')).toBe('true');

    const dims = { OperationId: 'completeMatch' };
    expect(h.metrics.total('ScoringCommand', dims)).toBe(3);
    expect(h.metrics.total('PreconditionFailed412', dims)).toBe(1);
    expect(h.metrics.total('IdempotentReplay', dims)).toBe(1);

    const completed = h.logger.entries.slice(before).filter((e) => e.message === 'request completed' && e.attributes.operationId === 'completeMatch');
    expect(completed.map((e) => e.attributes.outcome)).toEqual(['client_error', 'ok', 'replay']);
    expect(completed[1].attributes).toMatchObject({ tournamentId, matchId: match.id, principalKind: 'user', status: 200 });
    expect(typeof completed[1].attributes.latencyMs).toBe('number');
  });

  it('accepts client error reports, logs them redacted and counts them', async () => {
    const before = h.logger.entries.length;
    const res = await h.call<{ accepted: number }>('POST', '/v1/public/client-errors', {
      body: {
        release: '2.18.1',
        events: [
          { level: 'error', message: 'Save failed for ann@example.com', errorName: 'ApiError', route: '/tournaments/:tournamentId/matches', status: 500, code: 'INTERNAL_ERROR', correlationId: 'corr-123', occurredAt: new Date().toISOString() },
          { level: 'warn', message: 'Slow socket', route: '/live?token=cmv1~secret~sig#x', occurredAt: new Date().toISOString() },
        ],
      },
    });
    expect(expectStatus(res, 202).body).toEqual({ accepted: 2 });
    expect(h.metrics.total('ClientError')).toBe(2);

    const reported = h.logger.entries.slice(before).filter((e) => e.message === 'client error reported');
    expect(reported).toHaveLength(2);
    expect(reported[0].attributes).toMatchObject({
      operationId: 'reportClientErrors',
      source: 'spa',
      release: '2.18.1',
      clientLevel: 'error',
      clientMessage: 'Save failed for [email]',
      apiStatus: 500,
      apiCode: 'INTERNAL_ERROR',
      apiCorrelationId: 'corr-123',
      route: '/tournaments/:tournamentId/matches',
    });
    expect(reported[1].attributes).toMatchObject({ clientLevel: 'warn', route: '/live' });
    expect(JSON.stringify(reported)).not.toContain('cmv1~secret');
  });

  it('rejects open or oversized reports', async () => {
    const event = { level: 'error', message: 'x', occurredAt: new Date().toISOString() };
    expectStatus(await h.call('POST', '/v1/public/client-errors', { body: { events: [{ ...event, userId: 'u1' }] } }), 400);
    expectStatus(await h.call('POST', '/v1/public/client-errors', { body: { events: Array.from({ length: 21 }, () => event) } }), 400);
    expectStatus(await h.call('POST', '/v1/public/client-errors', { body: { events: [] } }), 400);
  });

  it('rate limits reports per IP and counts the rejection', async () => {
    const event = { level: 'warn', message: 'flood', occurredAt: new Date().toISOString() };
    const headers = { 'x-forwarded-for': '203.0.113.77' };
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await h.call('POST', '/v1/public/client-errors', { body: { events: [event] }, headers })).status);
    expect(statuses.filter((s) => s === 202)).toHaveLength(30);
    expect(statuses[30]).toBe(429);
    expect(h.metrics.total('RateLimited', { OperationId: 'reportClientErrors' })).toBe(1);
  });
});

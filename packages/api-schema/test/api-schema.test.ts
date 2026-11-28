// @vitest-environment node
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUTHZ_TERMS, OPERATIONS, requestValidators } from '../src';
import type { OperationId } from '../src';
import * as scorePoint from '../src/validators/scorePoint.gen.js';
import * as createTournament from '../src/validators/createTournament.gen.js';
import * as listMatches from '../src/validators/listMatches.gen.js';

const UUID = '6f1c1f2e-8a4b-4c1d-9e2f-3a4b5c6d7e8f';

describe('@courtmastr/api-schema authz table', () => {
  const ids = Object.keys(OPERATIONS) as OperationId[];

  it('has one entry and one validator module per operation', () => {
    const dir = fileURLToPath(new URL('../src/validators/', import.meta.url));
    const modules = readdirSync(dir).filter((f) => f.endsWith('.gen.js')).map((f) => f.replace('.gen.js', ''));
    expect(modules.sort()).toEqual([...ids].sort());
    expect(Object.keys(requestValidators).sort()).toEqual([...ids].sort());
  });

  it('uses only known authz terms and public security only under /public', () => {
    for (const id of ids) {
      const op = OPERATIONS[id];
      for (const term of op.authz.anyOf) expect(AUTHZ_TERMS).toContain(term);
      expect(op.security.length === 0, `${id} security`).toBe(op.path.startsWith('/public/'));
    }
  });

  it('records idempotency and If-Match requirements (R5: scorePoint takes seq, If-Match optional)', () => {
    expect(OPERATIONS.scorePoint).toMatchObject({ method: 'POST', idempotency: 'required', ifMatch: 'optional' });
    expect(OPERATIONS.completeMatch).toMatchObject({ idempotency: 'required', ifMatch: 'required' });
    expect(OPERATIONS.getMe.authz.anyOf).toEqual(['authenticated']);
  });
});

describe('@courtmastr/api-schema validators', () => {
  it('pattern-checks path IDs so "#" never reaches a key', () => {
    expect(scorePoint.path({ tournamentId: 't1', matchId: 'm1' })).toBe(true);
    expect(scorePoint.path({ tournamentId: 't1', matchId: 'm#1' })).toBe(false);
    expect(scorePoint.path.errors?.[0]?.instancePath).toBe('/matchId');
  });

  it('requires a UUID Idempotency-Key header (lower-case names)', () => {
    expect(scorePoint.headers({ 'idempotency-key': UUID })).toBe(true);
    expect(scorePoint.headers({ 'idempotency-key': 'nope' })).toBe(false);
    expect(scorePoint.headers({})).toBe(false);
  });

  it('rejects unknown body fields and does not coerce body types', () => {
    const valid = { side: 'participant1', delta: 1, gameNumber: 1, seq: 1 };
    expect(scorePoint.body(valid), JSON.stringify(scorePoint.body.errors)).toBe(true);
    expect(scorePoint.body({ ...valid, extra: true })).toBe(false);
    expect(scorePoint.body({ ...valid, seq: '1' })).toBe(false);
    expect(createTournament.bodyRequired).toBe(true);
  });

  it('coerces query strings and applies defaults', () => {
    const query: Record<string, unknown> = { limit: '10' };
    expect(listMatches.query?.(query)).toBe(true);
    expect(query.limit).toBe(10);
    expect(listMatches.query?.({ unknownParam: 'x' })).toBe(false);
  });

  it('lazy-loads a module per operation', async () => {
    const mod = await requestValidators.getMe();
    expect(mod.operationId).toBe('getMe');
    expect(mod.body).toBeNull();
  });
});

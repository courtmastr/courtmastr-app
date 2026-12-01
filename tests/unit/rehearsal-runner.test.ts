// @vitest-environment node
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient, createRecorder, currentCommit, jsonDiff, optionsFrom, parseArgs, race, writeResults, zonedInstant } from '../../scripts/testing/rehearsal-runner.mjs';

describe('rehearsal runner (spec 07 7b)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('jsonDiff ignores key order and names the paths that differ', () => {
    expect(jsonDiff({ a: 1, b: { c: [1, 2], d: null } }, { b: { d: null, c: [1, 2] }, a: 1 })).toEqual([]);
    expect(jsonDiff({ a: 1, b: { c: [1, 2] } }, { a: 2, b: { c: [1] } })).toEqual(['.a: 1 vs 2', '.b.c: length 2 vs 1']);
    expect(jsonDiff({ at: '10:00' }, { at: '10:01', extra: true })).toEqual(['.at: "10:00" vs "10:01"', '.extra: undefined vs true']);
  });

  it('parses flags and never takes a token on the command line', () => {
    const args = parseArgs(['--api', 'http://x/', '--seed', 'migrated', '--races', '50', '--dev-tokens']);
    expect(optionsFrom(args, {})).toMatchObject({ api: 'http://x', seed: 'migrated', races: 50, devTokens: true });
    expect(optionsFrom(parseArgs(['--api', 'http://x', '--tokens-env', 'MY_TOKENS']), { MY_TOKENS: '{"admin":"t"}' })).toMatchObject({ races: 10, tokensJson: '{"admin":"t"}' });
    expect(() => optionsFrom(parseArgs(['--api', 'http://x', '--token', 'secret']), {})).toThrow(/never on the command line/);
    expect(() => optionsFrom(parseArgs(['--seed', 'fresh']), {})).toThrow(/--api/);
    expect(() => optionsFrom(parseArgs(['--api', 'http://x', '--races', '0']), {})).toThrow(/races/);
  });

  it('turns venue-local times into instants, across a DST change', () => {
    expect(zonedInstant('2026-12-05', '19:00', 'America/Chicago')).toBe('2026-12-06T01:00:00.000Z');
    expect(zonedInstant('2026-07-05', '19:00', 'America/Chicago')).toBe('2026-07-06T00:00:00.000Z');
  });

  it('passes a race only when every run is allowed, and reports the orderings seen', async () => {
    const res = (status: number, code?: string) => ({ status, body: code ? { code } : {}, ms: 1 });
    let n = 0;
    const good = await race({
      runs: 4,
      setup: async () => (n += 1),
      requests: (i: number) => [async () => res(i % 2 ? 200 : 409, 'X'), async () => res(i % 2 ? 409 : 200, 'X')],
      classify: ([a]: { status: number }[]) => (a.status === 200 ? 'first' : 'second'),
    });
    expect(good).toMatchObject({ ok: true, bothOrderings: true, outcomes: { first: 2, second: 2 } });
    const bad = await race({ runs: 2, setup: async () => 0, requests: () => [async () => res(500), async () => res(200)], classify: () => 'never' });
    expect(bad).toMatchObject({ ok: false, serverErrors: 2, disallowed: 2 });
  });

  it('starts the requests of odd runs in reverse order', async () => {
    const starts: string[] = [];
    const send = (name: string) => async () => {
      starts.push(name);
      return { status: 200, body: {} };
    };
    await race({ runs: 2, setup: async () => 0, requests: () => [send('a'), send('b')], classify: () => 'x' });
    expect(starts).toEqual(['a', 'b', 'b', 'a']);
  });

  it('waits out a 429 with the same idempotency key and counts it', async () => {
    const keys: string[] = [];
    const replies = [new Response('{}', { status: 429, headers: { 'retry-after': '2' } }), new Response('{"ok":true}', { status: 201, headers: { etag: 'W/"7"' } })];
    vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
      keys.push(init.headers['idempotency-key']);
      return replies.shift();
    });
    const waits: number[] = [];
    const client = apiClient('http://x', { sleep: async (s: number) => { waits.push(s); } });
    const res = await client.v1('POST', '/things', { body: {} });
    expect(res).toMatchObject({ status: 201, version: '7', body: { ok: true } });
    expect(waits).toEqual([2]);
    expect(client.stats.throttled).toBe(1);
    expect(new Set(keys).size).toBe(1);
  });

  it('writes result.json and result.md with pass, fail and gap rows', async () => {
    const rec = createRecorder();
    rec.check('1.1', 'refused', { status: 409 }, true, 3);
    rec.gap('3.1', 'publish', 'not built');
    await rec.step('2.2', 'throws', async () => {
      throw new Error('boom');
    });
    const out = await mkdtemp(path.join(tmpdir(), 'rehearsal-'));
    const result = await writeResults(out, { rehearsal: 'Rehearsal B', seed: 'fresh', api: 'http://x', races: 1, startedAt: 'now' }, rec.rows);
    expect(result.totals).toMatchObject({ pass: 1, fail: 1, gap: 1 });
    const md = await readFile(path.join(out, 'result.md'), 'utf8');
    expect(md).toContain('**FAIL**');
    expect(md).toContain('| 2.2 | throws | error: boom | fail |');
    expect(JSON.parse(await readFile(path.join(out, 'result.json'), 'utf8')).rows).toHaveLength(3);
    expect(result.commit).toBe(currentCommit());
  });

  it('names the commit under test: REHEARSAL_COMMIT, then GITHUB_SHA', () => {
    expect(currentCommit({ REHEARSAL_COMMIT: 'abc', GITHUB_SHA: 'def' })).toBe('abc');
    expect(currentCommit({ GITHUB_SHA: 'def' })).toBe('def');
  });
});

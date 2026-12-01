// @vitest-environment node
// Race suite (competition core, slice 2a): concurrent floor commands on fresh fixtures, RACE_RUNS runs per scenario
// (default 50), with the invariants checked on the stored items after every run. Runs on the in-process fake under
// `npm run test:integration` and on DynamoDB Local under `npm run test:integration:ddb`. The suite also counts
// transactions DynamoDB (or the fake) cancelled: a non-zero count means requests really interleaved between their
// read and their conditional write, so the conditions, not luck, kept the invariants.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import type { TransactItem } from '../src/data/table';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createCourt, createPlayer, expectStatus, generate, getMatch, register, type MatchView } from './support/workspace';

const RUNS = Number(process.env.RACE_RUNS ?? 50);
/** A scenario is RUNS sequential fixtures; on a loaded DynamoDB Local that takes minutes, not the default seconds. */
const RACE_TIMEOUT = 15 * 60_000;

let h: Harness;
let owner: TestUser;
let orgId: string;
let courtNumber = 0;
let cancelled = 0;
const violations: string[] = [];

beforeAll(async () => {
  // The suite fires hundreds of floor commands a minute from one credential: lift the per-route rate limits.
  const unlimited = ['callCourtMatch', 'replaceCourtCall', 'undoCourtCall', 'getCourtBoard', 'recordPlayerAttendance', 'claimPlayerBib', 'changePlayerBib', 'releasePlayerBib'] as const;
  h = await startHarness({ rateLimitOverrides: Object.fromEntries(unlimited.map((op) => [op, null])) });
  owner = await h.user('race-owner');
  orgId = await h.org(owner);
  const table = h.runtime.deps.table;
  const transactWrite = table.transactWrite.bind(table);
  table.transactWrite = async (items: readonly TransactItem[]): Promise<void> => {
    // Wait before writing so the concurrent request reads first: the in-process fake otherwise runs short commands
    // to completion one after the other and nothing races (DynamoDB Local has real latency).
    if (!process.env.DDB_ENDPOINT) await new Promise((resolve) => setTimeout(resolve, 5));
    try {
      await transactWrite(items);
    } catch (err) {
      cancelled += 1;
      throw err;
    }
  };
});

afterAll(async () => {
  console.info(`floor races: ${RUNS} runs per scenario on ${process.env.DDB_ENDPOINT ? 'DynamoDB Local' : 'the in-process fake'}; ${cancelled} transactions cancelled by a concurrent write; ${violations.length} violations${violations.length > 0 ? `:\n${violations.join('\n')}` : ''}`);
  await h.close();
});

const base = (t: string): string => `/v1/tournaments/${t}`;
const newCourt = async (t: string): Promise<string> => createCourt(h, owner, t, (courtNumber += 1));
const version = async (t: string, matchId: string): Promise<number> => (await getMatch(h, owner, t, matchId)).version;

/** A singles round robin of three fresh players: every two of its matches share a person. */
const triangle = async (t: string): Promise<{ matches: MatchView[]; players: string[] }> => {
  const categoryId = await createCategory(h, owner, t, { format: 'round_robin' });
  const players: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const p = await createPlayer(h, owner, t, `R${courtNumber}x${i}`);
    players.push(p);
    await register(h, owner, t, categoryId, p);
  }
  return { matches: (await generate(h, owner, { tournamentId: t, categoryId, registrationIds: [] })).matches, players };
};
/** Two singles matches of four fresh players that share nobody. */
const pair = async (t: string): Promise<MatchView[]> => {
  const categoryId = await createCategory(h, owner, t, { seedingEnabled: true });
  for (let i = 1; i <= 4; i += 1) await register(h, owner, t, categoryId, await createPlayer(h, owner, t, `Q${courtNumber}x${i}`), i);
  return (await generate(h, owner, { tournamentId: t, categoryId, registrationIds: [] })).matches.filter((m) => m.round === 1);
};

const assignReq = (t: string, matchId: string, courtId: string, v: number) =>
  h.call('PUT', `${base(t)}/matches/${matchId}/court-assignment`, { token: owner.token, body: { courtId }, headers: cmd(v) });
const callReq = (t: string, courtId: string, matchId: string, v: number, body: Record<string, unknown> = {}) =>
  h.call('POST', `${base(t)}/courts/${courtId}/call`, { token: owner.token, body: { matchId, ...body }, headers: cmd(v) });

/** The stored floor of one tournament (its partitions and the org's claims), read consistently. */
const snapshot = async (t: string) => {
  const table = h.runtime.deps.table;
  const partition = (pk: string, prefix?: string) =>
    table.queryAll({
      KeyConditionExpression: prefix ? 'PK = :pk AND begins_with(SK, :p)' : 'PK = :pk',
      ExpressionAttributeValues: { ':pk': pk, ...(prefix ? { ':p': prefix } : {}) },
      ConsistentRead: true,
    });
  // Transition 3a gives a tournament the venue with its own id; its courts live there.
  const [workspaceItems, bracketItems, claimItems, courtItems] = await Promise.all([
    partition(keys.tournamentPartition(t)),
    partition(keys.bracketPartition(t)),
    partition(keys.orgPartition(orgId), 'CLAIM#'),
    partition(keys.venuePartition(t), keys.courtPrefix),
  ]);
  return {
    claims: claimItems.filter((i) => i.matchId),
    courts: courtItems,
    matches: bracketItems.filter((i) => i.type === 'MatchState'),
    attendance: workspaceItems.filter((i) => String(i.SK).startsWith('ATT#')),
    bibs: workspaceItems.filter((i) => String(i.SK).startsWith('BIB#')),
    personBibs: workspaceItems.filter((i) => String(i.SK).startsWith('PERSONBIB#')),
  };
};

/** Floor invariants that must hold after every run: one court or call per person, one match per court field, and the three views agree. */
const checkFloor = async (t: string, label: string): Promise<void> => {
  const s = await snapshot(t);
  const byMatch = new Map(s.matches.map((m) => [String(m.apiMatchId), m]));
  for (const court of s.courts) {
    const current = (court.currentMatch as { matchId?: string } | undefined)?.matchId;
    const onDeck = (court.onDeck as { matchId?: string } | undefined)?.matchId;
    if (current && byMatch.get(current)?.courtId !== court.id) violations.push(`${label}: court ${String(court.id)} names ${current} which is not on it`);
    if (onDeck && byMatch.get(onDeck)?.calledCourtId !== court.id) violations.push(`${label}: court ${String(court.id)} calls ${onDeck} which is not called to it`);
  }
  for (const m of s.matches) {
    const held = [m.courtId, m.calledCourtId].filter(Boolean);
    if (held.length > 1) violations.push(`${label}: match ${String(m.apiMatchId)} is on a court and called`);
    if (m.courtId && m.status !== 'completed' && m.status !== 'walkover') {
      const court = s.courts.find((c) => c.id === m.courtId);
      if ((court?.currentMatch as { matchId?: string } | undefined)?.matchId !== m.apiMatchId) violations.push(`${label}: match ${String(m.apiMatchId)} on ${String(m.courtId)} which names another`);
    }
    for (const p of (m.personIds as string[] | undefined) ?? []) {
      const claim = s.claims.find((c) => c.personId === p);
      if (claim?.matchId !== m.apiMatchId) violations.push(`${label}: person ${p} of ${String(m.apiMatchId)} holds no claim for it`);
    }
  }
  // Claims are one item per person (the key), so "two claims" cannot be stored; a claim naming a match that does not
  // hold the person is the failure to look for.
  for (const c of s.claims) {
    const m = byMatch.get(String(c.matchId));
    if (m && !((m.personIds as string[] | undefined) ?? []).includes(String(c.personId))) violations.push(`${label}: claim of ${String(c.personId)} names ${String(c.matchId)} which does not hold it`);
  }
};

/** Each scenario must really interleave: at least one transaction cancelled by the concurrent write (S11). */
let cancelledBefore = 0;
const expectInterleaved = (): void => {
  expect(cancelled - cancelledBefore, 'no transaction was cancelled: the requests never raced').toBeGreaterThan(0);
};

describe(`floor races (${RUNS} runs per scenario)`, () => {
  beforeEach(() => {
    cancelledBefore = cancelled;
    violations.length = 0;
  });

  it('two assignments of matches sharing a person, to two courts: at most one wins', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    for (let run = 0; run < RUNS; run += 1) {
      const { matches } = await triangle(t);
      const [a, b] = matches;
      const [c1, c2] = [await newCourt(t), await newCourt(t)];
      const [va, vb] = [await version(t, a.id), await version(t, b.id)];
      const results = await Promise.all([assignReq(t, a.id, c1, va), assignReq(t, b.id, c2, vb)]);
      if (results.filter((r) => r.status === 200).length !== 1) violations.push(`S1 run ${run}: ${results.map((r) => r.status).join('/')}`);
      await checkFloor(t, `S1 run ${run}`);
    }
    expect(violations).toEqual([]);
    expectInterleaved();
  }, RACE_TIMEOUT);

  it('two assignments of disjoint matches to the same court: exactly one wins', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    for (let run = 0; run < RUNS; run += 1) {
      const [a, b] = await pair(t);
      const c = await newCourt(t);
      const [va, vb] = [await version(t, a.id), await version(t, b.id)];
      const results = await Promise.all([assignReq(t, a.id, c, va), assignReq(t, b.id, c, vb)]);
      if (results.filter((r) => r.status === 200).length !== 1) violations.push(`S2 run ${run}: ${results.map((r) => r.status).join('/')}`);
      await checkFloor(t, `S2 run ${run}`);
    }
    expect(violations).toEqual([]);
    expectInterleaved();
  }, RACE_TIMEOUT);

  it('a call and an assignment of the same person to two courts: at most one wins', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    for (let run = 0; run < RUNS; run += 1) {
      const { matches } = await triangle(t);
      const [a, b] = matches;
      const [c1, c2] = [await newCourt(t), await newCourt(t)];
      const [va, vb] = [await version(t, a.id), await version(t, b.id)];
      const results = await Promise.all([callReq(t, c1, a.id, va), assignReq(t, b.id, c2, vb)]);
      if (results.filter((r) => r.status === 200).length !== 1) violations.push(`S3 run ${run}: ${results.map((r) => r.status).join('/')}`);
      await checkFloor(t, `S3 run ${run}`);
    }
    expect(violations).toEqual([]);
    expectInterleaved();
  }, RACE_TIMEOUT);

  it('un-check-in against a call of that person: never called while absent', async () => {
    // Attendance gates a call only when the tournament requires check-in (slice 2a, R2).
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, requireCheckIn: true } })).id;
    for (let run = 0; run < RUNS; run += 1) {
      const [a] = await pair(t);
      const c = await newCourt(t);
      const players = await Promise.all([a.participant1Id, a.participant2Id].map(async (r) => expectStatus(await h.call<{ playerId: string }>('GET', `${base(t)}/registrations/${r}`, { token: owner.token }), 200).body.playerId));
      for (const p of players) expectStatus(await h.call('PUT', `${base(t)}/players/${p}/attendance`, { token: owner.token, body: { disposition: 'present' }, headers: cmd() }), 200);
      const va = await version(t, a.id);
      const [called, absent] = await Promise.all([
        callReq(t, c, a.id, va),
        h.call('PUT', `${base(t)}/players/${players[0]}/attendance`, { token: owner.token, body: { disposition: 'absent' }, headers: cmd() }),
      ]);
      if (called.status === 200 && absent.status === 200) violations.push(`S4 run ${run}: called and checked out`);
      if (called.status !== 200 && absent.status !== 200) violations.push(`S4 run ${run}: both refused ${called.status}/${absent.status}`);
      const s = await snapshot(t);
      const person = s.claims.find((cl) => cl.matchId === a.id);
      const att = s.attendance.find((x) => x.playerId === players[0] && x.personId === person?.personId);
      if (person && att && att.disposition !== 'present') violations.push(`S4 run ${run}: a claimed person is ${String(att.disposition)}`);
      await checkFloor(t, `S4 run ${run}`);
    }
    expect(violations).toEqual([]);
    // shortcut: on DynamoDB Local the attendance write lands before the call reads (0 cancellations in 50 runs), so
    // interleaving is proven on the fake only; add a read-side delay hook if S4 must race on a real table.
    if (!process.env.DDB_ENDPOINT) expectInterleaved();
  }, RACE_TIMEOUT);

  it('two desks claim the same bib for two people: exactly one winner, books agree', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    for (let run = 0; run < RUNS; run += 1) {
      const [p1, p2] = [await createPlayer(h, owner, t, `B${run}a`), await createPlayer(h, owner, t, `B${run}b`)];
      const bib = run + 1;
      const results = await Promise.all([p1, p2].map((p) => h.call('POST', `${base(t)}/players/${p}/bib`, { token: owner.token, body: { bib }, headers: cmd() })));
      if (results.filter((r) => r.status === 200).length !== 1) violations.push(`S5 run ${run}: ${results.map((r) => r.status).join('/')}`);
    }
    const s = await snapshot(t);
    const numbers = s.bibs.map((b) => Number(b.bib));
    if (new Set(numbers).size !== numbers.length) violations.push('S5: a bib number is held twice');
    for (const b of s.bibs) if (s.personBibs.find((pb) => pb.personId === b.personId)?.bib !== b.bib) violations.push(`S5: bib ${String(b.bib)} disagrees with its person`);
    if (s.bibs.length !== RUNS) violations.push(`S5: ${s.bibs.length} bibs for ${RUNS} runs`);
    expect(keys.bib(t, 1).SK).toBe('BIB#00001');
    expect(violations).toEqual([]);
    expectInterleaved();
  }, RACE_TIMEOUT);
});

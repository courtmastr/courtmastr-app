// @vitest-environment node
// Spec 03 PR 3b-5: the ledger race suite. Four organizer clients work one venue day at once with random place, move,
// regenerate, lock and publish commands, each on the ledger version it last read. After every run: no court overlap,
// no person overlap, no rest breach, no locked slot moved, no published time changed, and the version rose by exactly
// one per accepted change (so no update was lost). LEDGER_RACE_RUNS sets the number of runs (CI: 200).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, playable, workspace } from './support/workspace';

interface Slot {
  matchId: string;
  courtId: string;
  startAt: string;
  endAt: string;
  locked: boolean;
  published: boolean;
  people: { personId: string }[];
}
interface View {
  version: number;
  slots: Slot[];
  code?: string;
}

const RUNS = Number(process.env.LEDGER_RACE_RUNS ?? 200);
const CLIENTS = 4;
const OPS_PER_CLIENT = 4;
const REST_MINUTES = 10;
const DAY = '2026-12-05';
// Statuses a racing command may get: done, refused by a rule or a conflict, or stale.
const EXPECTED = new Set([200, 409, 412, 422]);

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('ledger-race-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

/** mulberry32: a seeded generator, so a failing run can be replayed from its seed. */
const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const setup = async (run: number): Promise<{ t: string; courts: string[]; categoryId: string; matches: string[] }> => {
  const venueId = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: `Race Hall ${run}`, timezone: 'UTC' }, headers: cmd() }), 201).body.id;
  for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venueId}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  const t = (await h.tournament(owner, orgId, { name: `Race Cup ${run}`, timezone: 'UTC', settings: { minRestTimeMinutes: REST_MINUTES } })).id;
  expectStatus(await h.call('PUT', `/v1/tournaments/${t}/venue`, { token: owner.token, body: { venueId }, headers: cmd() }), 200);
  const courts = expectStatus(await h.call<{ courts: { id: string }[] }>('GET', `/v1/orgs/${orgId}/venues/${venueId}`, { token: owner.token }), 200).body.courts.map((c) => c.id);
  const ws = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
  return { t, courts, categoryId: ws.categoryId, matches: playable(await generate(h, owner, ws)).map((m) => m.id) };
};

/** Status counts over all runs: the suite must see real races (412) and real changes, or it proves nothing. */
const tally = new Map<number, number>();

interface Accepted {
  readonly from: number;
  readonly view: View;
}

const raceOnce = async (run: number, seed: number): Promise<void> => {
  const { t, courts, categoryId, matches } = await setup(run);
  const base = `/v1/tournaments/${t}/venue-days/${DAY}`;
  const read = async (): Promise<View> => expectStatus(await h.call<View>('GET', base, { token: owner.token }), 200).body;
  const initial = (await read()).version;
  const accepted: Accepted[] = [];

  const client = async (index: number): Promise<void> => {
    const random = rng(seed * 31 + index);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    for (let op = 0; op < OPS_PER_CLIENT; op += 1) {
      const seen = await read();
      const roll = random();
      const own = seen.slots.map((s) => s.matchId);
      let res;
      if (roll < 0.45 || own.length === 0) {
        // Place a new slot or move one: half-hour grid from 09:00, 30-minute matches.
        const start = Date.parse(`${DAY}T09:00:00Z`) + Math.floor(random() * 12) * 30 * 60_000;
        const body = { courtId: pick(courts), startAt: new Date(start).toISOString(), endAt: new Date(start + 30 * 60_000).toISOString() };
        res = await h.call<View>('PUT', `${base}/schedule/slots/${pick(matches)}`, { token: owner.token, body, headers: cmd(seen.version) });
      } else if (roll < 0.6) {
        res = await h.call<View>('POST', `${base}/schedule/generate`, { token: owner.token, body: { categoryIds: [categoryId], mode: 'sequential', startAt: `${DAY}T09:00:00Z` }, headers: cmd(seen.version) });
      } else if (roll < 0.8) {
        res = await h.call<View>('POST', `${base}/schedule/locks`, { token: owner.token, body: { matchIds: [pick(own)], locked: true }, headers: cmd(seen.version) });
      } else {
        res = await h.call<View>('POST', `${base}/schedule/publish`, { token: owner.token, body: { categoryId }, headers: cmd(seen.version) });
      }
      tally.set(res.status, (tally.get(res.status) ?? 0) + 1);
      expect(EXPECTED.has(res.status), `run ${run} seed ${seed}: ${res.status} ${JSON.stringify(res.body)}`).toBe(true);
      // Generate answers {venueDay, unscheduled}; the other commands answer the venue day itself.
      if (res.status === 200) accepted.push({ from: seen.version, view: (res.body as View & { venueDay?: View }).venueDay ?? res.body });
    }
  };
  await Promise.all(Array.from({ length: CLIENTS }, (_, i) => client(i)));

  const final = await read();
  const where = `run ${run} seed ${seed}`;
  // Every accepted command wrote exactly one version past the one it read, or changed nothing; no two wrote the same.
  for (const a of accepted) expect([a.from, a.from + 1], where).toContain(a.view.version);
  const changes = accepted.filter((a) => a.view.version === a.from + 1).map((a) => a.view.version);
  expect(new Set(changes).size, `${where}: two accepted commands wrote one version`).toBe(changes.length);
  expect(final.version, where).toBe(initial + changes.length);

  const span = (s: Slot): [number, number] => [Date.parse(s.startAt), Date.parse(s.endAt)];
  const slots = final.slots;
  for (let i = 0; i < slots.length; i += 1) {
    for (let j = i + 1; j < slots.length; j += 1) {
      const [a, b] = [slots[i], slots[j]];
      const [[as, ae], [bs, be]] = [span(a), span(b)];
      if (a.courtId === b.courtId) expect(as < be && bs < ae, `${where}: court overlap ${a.matchId} ${b.matchId}`).toBe(false);
      const shared = a.people.some((p) => b.people.some((q) => q.personId === p.personId));
      if (shared) {
        expect(as < be && bs < ae, `${where}: person overlap ${a.matchId} ${b.matchId}`).toBe(false);
        const gap = as >= be ? as - be : bs - ae;
        expect(gap, `${where}: rest breach ${a.matchId} ${b.matchId}`).toBeGreaterThanOrEqual(REST_MINUTES * 60_000);
      }
    }
  }
  // A slot seen locked or published in any accepted state is still there at the same court and time.
  const byId = new Map(slots.map((s) => [s.matchId, s]));
  for (const a of accepted) {
    for (const s of a.view.slots.filter((x) => x.locked || x.published)) {
      expect(byId.get(s.matchId), `${where}: fixed slot ${s.matchId} moved`).toMatchObject({ courtId: s.courtId, startAt: s.startAt, endAt: s.endAt });
    }
  }
};

describe('ledger race suite', () => {
  it(`keeps every invariant over ${RUNS} runs of ${CLIENTS} racing clients`, async () => {
    const base = Number(process.env.LEDGER_RACE_SEED ?? Date.now() % 1_000_000);
    for (let run = 0; run < RUNS; run += 1) await raceOnce(run, base + run);
    expect(tally.get(412) ?? 0, JSON.stringify([...tally])).toBeGreaterThan(0);
    expect(tally.get(200) ?? 0, JSON.stringify([...tally])).toBeGreaterThan(RUNS);
    console.info('ledger race statuses', Object.fromEntries(tally));
  }, 600_000);
});

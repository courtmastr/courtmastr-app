// @vitest-environment node
// Spec 03 PR 3b-1: the venue-day ledger item (conditional saves, owner tokens), plan copies on MatchState and their
// repair, and the venue-day read that shows another owner's slots only as busy blocks.
import { createLedger, type VenueDayLedger } from '@courtmastr/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import type { Table } from '../src/data/table';
import { transaction, TransactionConflictError, type Transaction } from '../src/data/transaction';
import { commitLedger, loadLedger, reconcilePlanCopies, saveLedger, tournamentToken, venueDayStart, writePlanCopies, type StoredLedger } from '../src/schedule/ledger-store';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCourt, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('ledger-store-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const DAY = '2026-12-05';
const now = (): string => new Date().toISOString();
const save = async (read: StoredLedger, next: VenueDayLedger, holders = read.holders): Promise<void> => {
  const tx = transaction(h.runtime.deps.table);
  saveLedger(tx, read, next, holders, now());
  await tx.commit();
};
const stateOf = async (t: string, matchId: string): Promise<Record<string, unknown> | undefined> =>
  (
    await h.runtime.deps.table.queryAll({
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :s)',
      ExpressionAttributeValues: { ':pk': keys.bracketPartition(t), ':s': 'S#' },
      ConsistentRead: true,
    })
  ).find((s) => s.apiMatchId === matchId);
const matchOf = async (t: string, matchId: string): Promise<Record<string, unknown>> => (await getMatch(h, owner, t, matchId)) as unknown as Record<string, unknown>;

describe('ledger item', () => {
  it('round-trips slots with owners and windows with display holders', async () => {
    const empty = await loadLedger(h.runtime.deps.table, 'venue-rt', DAY);
    expect(empty).toMatchObject({ exists: false, ledger: { version: 0, slots: {}, windows: [] } });
    const next: VenueDayLedger = {
      ...createLedger('venue-rt', DAY),
      version: 1,
      windowsVersion: 1,
      slots: {
        m1: { courtId: 'C1', start: 540, end: 570, flags: 'LP', categoryId: 'singles', personIds: ['p1', 'p2'], owner: 't:T1' },
        m2: { courtId: 'C2', start: 600, end: 630, flags: '', categoryId: 'doubles', personIds: [] },
      },
      windows: [{ id: 'w1', courtId: 'C1', holder: 'l:L1', start: 480, end: 720 }],
    };
    await save(empty, next, { w1: { kind: 'league', id: 'L1', name: 'Tuesday League' } });
    const read = await loadLedger(h.runtime.deps.table, 'venue-rt', DAY);
    expect(read.exists).toBe(true);
    expect(read.ledger).toEqual(next);
    expect(read.holders).toEqual({ w1: { kind: 'league', id: 'L1', name: 'Tuesday League' } });
  });

  it('refuses a save from a stale read with 409 STALE_WRITE', async () => {
    const first = await loadLedger(h.runtime.deps.table, 'venue-race', DAY);
    await save(first, { ...first.ledger, version: 1 });
    // A second writer that read before the first save: the item now exists, so attribute_not_exists fails.
    await expect(save(first, { ...first.ledger, version: 1 })).rejects.toMatchObject({ status: 409, code: 'STALE_WRITE' });
    const second = await loadLedger(h.runtime.deps.table, 'venue-race', DAY);
    await save(second, { ...second.ledger, version: 2 });
    await expect(save(second, { ...second.ledger, version: 2 })).rejects.toMatchObject({ status: 409, code: 'STALE_WRITE' });
  });

  it('refuses a window without a stored holder', async () => {
    const read = await loadLedger(h.runtime.deps.table, 'venue-nohold', DAY);
    const next = { ...read.ledger, version: 1, windows: [{ id: 'w9', courtId: 'C1', holder: 't:T1', start: 0, end: 60 }] };
    await expect(save(read, next, {})).rejects.toThrow(/without a stored holder/);
  });
});

describe('venueDayStart', () => {
  it('puts ledger minute 0 at venue-local midnight, also on DST change days', () => {
    expect(venueDayStart('2026-07-01', 'America/Chicago').toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(venueDayStart('2026-12-05', 'America/Chicago').toISOString()).toBe('2026-12-05T06:00:00.000Z');
    // Spring forward and fall back happen at 2 AM, after midnight: midnight keeps the offset of the day before.
    expect(venueDayStart('2026-03-08', 'America/Chicago').toISOString()).toBe('2026-03-08T06:00:00.000Z');
    expect(venueDayStart('2026-11-01', 'America/Chicago').toISOString()).toBe('2026-11-01T05:00:00.000Z');
    expect(venueDayStart('2026-12-05', 'UTC').toISOString()).toBe('2026-12-05T00:00:00.000Z');
  });
});

describe('plan copies', () => {
  it('copies the plan to its match, keeps the published copy, skips foreign owners and repairs a stale copy', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const ws = await workspace(h, owner, t, 4);
    const [a, b] = playable(await generate(h, owner, ws));
    const dayStart = venueDayStart(DAY, 'UTC');
    const before = createLedger('v', DAY);
    const next: VenueDayLedger = {
      ...before,
      version: 3,
      slots: {
        [a.id]: { courtId: 'C1', start: 540, end: 570, flags: 'P', categoryId: ws.categoryId, personIds: [], owner: tournamentToken(t) },
        [b.id]: { courtId: 'C2', start: 600, end: 630, flags: '', categoryId: ws.categoryId, personIds: [], owner: 'l:L1' },
      },
    };
    await writePlanCopies(h.runtime.deps.table, before, next, [a.id, b.id], dayStart, now());
    expect(await matchOf(t, a.id)).toMatchObject({ plannedStartAt: '2026-12-05T09:00:00.000Z', plannedEndAt: '2026-12-05T09:30:00.000Z', plannedCourtId: 'C1', scheduleStatus: 'published' });
    expect(await matchOf(t, b.id)).toMatchObject({ plannedStartAt: null });

    // Unpublished and moved: the draft copy changes, the published copy stays what people saw.
    const moved: VenueDayLedger = { ...next, version: 4, slots: { ...next.slots, [a.id]: { ...next.slots[a.id]!, start: 660, end: 690, flags: '' } } };
    await writePlanCopies(h.runtime.deps.table, next, moved, [a.id], dayStart, now());
    expect(await stateOf(t, a.id)).toMatchObject({
      planVer: 4,
      planDay: DAY,
      plannedStartAt: '2026-12-05T11:00:00.000Z',
      scheduleStatus: 'draft',
      publishedStartAt: '2026-12-05T09:00:00.000Z',
    });

    // An older ledger version never overwrites a newer copy.
    await writePlanCopies(h.runtime.deps.table, before, next, [a.id], dayStart, now());
    expect(await matchOf(t, a.id)).toMatchObject({ plannedStartAt: '2026-12-05T11:00:00.000Z' });

    // A crash after commit left version 6 uncopied: reconcile rewrites the stale copy.
    const later: VenueDayLedger = { ...moved, version: 6, slots: { [a.id]: { ...moved.slots[a.id]!, start: 720, end: 750 } } };
    const stale = { planVer: 4, planDay: DAY, plannedStartAt: '2026-12-05T11:00:00.000Z', plannedEndAt: '2026-12-05T11:30:00.000Z', plannedCourtId: 'C1', scheduleStatus: 'draft' };
    expect(await reconcilePlanCopies(h.runtime.deps.table, later, t, dayStart, new Map([[a.id, stale]]), now())).toEqual([a.id]);
    expect(await matchOf(t, a.id)).toMatchObject({ plannedStartAt: '2026-12-05T12:00:00.000Z' });

    // A slot removed after its copy was written: reconcile clears the copy.
    const gone: VenueDayLedger = { ...later, version: 7, slots: {} };
    expect(await reconcilePlanCopies(h.runtime.deps.table, gone, t, dayStart, new Map([[a.id, { planVer: 6, planDay: DAY }]]), now())).toEqual([a.id]);
    expect(await matchOf(t, a.id)).toMatchObject({ plannedStartAt: null, plannedCourtId: null });
    const cleared = (await stateOf(t, a.id))!;
    expect(cleared.publishedStartAt).toBeUndefined();
    expect(cleared.publishedCourtId).toBeUndefined();
  });

  it('moves a copy across days, where versions are counted per day', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    const [a] = playable(await generate(h, owner, await workspace(h, owner, t, 2)));
    const own = tournamentToken(t);
    const slot = { courtId: 'C1', start: 540, end: 570, flags: 'P', categoryId: 'c', personIds: [], owner: own };
    const dayA = { ...createLedger('v', '2026-12-05'), version: 12, slots: { [a!.id]: slot } };
    const dayB = { ...createLedger('v', '2026-12-06'), version: 3, slots: { [a!.id]: { ...slot, start: 600, end: 630 } } };
    await writePlanCopies(h.runtime.deps.table, createLedger('v', '2026-12-05'), dayA, [a!.id], venueDayStart('2026-12-05', 'UTC'), now());
    // Day B is only at version 3, yet its copy replaces day A's version 12.
    await writePlanCopies(h.runtime.deps.table, createLedger('v', '2026-12-06'), dayB, [a!.id], venueDayStart('2026-12-06', 'UTC'), now());
    expect(await stateOf(t, a!.id)).toMatchObject({ planDay: '2026-12-06', planVer: 3, plannedStartAt: '2026-12-06T10:00:00.000Z', publishedStartAt: '2026-12-06T10:00:00.000Z' });
    // Day A removing its slot afterwards leaves day B's copy alone.
    const goneA = { ...dayA, version: 13, slots: {} };
    await writePlanCopies(h.runtime.deps.table, dayA, goneA, [a!.id], venueDayStart('2026-12-05', 'UTC'), now());
    expect(await stateOf(t, a!.id)).toMatchObject({ planDay: '2026-12-06', plannedStartAt: '2026-12-06T10:00:00.000Z' });
    expect(await reconcilePlanCopies(h.runtime.deps.table, goneA, t, venueDayStart('2026-12-05', 'UTC'), new Map([[a!.id, { planVer: 3, planDay: '2026-12-06' }]]), now())).toEqual([]);
    // A copy planned on day A belongs to day A: day B's reconcile leaves it alone (commands refuse a second day).
    const copy = { planVer: 12, planDay: '2026-12-05', plannedStartAt: '2026-12-05T09:00:00.000Z', plannedEndAt: '2026-12-05T09:30:00.000Z', plannedCourtId: 'C1', scheduleStatus: 'published' };
    expect(await reconcilePlanCopies(h.runtime.deps.table, dayB, t, venueDayStart('2026-12-06', 'UTC'), new Map([[a!.id, copy]]), now())).toEqual([]);
    // Once day A cleared it, day B's reconcile repairs it.
    const cleared = { planVer: 13, planDay: '2026-12-05' };
    expect(await reconcilePlanCopies(h.runtime.deps.table, dayB, t, venueDayStart('2026-12-06', 'UTC'), new Map([[a!.id, cleared]]), now())).toEqual([a!.id]);
  });
});

describe('getTournamentVenueDay', () => {
  it("shows its own slots with people and another owner's only as busy blocks", async () => {
    const t = (await h.tournament(owner, orgId, { name: 'Winter Open', timezone: 'UTC' })).id;
    const other = (await h.tournament(owner, orgId, { name: 'Fall Classic' })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${other}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const hidden = (await h.tournament(owner, orgId, { name: 'Secret Draft Cup' })).id;
    const stranger = await h.user('ledger-store-stranger');
    const foreign = (await h.tournament(stranger, await h.org(stranger), { name: 'Other Org Open' })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${foreign}/state-transitions`, { token: stranger.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    await createCourt(h, owner, t, 1); // transition 3a: venue id = tournament id
    const ws = await workspace(h, owner, t, 4);
    const [a, b] = playable(await generate(h, owner, ws));
    const read = await loadLedger(h.runtime.deps.table, t, DAY);
    await save(read, {
      ...read.ledger,
      version: 1,
      slots: {
        [a.id]: { courtId: 'C1', start: 540, end: 570, flags: 'L', categoryId: ws.categoryId, personIds: [], owner: tournamentToken(t) },
        theirs: { courtId: 'C2', start: 540, end: 570, flags: '', categoryId: 'their-cat', personIds: ['secret-person'], owner: tournamentToken(other) },
        legacy: { courtId: 'C3', start: 600, end: 630, flags: '', categoryId: 'x', personIds: [] },
        drafted: { courtId: 'C4', start: 600, end: 630, flags: '', categoryId: 'x', personIds: [], owner: tournamentToken(hidden) },
        abroad: { courtId: 'C5', start: 600, end: 630, flags: '', categoryId: 'x', personIds: [], owner: tournamentToken(foreign) },
      },
    });

    interface View {
      venueId: string;
      version: number;
      slots: { matchId: string; locked: boolean; startAt: string; people: { personId: string; name: string }[] }[];
      busy: Record<string, unknown>[];
      unscheduled: string[];
      planConflicts: unknown[];
    }
    const res = expectStatus(await h.call<View>('GET', `/v1/tournaments/${t}/venue-days/${DAY}`, { token: owner.token }), 200);
    const body = res.body;
    expect(body).toMatchObject({ venueId: t, version: 1 });
    expect(body.slots).toEqual([expect.objectContaining({ matchId: a.id, locked: true, startAt: '2026-12-05T09:00:00.000Z' })]);
    expect(body.slots[0]!.people).toHaveLength(2);
    expect(body.busy).toEqual(
      expect.arrayContaining([
        { courtId: 'C2', startAt: '2026-12-05T09:00:00.000Z', endAt: '2026-12-05T09:30:00.000Z', holderName: 'Fall Classic' },
        { courtId: 'C3', startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T10:30:00.000Z', holderName: 'In use' },
        { courtId: 'C4', startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T10:30:00.000Z', holderName: 'In use' },
        { courtId: 'C5', startAt: '2026-12-05T10:00:00.000Z', endAt: '2026-12-05T10:30:00.000Z', holderName: 'In use' },
      ]),
    );
    expect(JSON.stringify(body)).not.toMatch(/Secret Draft Cup|Other Org Open/);
    expect(JSON.stringify(body)).not.toContain('secret-person');
    expect(JSON.stringify(body)).not.toContain('theirs');
    expect(body.unscheduled).toContain(b.id);
    expect(body.unscheduled).not.toContain(a.id);
    expect(body.planConflicts).toEqual([]);

    // The same person in the other event's overlapping slot: a conflict on our match, their match id hidden.
    const person = body.slots[0]!.people[0]!;
    const current = await loadLedger(h.runtime.deps.table, t, DAY);
    await save(current, { ...current.ledger, version: 2, slots: { ...current.ledger.slots, theirs: { ...current.ledger.slots.theirs!, personIds: [person.personId] } } });
    const again = expectStatus(await h.call<View>('GET', `/v1/tournaments/${t}/venue-days/${DAY}`, { token: owner.token }), 200).body;
    expect(again.planConflicts).toEqual([{ matchId: a.id, personId: person.personId, personName: person.name, conflictingMatchId: null, courtId: 'C1' }]);
    // Check-in staff could match a cross-event clash to a busy block and learn where the person plays: they see none.
    const desk = await h.user('ledger-store-checkin');
    expectStatus(await h.addMember(owner, t, desk, 'checkin'), 201);
    expect(expectStatus(await h.call<View>('GET', `/v1/tournaments/${t}/venue-days/${DAY}`, { token: desk.token }), 200).body.planConflicts).toEqual([]);
  });

  it('rejects a malformed day', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.call('GET', `/v1/tournaments/${t}/venue-days/2026-13-01`, { token: owner.token }), 400);
  });
});

describe('saveLedger size guard', () => {
  it('refuses a save that grows an oversized item, even without a new slot, and lets it shrink', () => {
    // About 360 KB of slots with long person ids: over the guard, under the item limit.
    const person = 'p'.repeat(60);
    const slots = Object.fromEntries(
      Array.from({ length: 700 }, (_, i) => [`m${i}`, { courtId: 'c1', start: 1, end: 2, flags: '', categoryId: 'c', personIds: Array.from({ length: 8 }, (_, k) => `${person}${k}`), owner: 't:t1' }]),
    );
    const read: StoredLedger = { ledger: { ...createLedger('v-big', DAY), version: 3, slots }, holders: {}, exists: true };
    const tx = transaction(h.runtime.deps.table);
    // Moving one slot to a later minute adds characters, not slots.
    const moved = { ...read.ledger, version: 4, slots: { ...slots, m0: { ...slots.m0!, start: 1000, end: 1030 } } };
    expect(() => saveLedger(tx, read, moved, {}, now())).toThrow(expect.objectContaining({ code: 'VENUE_DAY_FULL' }));
    const { m0: _gone, ...fewer } = slots;
    expect(() => saveLedger(tx, read, { ...read.ledger, version: 4, slots: fewer }, {}, now())).not.toThrow();
  });
});

describe('commitLedger under a simultaneous commit', () => {
  // DynamoDB cancels writers that hit the same items at the same instant with TransactionConflict, sometimes both of them.
  // Each loser must get STALE_WRITE (reload and retry), not the generic CONCURRENT_MODIFICATION (rehearsals A 2.race, B 1.race).
  const cancelling = (codes: string[]): Table =>
    Object.assign(Object.create(h.runtime.deps.table) as Table, {
      transactWrite: async (): Promise<never> => {
        throw Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) });
      },
    });
  const read: StoredLedger = { ledger: { ...createLedger('v-race', DAY), version: 2 }, holders: {}, exists: true };
  const command = (codes: string[]): Transaction => {
    const tx = transaction(cancelling(codes));
    saveLedger(tx, read, { ...read.ledger, version: 3 }, {}, now());
    tx.put({ PK: 'X', SK: 'Y' });
    return tx;
  };

  it('maps a TransactionConflict on the ledger or on any other item of the command to STALE_WRITE', async () => {
    await expect(commitLedger(command(['TransactionConflict', 'None']))).rejects.toMatchObject({ status: 409, code: 'STALE_WRITE' });
    await expect(commitLedger(command(['None', 'TransactionConflict']))).rejects.toMatchObject({ status: 409, code: 'STALE_WRITE' });
  });

  it('leaves a plain commit raising TransactionConflictError', async () => {
    await expect(command(['None', 'TransactionConflict']).commit()).rejects.toBeInstanceOf(TransactionConflictError);
  });
});

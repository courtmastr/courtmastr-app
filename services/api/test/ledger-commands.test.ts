// @vitest-environment node
// Spec 03 PR 3b-2: venue-day ledger commands. If-Match on the ledger version, conflicts reported whole, plan copies on
// MatchState, no-op commands that keep the version, and two tournaments at one org venue that see each other only as
// busy time: never a match id, a person or a window they could release.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RequestContext } from '../src/context';
import { keys } from '../src/data/keys';
import { transaction } from '../src/data/transaction';
import { putMatchState } from '../src/matches/courts';
import { loadMatchState } from '../src/matches/support';
import { bracketKeys } from '../src/data/bracket/scope';
import { loadLedger, MAX_LEDGER_SLOTS, saveLedger, tournamentToken, writePlanCopies } from '../src/schedule/ledger-store';
import { holderNamer } from '../src/schedule/venue-day';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, expectStatus, generate, getMatch, playable, workspace } from './support/workspace';

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('ledger-commands-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

const DAY = '2026-12-05';
const at = (hhmm: string): string => `${DAY}T${hhmm}:00.000Z`; // the venue runs on UTC

interface View {
  version: number;
  windows: { id: string; courtId: string; holderName: string; own: boolean }[];
  slots: { matchId: string; courtId: string; startAt: string; locked: boolean; published: boolean }[];
  busy: { courtId: string; startAt: string; endAt: string; holderName: string }[];
  unscheduled: string[];
}
interface Problem {
  code: string;
  conflicts?: { matchId: string; code: string; conflictingMatchId: string | null }[];
  holderName?: string;
  until?: string;
  matchIds?: string[];
}
type Reply = View & Problem;

let cupCounter = 0;
/** A tournament at an org venue (a new one with two courts unless given), with playable matches. */
const setup = async (venueId?: string): Promise<{ t: string; venueId: string; courts: string[]; categoryId: string; matches: string[] }> => {
  let venue = venueId;
  if (!venue) {
    venue = expectStatus(await h.call<{ id: string }>('POST', `/v1/orgs/${orgId}/venues`, { token: owner.token, body: { name: 'Ledger Hall', timezone: 'UTC' }, headers: cmd() }), 201).body.id;
    for (const n of [1, 2]) expectStatus(await h.call('POST', `/v1/orgs/${orgId}/venues/${venue}/courts`, { token: owner.token, body: { name: `Court ${n}`, number: n }, headers: cmd() }), 201);
  }
  cupCounter += 1;
  const t = (await h.tournament(owner, orgId, { name: `Cup ${cupCounter}` })).id;
  expectStatus(await h.call('PUT', `/v1/tournaments/${t}/venue`, { token: owner.token, body: { venueId: venue }, headers: cmd() }), 200);
  const courts = expectStatus(await h.call<{ courts: { id: string; number: number }[] }>('GET', `/v1/orgs/${orgId}/venues/${venue}`, { token: owner.token }), 200)
    .body.courts.sort((a, b) => a.number - b.number)
    .map((c) => c.id);
  const ws = await workspace(h, owner, t, 4);
  const matches = playable(await generate(h, owner, ws)).map((m) => m.id);
  return { t, venueId: venue, courts, categoryId: ws.categoryId, matches };
};

const base = (t: string): string => `/v1/tournaments/${t}/venue-days/${DAY}`;
const call = (method: string, path: string, version: number | undefined, body?: unknown, key?: string) =>
  h.call<Reply>(method, path, { token: owner.token, body, headers: cmd(version, key) });
const place = (t: string, matchId: string, version: number, courtId: string, start: string, end: string) =>
  call('PUT', `${base(t)}/schedule/slots/${matchId}`, version, { courtId, startAt: at(start), endAt: at(end) });

describe('placeScheduleSlot', () => {
  it('needs the ledger version, places a draft, copies the plan and replays by idempotency key', async () => {
    const { t, venueId, courts, matches } = await setup();
    const [a] = matches;
    expectStatus(await call('PUT', `${base(t)}/schedule/slots/${a}`, undefined, { courtId: courts[0], startAt: at('09:00'), endAt: at('09:30') }), 428);
    expectStatus(await place(t, a!, 3, courts[0]!, '09:00', '09:30'), 412);

    const key = uuid();
    const first = expectStatus(await call('PUT', `${base(t)}/schedule/slots/${a}`, 0, { courtId: courts[0], startAt: at('09:00'), endAt: at('09:30') }, key), 200);
    expect(first.headers.get('etag')).toBe('"1"');
    expect(first.body.slots).toEqual([expect.objectContaining({ matchId: a, courtId: courts[0], startAt: at('09:00'), locked: false, published: false })]);
    expect(first.body.unscheduled).not.toContain(a);
    expect(await getMatch(h, owner, t, a!)).toMatchObject({ plannedStartAt: at('09:00'), plannedCourtId: courts[0], scheduleStatus: 'draft' });

    const replay = expectStatus(await call('PUT', `${base(t)}/schedule/slots/${a}`, 0, { courtId: courts[0], startAt: at('09:00'), endAt: at('09:30') }, key), 200);
    expect(replay.body.version).toBe(1);
    // Placing it where it already is changes nothing and keeps the version.
    expect(expectStatus(await place(t, a!, 1, courts[0]!, '09:00', '09:30'), 200).headers.get('etag')).toBe('"1"');
    // The write bumped the use item's plan counter, which a venue switch conditions on.
    expect(Number((await h.runtime.deps.table.get(keys.venueUse(venueId, t), { consistent: true }))?.plans)).toBe(1);
  });

  it('refuses times off the venue day and courts of another venue', async () => {
    const { t, venueId, courts, matches } = await setup();
    // A day not on the calendar would roll over onto 3 March and overlap that day's ledger.
    const feb31 = '2026-02-31T09:00:00.000Z';
    for (const path of [`/v1/tournaments/${t}/venue-days/2026-02-31/windows`, `/v1/orgs/${orgId}/venues/${venueId}/days/2026-02-31/windows`]) {
      const res = await h.call<Problem>('POST', path, { token: owner.token, body: { courtId: courts[0], startAt: feb31, endAt: feb31, holder: { kind: 'external', name: 'Club' } }, headers: cmd(0) });
      expect(res.status).toBe(400);
    }
    expect(expectStatus(await h.call<Problem>('GET', `/v1/tournaments/${t}/venue-days/2026-02-31`, { token: owner.token }), 400).body.code).toBe('INVALID_VENUE_DAY');
    const off = await call('PUT', `${base(t)}/schedule/slots/${matches[0]}`, 0, { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' });
    expect(expectStatus(off, 422).body.code).toBe('OUTSIDE_VENUE_DAY');
    expect(expectStatus(await place(t, matches[0]!, 0, courts[0]!, '09:30', '09:00'), 422).body.code).toBe('INVALID_TIME_RANGE');
    expect(expectStatus(await place(t, matches[0]!, 0, 'no-court', '09:00', '09:30'), 404).body.code).toBe('COURT_NOT_FOUND');
  });

  it('reports a court overlap with the match it collides with', async () => {
    const { t, courts, matches } = await setup();
    const [a, b] = matches;
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    const res = expectStatus(await place(t, b!, 1, courts[0]!, '09:15', '09:45'), 409);
    expect(res.body.code).toBe('COURT_OVERLAP');
    expect(res.body.conflicts).toEqual([expect.objectContaining({ matchId: b, code: 'COURT_OVERLAP', conflictingMatchId: a })]);
  });

  it('plans a match on one venue day only and leaves the match version alone', async () => {
    const { t, courts, matches } = await setup();
    const [a] = matches;
    const version = (await getMatch(h, owner, t, a!)).version;
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    // A plan copy is not a match change: a scorer's If-Match on the match still holds.
    expect((await getMatch(h, owner, t, a!)).version).toBe(version);
    const next = `/v1/tournaments/${t}/venue-days/2026-12-06`;
    const other = await call('PUT', `${next}/schedule/slots/${a}`, 0, { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' });
    expect(expectStatus(other, 409).body.code).toBe('MATCH_PLANNED_ON_OTHER_DAY');
    expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${a}`, 1), 200);
    expectStatus(await call('PUT', `${next}/schedule/slots/${a}`, 0, { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' }), 200);
    expect(await getMatch(h, owner, t, a!)).toMatchObject({ plannedStartAt: '2026-12-06T09:00:00.000Z' });
  });

  it('holds the day claim without the plan copy, and a late copy from the old day cannot overwrite the new one', async () => {
    const { t, venueId, courts, matches } = await setup();
    const [a] = matches;
    const table = h.runtime.deps.table;
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    const ledgerA = (await loadLedger(table, venueId, DAY)).ledger;
    const ms = await loadMatchState(table, t, a!);
    const key = bracketKeys.matchState(t, ms.scope, ms.bracketMatchId);
    // The copy is not written yet (the window a check on the copy left open): the claim alone refuses the other day.
    await table.update({ Key: key, UpdateExpression: 'REMOVE planDay, planVer, plannedStartAt, plannedEndAt, plannedCourtId, scheduleStatus' });
    const next = `/v1/tournaments/${t}/venue-days/2026-12-06`;
    const onB = { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' };
    expect(expectStatus(await call('PUT', `${next}/schedule/slots/${a}`, 0, onB), 409).body.code).toBe('MATCH_PLANNED_ON_OTHER_DAY');

    expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${a}`, 1), 200);
    expectStatus(await call('PUT', `${next}/schedule/slots/${a}`, 0, onB), 200);
    // Day A's copy of version 1 arrives late: day B holds the claim, so the copy is refused.
    await writePlanCopies(table, ledgerA, ledgerA, [a!], new Date(at('00:00')), new Date().toISOString());
    expect(await getMatch(h, owner, t, a!)).toMatchObject({ plannedStartAt: '2026-12-06T09:00:00.000Z' });
  });

  it('treats a plan copy from before claims as the claim, and never strands a slot on removal', async () => {
    const { t, courts, matches } = await setup();
    const [a, b] = matches;
    const table = h.runtime.deps.table;
    const keyOf = async (id: string) => {
      const ms = await loadMatchState(table, t, id);
      return bracketKeys.matchState(t, ms.scope, ms.bracketMatchId);
    };
    const next = `/v1/tournaments/${t}/venue-days/2026-12-06`;
    const onB = { courtId: courts[0], startAt: '2026-12-06T09:00:00.000Z', endAt: '2026-12-06T09:30:00.000Z' };
    // Planned under PR 346: a copy for day A, no claim.
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    await table.update({ Key: await keyOf(a!), UpdateExpression: 'REMOVE planClaim' });
    expect(expectStatus(await call('PUT', `${next}/schedule/slots/${a}`, 0, onB), 409).body.code).toBe('MATCH_PLANNED_ON_OTHER_DAY');
    expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${a}`, 1), 200);
    expectStatus(await call('PUT', `${next}/schedule/slots/${a}`, 0, onB), 200);

    // A claim naming another day never blocks removing this day's slot, and is left as it is.
    expectStatus(await place(t, b!, 2, courts[1]!, '09:00', '09:30'), 200);
    await table.update({ Key: await keyOf(b!), UpdateExpression: 'SET planClaim = :d', ExpressionAttributeValues: { ':d': '2026-12-07' } });
    expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${b}`, 3), 200);
    expect((await table.get(await keyOf(b!), { consistent: true }))?.planClaim).toBe('2026-12-07');
  });

  it('refuses a new slot once the venue day holds the most it can', async () => {
    const { t, venueId, courts, matches } = await setup();
    const table = h.runtime.deps.table;
    const read = await loadLedger(table, venueId, DAY);
    const slots = Object.fromEntries(
      Array.from({ length: MAX_LEDGER_SLOTS }, (_, i) => [`x${i}`, { courtId: courts[1]!, start: i, end: i + 1, flags: '', categoryId: 'c', personIds: [], owner: 'x:filler' }]),
    );
    const tx = transaction(table);
    saveLedger(tx, read, { ...read.ledger, version: 1, slots }, read.holders, new Date().toISOString());
    await tx.commit();
    expect(expectStatus(await place(t, matches[0]!, 1, courts[0]!, '09:00', '09:30'), 409).body.code).toBe('VENUE_DAY_FULL');
  });
});

describe('locks, publish and remove', () => {
  it('locks a slot in place, publishes a category once and clears the copy on remove', async () => {
    const { t, courts, categoryId, matches } = await setup();
    const [a] = matches;
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    expect(expectStatus(await call('POST', `${base(t)}/schedule/locks`, 1, { matchIds: [a], locked: true }), 200).body.slots[0]).toMatchObject({ locked: true });
    expect(expectStatus(await place(t, a!, 2, courts[1]!, '10:00', '10:30'), 409).body.code).toBe('SCHEDULE_ASSIGNMENT_LOCKED');
    // Locking again is a no-op: same version.
    expect(expectStatus(await call('POST', `${base(t)}/schedule/locks`, 2, { matchIds: [a], locked: true }), 200).headers.get('etag')).toBe('"2"');
    expectStatus(await call('POST', `${base(t)}/schedule/locks`, 2, { matchIds: [a], locked: false }), 200);

    expect(expectStatus(await call('POST', `${base(t)}/schedule/publish`, 3, { categoryId }), 200).headers.get('etag')).toBe('"4"');
    expect(await getMatch(h, owner, t, a!)).toMatchObject({ scheduleStatus: 'published' });
    expect(expectStatus(await call('POST', `${base(t)}/schedule/publish`, 4, { categoryId }), 200).headers.get('etag')).toBe('"4"');
    expectStatus(await call('POST', `${base(t)}/schedule/unpublish`, 4, { categoryId }), 200);

    expect(expectStatus(await call('DELETE', `${base(t)}/schedule/slots/no-match`, 5), 404).body.code).toBe('SLOT_NOT_FOUND');
    const removed = expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${a}`, 5), 200);
    expect(removed.body.slots).toEqual([]);
    expect(removed.body.unscheduled).toContain(a);
    expect(await getMatch(h, owner, t, a!)).toMatchObject({ plannedStartAt: null, plannedCourtId: null });
  });

  it('keeps a cleared plan cleared when a match write from an older read lands', async () => {
    const { t, courts, categoryId, matches } = await setup();
    const [a] = matches;
    expectStatus(await place(t, a!, 0, courts[0]!, '09:00', '09:30'), 200);
    expectStatus(await call('POST', `${base(t)}/schedule/publish`, 1, { categoryId }), 200);
    const stale = await loadMatchState(h.runtime.deps.table, t, a!);
    expectStatus(await call('POST', `${base(t)}/schedule/unpublish`, 2, { categoryId }), 200);
    expectStatus(await call('DELETE', `${base(t)}/schedule/slots/${a}`, 3), 200);
    // A desk write built from the read before the removal: plan copies left ver alone, so its condition still holds.
    const tx = transaction(h.runtime.deps.table);
    const ctx = { ifMatch: null, now: new Date(), scoreEvent: null } as unknown as RequestContext;
    putMatchState(tx, stale, { ...stale, calledCourtId: courts[1] }, ctx);
    await tx.commit();
    const after = await loadMatchState(h.runtime.deps.table, t, a!);
    expect(after).toMatchObject({ calledCourtId: courts[1], ver: stale.ver + 1 });
    expect(after.plannedStartAt).toBeUndefined();
    expect(after.publishedStartAt).toBeUndefined();
    expect(after.scheduleStatus).toBeUndefined();
  });
});

describe('two tournaments at one venue', () => {
  it('see each other only as busy time and cannot touch the other side', async () => {
    const first = await setup();
    const second = await setup(first.venueId);
    const [a] = first.matches;
    const [b] = second.matches;
    expectStatus(await place(first.t, a!, 0, first.courts[0]!, '09:00', '09:30'), 200);

    const clash = expectStatus(await place(second.t, b!, 1, first.courts[0]!, '09:15', '09:45'), 409);
    expect(clash.body.conflicts).toEqual([expect.objectContaining({ code: 'COURT_OVERLAP', conflictingMatchId: null })]);
    expect(JSON.stringify(clash.body)).not.toContain(a!);

    // Another event's match is not a slot here: remove, lock and place all answer 404.
    expectStatus(await call('DELETE', `${base(second.t)}/schedule/slots/${a}`, 1), 404);
    expectStatus(await call('POST', `${base(second.t)}/schedule/locks`, 1, { matchIds: [a], locked: true }), 404);
    expectStatus(await place(second.t, a!, 1, first.courts[1]!, '11:00', '11:30'), 404);

    expectStatus(await call('POST', `${base(second.t)}/schedule/locks`, 1, { matchIds: [a], locked: false }), 404);
    expectStatus(await call('POST', `${base(second.t)}/schedule/publish`, 1, { categoryId: first.categoryId }), 404);
    expectStatus(await call('POST', `${base(second.t)}/schedule/unpublish`, 1, { categoryId: first.categoryId }), 404);

    const view = expectStatus(await call('GET', base(second.t), undefined), 200).body;
    expect(view.slots).toEqual([]);
    expect(view.busy).toEqual([{ courtId: first.courts[0], startAt: at('09:00'), endAt: at('09:30'), holderName: 'In use' }]);
  });

  it("report a person clash with another event at our own court, without its court or end time", async () => {
    const first = await setup();
    const second = await setup(first.venueId);
    const [a] = first.matches;
    expectStatus(await place(first.t, a!, 0, first.courts[0]!, '09:00', '09:30'), 200);
    // The other event plans a match with one of our people on court 2 at 10:00 (as a shared player would).
    const read = await loadLedger(h.runtime.deps.table, first.venueId, DAY);
    const tx = transaction(h.runtime.deps.table);
    const person = read.ledger.slots[a!]!.personIds[0]!;
    const theirs = { courtId: first.courts[1]!, start: 600, end: 630, flags: '', categoryId: 'their-cat', personIds: [person], owner: tournamentToken(second.t) };
    saveLedger(tx, read, { ...read.ledger, version: 2, slots: { ...read.ledger.slots, theirs } }, read.holders, new Date().toISOString());
    await tx.commit();

    const clash = expectStatus(await place(first.t, a!, 2, first.courts[0]!, '10:15', '10:45'), 409);
    expect(clash.body.conflicts).toEqual([
      expect.objectContaining({ matchId: a, code: 'PLAYER_OVERLAP', conflictingMatchId: null, courtId: first.courts[0], personId: person, nextFreeAt: null }),
    ]);
    expect(JSON.stringify(clash.body)).not.toContain(first.courts[1]!);
  });

  it('book court windows that never overlap, and release only their own', async () => {
    const first = await setup();
    const second = await setup(first.venueId);
    const booked = expectStatus(await call('POST', `${base(first.t)}/windows`, 0, { courtId: first.courts[0], startAt: at('09:00'), endAt: at('12:00') }), 200);
    const windowId = booked.body.windows[0]!.id;
    expect(booked.body.windows[0]).toMatchObject({ courtId: first.courts[0], own: true });

    const refused = expectStatus(await call('POST', `${base(second.t)}/windows`, 1, { courtId: first.courts[0], startAt: at('11:00'), endAt: at('13:00') }), 409);
    // The first event is not published, so it is not named.
    expect(refused.body).toMatchObject({ code: 'COURT_WINDOW_CONFLICT', holderName: 'In use', until: at('12:00') });
    expectStatus(await call('POST', `${base(second.t)}/windows`, 1, { courtId: first.courts[0], startAt: at('12:00'), endAt: at('13:00') }), 200);
    expectStatus(await call('DELETE', `${base(second.t)}/windows/${windowId}`, 2), 404);

    // The first event plans a match inside its own window, so the window cannot go until the match moves.
    expectStatus(await place(first.t, first.matches[0]!, 2, first.courts[0]!, '09:00', '09:30'), 200);
    expect(expectStatus(await call('DELETE', `${base(first.t)}/windows/${windowId}`, 3), 409).body).toMatchObject({ code: 'OUTSIDE_WINDOW', matchIds: [first.matches[0]] });
    expectStatus(await call('DELETE', `${base(first.t)}/schedule/slots/${first.matches[0]}`, 3), 200);
    const released = expectStatus(await call('DELETE', `${base(first.t)}/windows/${windowId}`, 4), 200);
    expect(released.body.windows.map((w) => w.own)).toEqual([false]);

    // A window never covers another event's planned match.
    expectStatus(await place(first.t, first.matches[1]!, 5, first.courts[1]!, '10:00', '10:30'), 200);
    const covered = expectStatus(await call('POST', `${base(second.t)}/windows`, 6, { courtId: first.courts[1], startAt: at('09:00'), endAt: at('12:00') }), 409);
    expect(covered.body).toMatchObject({ code: 'COURT_WINDOW_CONFLICT', holderName: 'In use', until: at('10:30') });
  });
});

describe('org venue day', () => {
  interface Overview {
    version: number;
    windows: { id: string; courtId: string; holder: { kind: string; id: string; name: string } }[];
    busy: { courtId: string; startAt: string; endAt: string; holderName: string }[];
  }
  const orgCall = (method: string, path: string, version: number | undefined, body?: unknown) =>
    h.call<Overview & Problem>(method, path, { token: owner.token, body, headers: cmd(version) });

  it('shows every holder, books and releases league and outside windows, and leaves tournament windows to the tournament', async () => {
    const { t, venueId, courts, matches } = await setup();
    const day = `/v1/orgs/${orgId}/venues/${venueId}/days/${DAY}`;
    expectStatus(await place(t, matches[0]!, 0, courts[0]!, '09:00', '09:30'), 200);
    const own = expectStatus(await call('POST', `${base(t)}/windows`, 1, { courtId: courts[0], startAt: at('09:00'), endAt: at('12:00') }), 200).body.windows[0]!.id;

    const read = expectStatus(await orgCall('GET', day, undefined), 200);
    expect(read.headers.get('etag')).toBe('"2"');
    const name = (await h.runtime.deps.repos.tournaments.get(t))!.name;
    expect(read.body.windows).toEqual([expect.objectContaining({ id: own, holder: { kind: 'tournament', id: t, name } })]);
    expect(read.body.busy).toEqual([{ courtId: courts[0], startAt: at('09:00'), endAt: at('09:30'), holderName: name }]);
    expect(JSON.stringify(read.body)).not.toContain(matches[0]!);

    const club = { courtId: courts[0], startAt: at('11:00'), endAt: at('13:00'), holder: { kind: 'external', name: 'River Club' } };
    expectStatus(await orgCall('POST', `${day}/windows`, undefined, club), 428);
    expect(expectStatus(await orgCall('POST', `${day}/windows`, 2, club), 409).body).toMatchObject({ code: 'COURT_WINDOW_CONFLICT', holderName: name, until: at('12:00') });
    const booked = expectStatus(await orgCall('POST', `${day}/windows`, 2, { ...club, startAt: at('12:00') }), 200);
    expect(booked.headers.get('etag')).toBe('"3"');
    const clubWindow = booked.body.windows.find((w) => w.holder.kind === 'external')!;
    expect(clubWindow.holder).toMatchObject({ kind: 'external', name: 'River Club' });
    // A group with a similar name is another holder, and may not overlap the first; the first rebooks by its id.
    const lookalike = { courtId: courts[1], startAt: at('14:00'), endAt: at('16:00'), holder: { kind: 'external', name: 'river club!' } };
    expectStatus(await orgCall('POST', `${day}/windows`, 3, lookalike), 200);
    expect(expectStatus(await orgCall('POST', `${day}/windows`, 4, { ...lookalike, startAt: at('15:00'), endAt: at('17:00'), holder: { kind: 'external', id: clubWindow.holder.id } }), 409).body.code).toBe('COURT_WINDOW_CONFLICT');
    const rebooked = expectStatus(await orgCall('POST', `${day}/windows`, 4, { ...lookalike, startAt: at('16:00'), endAt: at('17:00'), holder: { kind: 'external', id: clubWindow.holder.id } }), 200);
    expect(rebooked.body.windows.filter((w) => w.holder.id === clubWindow.holder.id)).toHaveLength(2);
    expect(expectStatus(await orgCall('POST', `${day}/windows`, 5, { ...lookalike, startAt: at('18:00'), endAt: at('19:00'), holder: { kind: 'external', id: 'made-up' } }), 422).body.code).toBe('INVALID_HOLDER');
    // The tournament sees the outside group only as "In use".
    expect(expectStatus(await call('POST', `${base(t)}/windows`, 5, { courtId: courts[0], startAt: at('12:30'), endAt: at('14:00') }), 409).body).toMatchObject({ holderName: 'In use' });

    expect(expectStatus(await orgCall('POST', `${day}/windows`, 5, { ...club, courtId: courts[1], holder: { kind: 'league', id: t } }), 422).body.code).toBe('INVALID_HOLDER');
    expect(expectStatus(await orgCall('DELETE', `${day}/windows/${own}`, 5), 409).body.code).toBe('WINDOW_HELD_BY_TOURNAMENT');
    expectStatus(await orgCall('DELETE', `${day}/windows/no-window`, 5), 404);
    const released = expectStatus(await orgCall('DELETE', `${day}/windows/${clubWindow.id}`, 5), 200);
    expect(released.body.windows.map((w) => w.id)).not.toContain(clubWindow.id);
  });

  it("leaves a tournament's own transition venue out of the org routes", async () => {
    const t = (await h.tournament(owner, orgId, { name: 'Own hall cup' })).id;
    expectStatus(await workspace(h, owner, t, 2).then(() => h.call('GET', `/v1/tournaments/${t}/courts`, { token: owner.token })), 200);
    expect((await h.runtime.deps.repos.venues.get(t))?.orgId).toBe(orgId);
    expect(expectStatus(await orgCall('GET', `/v1/orgs/${orgId}/venues/${t}/days/${DAY}`, undefined), 404).body.code).toBe('VENUE_NOT_FOUND');
  });

  it('books a window for a league of the org under the league name', async () => {
    const { venueId, courts } = await setup();
    const league = await h.tournament(owner, orgId, { name: 'Winter League', kind: 'league' });
    const res = expectStatus(
      await orgCall('POST', `/v1/orgs/${orgId}/venues/${venueId}/days/${DAY}/windows`, 0, { courtId: courts[1], startAt: at('18:00'), endAt: at('21:00'), holder: { kind: 'league', id: league.id, name: 'ignored' } }),
      200,
    );
    expect(res.body.windows[0]!.holder).toEqual({ kind: 'league', id: league.id, name: 'Winter League' });
  });

  it('a tournament refused by a league window sees the league name; other holders still read "In use" (Rehearsal B 1.3)', async () => {
    const { t, venueId, courts } = await setup();
    const league = await h.tournament(owner, orgId, { name: 'Thursday League', kind: 'league' });
    const day = `/v1/orgs/${orgId}/venues/${venueId}/days/${DAY}`;
    expectStatus(await orgCall('POST', `${day}/windows`, 0, { courtId: courts[1], startAt: at('19:00'), endAt: at('20:30'), holder: { kind: 'league', id: league.id } }), 200);
    const refused = expectStatus(await call('POST', `${base(t)}/windows`, 1, { courtId: courts[1], startAt: at('19:30'), endAt: at('20:30') }), 409).body;
    expect(refused).toMatchObject({ code: 'COURT_WINDOW_CONFLICT', holderName: 'Thursday League', until: at('20:30') });
    const view = expectStatus(await call('GET', `${base(t)}`, undefined), 200).body;
    expect(JSON.stringify(view)).toContain('Thursday League');

    // Unit rule: a league or tournament of another org (a stored league name too), and an unpublished tournament's slot, stay "In use".
    const other = await h.user('ledger-other-org');
    const otherOrg = await h.org(other);
    const foreign = await h.tournament(other, otherOrg, { name: 'Foreign Cup' });
    const draft = await h.tournament(owner, orgId, { name: 'Draft Cup' });
    const foreignLeague = await h.tournament(other, otherOrg, { name: 'Foreign League', kind: 'league' });
    const draftLeague = await h.tournament(owner, orgId, { name: 'Quiet League', kind: 'league' });
    const tournament = (await h.runtime.deps.repos.tournaments.get(t))!;
    const ctx = { deps: h.runtime.deps } as unknown as RequestContext;
    // The foreign one is public: it is hidden for its org, not its status. The draft one is of this org, but a draft.
    const getMany = h.runtime.deps.repos.tournaments.getMany.bind(h.runtime.deps.repos.tournaments);
    const publicForeign = { ...ctx, deps: { ...h.runtime.deps, repos: { ...h.runtime.deps.repos, tournaments: { getMany: async (ids: string[]) => (await getMany(ids)).map((x) => (x.id === foreign.id ? { ...x, status: 'active' } : x)) } } } } as unknown as RequestContext;
    expect((await h.runtime.deps.repos.tournaments.get(draft.id))?.status).toBe('draft');
    const nameOf = await holderNamer(publicForeign, tournament, [`l:${foreign.id}`, `t:${foreign.id}`, `t:${draft.id}`, 'x:river-club'], {
      w1: { kind: 'external', id: 'river-club', name: 'River Club' },
      w2: { kind: 'league', id: foreignLeague.id, name: 'Foreign League' },
      w3: { kind: 'league', id: draftLeague.id, name: 'Quiet League' },
    });
    expect([`l:${foreign.id}`, `t:${foreign.id}`, `t:${draft.id}`, 'x:river-club', `l:${foreignLeague.id}`, undefined].map(nameOf)).toEqual(['In use', 'In use', 'In use', 'In use', 'In use', 'In use']);
    // A league window of this org is named by the org's booking, published or not.
    expect((await h.runtime.deps.repos.tournaments.get(draftLeague.id))?.status).toBe('draft');
    expect(nameOf(`l:${draftLeague.id}`)).toBe('Quiet League');
  });
});

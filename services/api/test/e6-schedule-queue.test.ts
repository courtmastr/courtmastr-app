// @vitest-environment node
// The rest of E6 through the HTTP shim: schedule read/publish/clear and per-match slots, the waiting queue (ready,
// announce, delay, reorder, reset), TBD rows, standings and the leaderboard, the match timeline, the consistency
// check, the REST_TIME and NOT_CHECKED_IN blockers, the offline outbox replay (submitScoreEvents) and the Me
// notification operations.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, completeWith, createCourt, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

interface Problem {
  readonly code: string;
  readonly blockers?: { code: string; soft: boolean }[];
  readonly [extra: string]: unknown;
}

interface EventResult {
  readonly eventId: string;
  readonly status: 'applied' | 'duplicate' | 'stale' | 'rejected';
  readonly code?: string;
  readonly matchVersion?: number;
}

let h: Harness;
let owner: TestUser;
let scorekeeper: TestUser;
let player: TestUser;
let orgId: string;
let tournamentId: string;
let courtNumber = 0;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('e6b-owner');
  scorekeeper = await h.user('e6b-scorekeeper');
  player = await h.user('e6b-player');
  orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } })).id;
  expectStatus(await h.addMember(owner, tournamentId, scorekeeper, 'scorekeeper'), 201);
});

afterAll(async () => {
  await h.close();
});

const base = (t = tournamentId): string => `/v1/tournaments/${t}`;
const newCourt = (t = tournamentId): Promise<string> => createCourt(h, owner, t, ++courtNumber);

const assign = async (matchId: string, courtId: string, options: { t?: string; force?: boolean } = {}) => {
  const t = options.t ?? tournamentId;
  const current = await getMatch(h, owner, t, matchId);
  return h.call<{ match: MatchView; overriddenBlockers?: { code: string }[] }>('PUT', `${base(t)}/matches/${matchId}/court-assignment`, {
    token: owner.token,
    body: { courtId, ...(options.force !== undefined ? { force: options.force } : {}), ...(options.force ? { overrideReason: 'Referee approved' } : {}) },
    headers: cmd(current.version),
  });
};

const semis = async (t = tournamentId) => {
  const ws = await workspace(h, owner, t, 4, { seeded: true });
  const bracket = await generate(h, owner, ws);
  const [semi1, semi2] = bracket.matches.filter((m) => m.round === 1);
  const final = bracket.matches.find((m) => m.round === 2) as MatchView;
  return { ws, bracket, semi1, semi2, final };
};

describe('schedule', () => {
  it('reads, publishes, edits one slot, unschedules and clears', async () => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    const [c1, c2] = [await newCourt(), await newCourt()];
    const generated = expectStatus(
      await h.call<{ scheduleVersion: number }>('POST', `${base()}/schedule`, {
        token: owner.token,
        body: { categoryIds: [ws.categoryId], courtIds: [c1, c2], startTime: '2026-12-05T09:00:00Z', matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 },
        headers: cmd(),
      }),
      200,
    ).body;

    const page = expectStatus(await h.call<{ items: MatchView[]; scheduleVersion: number | null }>('GET', `${base()}/schedule?categoryId=${ws.categoryId}&limit=100`, { token: scorekeeper.token }), 200).body;
    expect(page.items).toHaveLength(6);
    expect(page.scheduleVersion).toBe(generated.scheduleVersion);
    const starts = page.items.map((m) => m.plannedStartAt as string);
    expect(starts).toEqual([...starts].sort());

    // scheduleVersion is accepted and ignored (spec 03): an older one publishes too, and comes back as sent.
    const published = expectStatus(
      await h.call<{ publishedCount: number; scheduleVersion: number }>('POST', `${base()}/schedule/publish`, { token: owner.token, body: { categoryIds: [ws.categoryId], scheduleVersion: generated.scheduleVersion - 1 }, headers: cmd() }),
      200,
    ).body;
    expect(published).toMatchObject({ publishedCount: 6, scheduleVersion: generated.scheduleVersion - 1 });
    const publishedPage = expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base()}/schedule?categoryId=${ws.categoryId}&scheduleStatus=published&limit=100`, { token: owner.token }), 200).body;
    expect(publishedPage.items).toHaveLength(6);
    expect(publishedPage.items.every((m) => m.scheduleStatus === 'published')).toBe(true);
    // ARCH-10: the published schedule as coarse court blocks, one per court for back-to-back matches.
    const blocks = expectStatus(
      await h.call<{ items: { courtId: string; startAt: string; endAt: string; matchCount: number }[] }>('GET', `${base()}/court-blocks?padMinutes=10`, { token: owner.token }),
      200,
    ).body.items;
    // The generator plans courts too: each block holds only its own court's matches.
    expect([c1, c2].every((c) => blocks.some((b) => b.courtId === c))).toBe(true);
    expect(blocks.reduce((n, b) => n + b.matchCount, 0)).toBe(6);
    expect(blocks.every((b) => b.startAt === new Date(Date.parse('2026-12-05T09:00:00Z') - 10 * 60_000).toISOString())).toBe(true);
    const split = expectStatus(await h.call<{ items: unknown[] }>('GET', `${base()}/court-blocks?padMinutes=0&mergeGapMinutes=0`, { token: owner.token }), 200).body.items;
    expect(split.length).toBeGreaterThanOrEqual(blocks.length);
    const nothingLeft = await h.call<Problem>('POST', `${base()}/schedule/publish`, { token: owner.token, body: { categoryIds: [ws.categoryId], scheduleVersion: generated.scheduleVersion }, headers: cmd() });
    expect(nothingLeft.body.code).toBe('NO_DRAFT_SCHEDULE');

    // Moving one published slot sends it back to draft with a recomputed end time.
    const target = bracket.matches[0];
    const before = await getMatch(h, owner, tournamentId, target.id);
    const moved = expectStatus(
      await h.call<MatchView>('PATCH', `${base()}/matches/${target.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-05T15:00:00Z', plannedCourtId: c2, lockedTime: true }, headers: cmd(before.version) }),
      200,
    ).body;
    expect(moved.plannedStartAt).toBe('2026-12-05T15:00:00.000Z');
    expect(moved.plannedCourtId).toBe(c2);
    expect(moved.lockedTime).toBe(true);
    expect(moved.scheduleStatus).toBe('draft');
    expect(moved.publishedAt).toBeNull();
    const badCourt = await h.call('PATCH', `${base()}/matches/${target.id}/schedule`, { token: owner.token, body: { plannedCourtId: 'nocourt' }, headers: cmd(moved.version) });
    expect(badCourt.status).toBe(422);

    const unscheduled = expectStatus(await h.call<MatchView>('DELETE', `${base()}/matches/${target.id}/schedule`, { token: owner.token, headers: cmd(moved.version) }), 200).body;
    expect(unscheduled.plannedStartAt).toBeNull();
    expect(unscheduled.scheduleStatus).toBeNull();

    // Clear: drafts only by default; includePublished clears the rest.
    expectStatus(await h.call('DELETE', `${base()}/schedule?categoryId=${ws.categoryId}`, { token: owner.token, headers: cmd() }), 204);
    expect(expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base()}/schedule?categoryId=${ws.categoryId}&limit=100`, { token: owner.token }), 200).body.items).toHaveLength(5);
    expectStatus(await h.call('DELETE', `${base()}/schedule?categoryId=${ws.categoryId}&includePublished=true`, { token: owner.token, headers: cmd() }), 204);
    expect(expectStatus(await h.call<{ items: MatchView[]; scheduleVersion: number | null }>('GET', `${base()}/schedule?categoryId=${ws.categoryId}`, { token: owner.token }), 200).body).toMatchObject({ items: [], scheduleVersion: null });

    expect((await h.call('POST', `${base()}/schedule/publish`, { token: scorekeeper.token, body: { scheduleVersion: 1 }, headers: cmd() })).status).toBe(403);
  });

  it('T-09: plans a knockout final after both semi-finals plus the rest time, also while a semi-final is on court', async () => {
    // The test runs on a pinned clock: the plan below is dated, and the second half depends on when semi-final 1 starts.
    let shiftedMs = 0;
    const pinClock = (iso: string): void => {
      const delta = Date.parse(iso) - h.clock.now().getTime();
      h.clock.advance(delta / 1000);
      shiftedMs += delta;
    };
    pinClock('2026-12-05T15:00:00Z');
    try {
      const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 15 } })).id;
      const { ws, semi1, semi2, final } = await semis(t);
      const courts = [await newCourt(t), await newCourt(t), await newCourt(t), await newCourt(t)];
      const first = expectStatus(
        await h.call<{ scheduledCount: number; waitedForFeeders: number; minRestTimeMinutes: number }>('POST', `${base(t)}/schedule`, {
          token: owner.token,
          body: { categoryIds: [ws.categoryId], courtIds: courts, startTime: '2026-12-05T15:45:00Z', matchDurationMinutes: 30, bufferMinutes: 5 },
          headers: cmd(),
        }),
        200,
      ).body;
      expect(first).toMatchObject({ scheduledCount: 3, waitedForFeeders: 1, minRestTimeMinutes: 15 });
      const planned = async (id: string) => (await getMatch(h, owner, t, id)).plannedStartAt as string;
      expect(await planned(semi1.id)).toBe('2026-12-05T15:45:00.000Z');
      expect(await planned(semi2.id)).toBe('2026-12-05T15:45:00.000Z');
      // Both semis end 16:15, plus 15 minutes of rest: 16:30 at the earliest. Since spec 03 the planner books real court
      // slots of match plus buffer (35 minutes from 15:45), so the final takes the next free one at 16:55, not 16:30.
      expect(await planned(final.id)).toBe('2026-12-05T16:55:00.000Z');
      // The invariants behind that time: the final starts after both semis end plus rest, no court holds two slots at
      // once, and no participant is in two slots at once.
      const rows = await Promise.all([semi1, semi2, final].map(async (m) => {
        const v = await getMatch(h, owner, t, m.id);
        return { court: v.plannedCourtId, start: Date.parse(v.plannedStartAt as string), end: Date.parse(v.plannedEndAt as string), who: [v.participant1Id, v.participant2Id].filter(Boolean) };
      }));
      const [s1, s2, f] = rows;
      expect(f.start).toBeGreaterThanOrEqual(Math.max(s1.end, s2.end) + 15 * 60_000);
      for (const [a, b] of [[s1, s2], [s1, f], [s2, f]] as const) {
        const overlap = a.start < b.end && b.start < a.end;
        if (overlap) expect(a.court).not.toBe(b.court);
        if (overlap) expect(a.who.some((p) => b.who.includes(p))).toBe(false);
      }

      // Semi-final 2 is finished and semi-final 1 starts late, at 16:20, after its planned 16:15 end. The re-run must
      // wait for semi-final 1's estimated end (start + 30 min = 16:50) plus the rest time: 17:05 at the earliest, not
      // its stale planned end plus rest (16:30), even though the run starts now and a court is free.
      expectStatus(await completeWith(h, owner, t, semi2), 200);
      expectStatus(await assign(semi1.id, courts[0], { t, force: true }), 200);
      pinClock('2026-12-05T16:20:00Z');
      const current = await getMatch(h, owner, t, semi1.id);
      expectStatus(await h.call('POST', `${base(t)}/matches/${semi1.id}/start`, { token: owner.token, body: {}, headers: cmd(current.version) }), 200);
      const now = h.clock.now().getTime();
      expectStatus(
        await h.call('POST', `${base(t)}/schedule`, {
          token: owner.token,
          body: { categoryIds: [ws.categoryId], courtIds: courts, startTime: new Date(now).toISOString(), matchDurationMinutes: 30, bufferMinutes: 5 },
          headers: cmd(),
        }),
        200,
      );
      const startedAt = Date.parse(((await getMatch(h, owner, t, semi1.id)) as { startedAt?: string }).startedAt as string);
      expect(Date.parse(await planned(final.id))).toBeGreaterThanOrEqual(Math.max(now, startedAt + 30 * 60_000) + 15 * 60_000 - 1000);
      expect(Date.parse(await planned(final.id))).toBeGreaterThanOrEqual(Date.parse('2026-12-05T17:05:00Z'));
    } finally {
      h.clock.advance(-shiftedMs / 1000);
    }
  });

  it('regeneration keeps locked and published slots and plans the rest around them', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const ws = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    await generate(h, owner, ws);
    const courts = [await newCourt(t), await newCourt(t)];
    const body = { categoryIds: [ws.categoryId], courtIds: courts, matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 };
    const first = expectStatus(await h.call<{ scheduleVersion: number }>('POST', `${base(t)}/schedule`, { token: owner.token, body: { ...body, startTime: '2026-12-05T09:00:00Z' }, headers: cmd() }), 200).body;
    expectStatus(await h.call('POST', `${base(t)}/schedule/publish`, { token: owner.token, body: { categoryIds: [ws.categoryId], scheduleVersion: first.scheduleVersion }, headers: cmd() }), 200);
    const page = async (): Promise<MatchView[]> => expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base(t)}/schedule?categoryId=${ws.categoryId}&limit=100`, { token: owner.token }), 200).body.items;
    // Round 3 (09:40): one match locked at 08:00, the other moved to 15:00 as a plain draft; rounds 1-2 stay published.
    const [locked, draft] = (await page()).filter((m) => m.plannedStartAt === '2026-12-05T09:40:00.000Z');
    const lockedNow = expectStatus(
      await h.call<MatchView>('PATCH', `${base(t)}/matches/${locked.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-05T08:00:00Z', lockedTime: true }, headers: cmd(locked.version) }),
      200,
    ).body;
    expectStatus(await h.call('PATCH', `${base(t)}/matches/${draft.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-05T15:00:00Z' }, headers: cmd(draft.version) }), 200);
    const before = await page();
    const published = before.filter((m) => m.scheduleStatus === 'published');
    expect(published).toHaveLength(4);

    expectStatus(await h.call('POST', `${base(t)}/schedule`, { token: owner.token, body: { ...body, startTime: '2026-12-05T08:00:00Z' }, headers: cmd() }), 200);
    const after = new Map((await page()).map((m) => [m.id, m]));
    for (const m of published) expect(after.get(m.id)).toMatchObject({ plannedStartAt: m.plannedStartAt, scheduleStatus: 'published', version: m.version });
    expect(after.get(locked.id)).toMatchObject({ plannedStartAt: '2026-12-05T08:00:00.000Z', lockedTime: true, scheduleStatus: 'draft', version: lockedNow.version });
    expect(after.get(draft.id)?.plannedStartAt).not.toBe('2026-12-05T15:00:00.000Z');
    // No instant has more matches than courts, and nobody plays twice at once.
    const rows = [...after.values()].map((m) => ({ m, start: Date.parse(m.plannedStartAt as string), end: Date.parse(m.plannedEndAt as string) }));
    for (const a of rows) {
      const overlapping = rows.filter((b) => b.start < a.end && a.start < b.end);
      expect(overlapping.length).toBeLessThanOrEqual(courts.length);
      const players = overlapping.flatMap((b) => [b.m.participant1Id, b.m.participant2Id]);
      expect(new Set(players).size).toBe(players.length);
    }
  });

  /** Most planned matches of the tournament at any one instant (an end equal to a start does not overlap). */
  const peakConcurrency = async (t: string): Promise<number> => {
    const items = expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base(t)}/schedule?limit=100`, { token: owner.token }), 200).body.items;
    const rows = items.map((m) => ({ start: Date.parse(m.plannedStartAt as string), end: Date.parse(m.plannedEndAt as string) }));
    return Math.max(0, ...rows.map((a) => rows.filter((b) => b.start <= a.start && a.start < b.end).length));
  };
  const scheduleBody = (courts: string[], categoryIds: string[], extra: Record<string, unknown> = {}) => ({
    categoryIds,
    courtIds: courts,
    startTime: '2026-12-07T09:00:00Z',
    matchDurationMinutes: 20,
    bufferMinutes: 0,
    minRestTimeMinutes: 0,
    ...extra,
  });
  const generateFor = async (t: string, body: Record<string, unknown>): Promise<{ scheduleVersion: number; scheduledCount: number }> =>
    expectStatus(await h.call<{ scheduleVersion: number; scheduledCount: number }>('POST', `${base(t)}/schedule`, { token: owner.token, body, headers: cmd() }), 200).body;
  const publishFor = async (t: string, categoryId: string, scheduleVersion: number): Promise<void> => {
    expectStatus(await h.call('POST', `${base(t)}/schedule/publish`, { token: owner.token, body: { categoryIds: [categoryId], scheduleVersion }, headers: cmd() }), 200);
  };

  it('a second category is planned around the first one\'s published matches: never more matches than courts', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const first = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    const second = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    await generate(h, owner, first);
    await generate(h, owner, second);
    const courts = [await newCourt(t), await newCourt(t)];
    const v1 = await generateFor(t, scheduleBody(courts, [first.categoryId]));
    await publishFor(t, first.categoryId, v1.scheduleVersion);
    const v2 = await generateFor(t, scheduleBody(courts, [second.categoryId]));
    expect(v2.scheduledCount).toBe(6);
    expect(await peakConcurrency(t)).toBeLessThanOrEqual(courts.length);
  });

  it('re-scheduling with some categories published, one drafted and one unplanned keeps every instant within the courts', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const [published, drafted, unplanned] = [
      await workspace(h, owner, t, 4, { category: { format: 'round_robin' } }),
      await workspace(h, owner, t, 4, { category: { format: 'round_robin' } }),
      await workspace(h, owner, t, 4, { category: { format: 'round_robin' } }),
    ];
    for (const ws of [published, drafted, unplanned]) await generate(h, owner, ws);
    const courts = [await newCourt(t), await newCourt(t), await newCourt(t)];
    await publishFor(t, published.categoryId, (await generateFor(t, scheduleBody(courts, [published.categoryId]))).scheduleVersion);
    await generateFor(t, scheduleBody(courts, [drafted.categoryId]));
    // The SPA's Re-schedule: every category at once, published kept.
    const all = await generateFor(t, scheduleBody(courts, [published.categoryId, drafted.categoryId, unplanned.categoryId]));
    expect(all.scheduledCount).toBe(12);
    expect(await peakConcurrency(t)).toBeLessThanOrEqual(courts.length);
  });

  it('includePublished is ignored: published and locked matches stay where they are (spec 03)', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const ws = await workspace(h, owner, t, 4, { category: { format: 'round_robin' } });
    await generate(h, owner, ws);
    const courts = [await newCourt(t), await newCourt(t)];
    await publishFor(t, ws.categoryId, (await generateFor(t, scheduleBody(courts, [ws.categoryId]))).scheduleVersion);
    const page = async (): Promise<MatchView[]> => expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base(t)}/schedule?categoryId=${ws.categoryId}&limit=100`, { token: owner.token }), 200).body.items;
    const [toLock] = await page();
    const locked = expectStatus(
      await h.call<MatchView>('PATCH', `${base(t)}/matches/${toLock.id}/schedule`, { token: owner.token, body: { lockedTime: true }, headers: cmd(toLock.version) }),
      200,
    ).body;

    expect((await generateFor(t, scheduleBody(courts, [ws.categoryId], { startTime: '2026-12-07T13:00:00Z' }))).scheduledCount).toBe(0);
    const before = await page();
    expect((await generateFor(t, scheduleBody(courts, [ws.categoryId], { startTime: '2026-12-07T13:00:00Z', includePublished: true }))).scheduledCount).toBe(0);
    const after = new Map((await page()).map((m) => [m.id, m]));
    for (const m of before) expect(after.get(m.id)).toMatchObject({ plannedStartAt: m.plannedStartAt, scheduleStatus: 'published' });
    expect(after.get(locked.id)).toMatchObject({ lockedTime: true });
  });

  it('#141: generates, publishes and clears a schedule of more than one 95-match transaction chunk', async () => {
    // 15 players round robin = 105 matches: two chunks (95 + 10) for every bulk schedule write. Own tournament, so
    // the 105 matches stay out of the shared tournament's queue.
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const ws = await workspace(h, owner, t, 15, { category: { format: 'round_robin' } });
    await generate(h, owner, ws);
    // One venue day (spec 03): 105 matches of 20 minutes need several courts to fit before midnight.
    const courts = [await newCourt(t), await newCourt(t), await newCourt(t), await newCourt(t)];
    const states = async (): Promise<Record<string, unknown>[]> => (await h.scanTable()).filter((i) => i.type === 'MatchState' && i.categoryId === ws.categoryId && i.bye !== true);
    expect(await states()).toHaveLength(105);

    const generated = expectStatus(
      await h.call<{ scheduleVersion: number }>('POST', `${base(t)}/schedule`, {
        token: owner.token,
        body: { categoryIds: [ws.categoryId], courtIds: courts, startTime: '2026-12-06T09:00:00Z', matchDurationMinutes: 20, bufferMinutes: 0, minRestTimeMinutes: 0 },
        headers: cmd(),
      }),
      200,
    ).body;
    const drafted = await states();
    expect(drafted.every((s) => typeof s.plannedStartAt === 'string' && s.scheduleStatus === 'draft' && s.planVer === generated.scheduleVersion)).toBe(true);

    const published = expectStatus(
      await h.call<{ publishedCount: number }>('POST', `${base(t)}/schedule/publish`, { token: owner.token, body: { categoryIds: [ws.categoryId], scheduleVersion: generated.scheduleVersion }, headers: cmd() }),
      200,
    ).body;
    expect(published.publishedCount).toBe(105);
    expect((await states()).every((s) => s.scheduleStatus === 'published' && typeof s.publishedStartAt === 'string')).toBe(true);

    expectStatus(await h.call('DELETE', `${base(t)}/schedule?categoryId=${ws.categoryId}&includePublished=true`, { token: owner.token, headers: cmd() }), 204);
    const cleared = await states();
    expect(cleared).toHaveLength(105);
    expect(cleared.filter((s) => s.plannedStartAt !== undefined || s.scheduleStatus !== undefined || s.publishedAt !== undefined)).toEqual([]);
  });
});

describe('queue: ready, call, delay, reorder, reset', () => {
  it('marks a match ready on its planned court; calling the next match to it notifies the linked users', async () => {
    const { ws, semi1, semi2 } = await semis();
    const court = await newCourt();
    const noPlan = await h.call<Problem>('POST', `${base()}/matches/${semi1.id}/ready`, { token: owner.token, headers: cmd(semi1.version) });
    expect(noPlan.body.code).toBe('NO_PLANNED_COURT');
    const planned = expectStatus(
      await h.call<MatchView>('PATCH', `${base()}/matches/${semi1.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-06T09:00:00Z', plannedCourtId: court }, headers: cmd(semi1.version) }),
      200,
    ).body;
    const ready = expectStatus(await h.call<MatchView>('POST', `${base()}/matches/${semi1.id}/ready`, { token: scorekeeper.token, headers: cmd(planned.version) }), 200).body;
    expect(ready.status).toBe('ready');
    expect(ready.courtId).toBe(court);
    expect((await h.call<Problem>('POST', `${base()}/matches/${semi1.id}/ready`, { token: owner.token, headers: cmd(ready.version) })).body.code).toBe('ALREADY_READY');

    // Link a player of the next match to a user account, then call that match to the court (on deck): the call
    // notifies the linked users (it replaced the announce endpoint, slice 2a).
    const registration = expectStatus(await h.call<{ playerId: string }>('GET', `${base()}/registrations/${semi2.participant1Id}`, { token: owner.token }), 200).body;
    await h.runtime.deps.table.update({ Key: keys.player(tournamentId, registration.playerId), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': player.id } });
    const called = expectStatus(
      await h.call<{ match: MatchView & { calledCourtId?: string }; court: { onDeckMatchId?: string | null } }>('POST', `${base()}/courts/${court}/call`, { token: scorekeeper.token, body: { matchId: semi2.id }, headers: cmd(semi2.version) }),
      200,
    ).body;
    expect(called.match.calledCourtId).toBe(court);
    expect(called.court.onDeckMatchId).toBe(semi2.id);
    expect(ws.registrationIds).toContain(semi2.participant1Id);
    const inbox = expectStatus(await h.call<{ items: { id: string; type: string; read: boolean; data: Record<string, unknown> }[] }>('GET', '/v1/me/notifications', { token: player.token }), 200).body;
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ type: 'match_ready', read: false, data: { tournamentId, matchId: semi2.id, courtId: court } });
    expect(expectStatus(await h.call<{ items: unknown[] }>('GET', '/v1/me/notifications', { token: owner.token }), 200).body.items).toHaveLength(0);
  });

  it('delays a match: back of the queue, court released, planned time shifted', async () => {
    const { semi1, semi2 } = await semis();
    const court = await newCourt();
    // A planned time needs a court (spec 03): the PATCH never picks one.
    expect((await h.call<Problem>('PATCH', `${base()}/matches/${semi1.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-06T10:00:00Z' }, headers: cmd(semi1.version) })).body.code).toBe('COURT_REQUIRED');
    const planned = expectStatus(
      await h.call<MatchView>('PATCH', `${base()}/matches/${semi1.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-06T10:00:00Z', plannedCourtId: court }, headers: cmd(semi1.version) }),
      200,
    ).body;
    expectStatus(await assign(semi1.id, court), 200);
    const current = await getMatch(h, owner, tournamentId, semi1.id);
    expect(planned.plannedStartAt).toBe('2026-12-06T10:00:00.000Z');
    const delayed = expectStatus(await h.call<MatchView>('POST', `${base()}/matches/${semi1.id}/delay`, { token: owner.token, body: { minutes: 15, reason: 'Player late' }, headers: cmd(current.version) }), 200).body;
    expect(delayed.status).toBe('scheduled');
    expect(delayed.courtId).toBeNull();
    expect(delayed.plannedStartAt).toBe('2026-12-06T10:15:00.000Z');
    const courtAfter = expectStatus(await h.call<{ status: string }>('GET', `${base()}/courts/${court}`, { token: owner.token }), 200).body;
    expect(courtAfter.status).toBe('available');
    const queue = expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base()}/matches?queued=true&limit=100`, { token: owner.token }), 200).body.items.map((m) => m.id);
    expect(queue.indexOf(semi1.id)).toBeGreaterThan(queue.indexOf(semi2.id));
    expect(queue[queue.length - 1]).toBe(semi1.id);
    expect((await h.call('POST', `${base()}/matches/${semi2.id}/delay`, { token: scorekeeper.token, body: { minutes: 5 }, headers: cmd(semi2.version) })).status).toBe(403);
  });

  it('reorders the queue and resets it by round or FIFO', async () => {
    const orgQueue = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const { semi1, semi2 } = await semis(orgQueue);
    const queueIds = async (): Promise<string[]> =>
      expectStatus(await h.call<{ items: MatchView[] }>('GET', `${base(orgQueue)}/matches?queued=true&limit=100`, { token: owner.token }), 200).body.items.map((m) => m.id);
    expect(await queueIds()).toEqual([semi1.id, semi2.id]);
    const reordered = expectStatus(await h.call<{ items: MatchView[] }>('PUT', `${base(orgQueue)}/queue`, { token: owner.token, body: { matchIds: [semi2.id] }, headers: { 'idempotency-key': uuid() } }), 200).body;
    expect(reordered.items.map((m) => m.id)).toEqual([semi2.id, semi1.id]);
    expect(await queueIds()).toEqual([semi2.id, semi1.id]);
    const unknown = await h.call<Problem>('PUT', `${base(orgQueue)}/queue`, { token: owner.token, body: { matchIds: ['notqueued'] } });
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe('NOT_QUEUED');
    const reset = expectStatus(await h.call<{ items: MatchView[] }>('POST', `${base(orgQueue)}/queue/reset`, { token: owner.token, body: { mode: 'by_round' } }), 200).body;
    expect(reset.items.map((m) => m.id)).toEqual([semi1.id, semi2.id]);
    expect(await queueIds()).toEqual([semi1.id, semi2.id]);
    expectStatus(await h.call('POST', `${base(orgQueue)}/queue/reset`, { token: owner.token, body: { mode: 'fifo' } }), 200);
  });
});

describe('assignment blockers', () => {
  it('REST_TIME is a soft blocker after a recent match; an organizer can force it', async () => {
    const rest = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 30, gamesPerMatch: 3, pointsToWin: 21 } })).id;
    const { semi1, semi2, final } = await semis(rest);
    expectStatus(await completeWith(h, owner, rest, semi1), 200);
    expectStatus(await completeWith(h, owner, rest, semi2), 200);
    const court = await newCourt(rest);
    const blocked = await assign(final.id, court, { t: rest });
    expect(blocked.status).toBe(409);
    expect((blocked.body as unknown as Problem).code).toBe('REST_TIME');
    expect((blocked.body as unknown as Problem).blockers?.every((b) => b.soft)).toBe(true);
    h.clock.advance(31 * 60);
    expectStatus(await assign(final.id, court, { t: rest }), 200);
  });

  it('NOT_CHECKED_IN applies when the tournament requires check-in (requireCheckIn, slice 2a R2)', async () => {
    const day = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, requireCheckIn: true } })).id;
    const { semi2 } = await semis(day);
    const other = await newCourt(day);
    const blocked = await assign(semi2.id, other, { t: day });
    expect(blocked.status).toBe(409);
    expect((blocked.body as unknown as Problem).code).toBe('NOT_CHECKED_IN');
    const forced = expectStatus(await assign(semi2.id, other, { t: day, force: true }), 200).body;
    expect(forced.overriddenBlockers?.map((b) => b.code)).toContain('NOT_CHECKED_IN');
  });
});

describe('TBD rows', () => {
  it('creates, lists, updates and deletes TBD schedule rows', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const created = expectStatus(
      await h.call<{ id: string; roundLabel: string; court?: string }>('POST', `${base()}/tbd-schedule`, { token: owner.token, body: { categoryId: ws.categoryId, roundLabel: ' Final ', startTime: '15:00', endTime: '15:30', court: 'Court 1' } }),
      201,
    ).body;
    expect(created.roundLabel).toBe('Final');
    const list = expectStatus(await h.call<{ items: { id: string }[] }>('GET', `${base()}/tbd-schedule`, { token: scorekeeper.token }), 200).body;
    expect(list.items.map((e) => e.id)).toContain(created.id);
    const updated = expectStatus(await h.call<{ court?: string; startTime: string }>('PATCH', `${base()}/tbd-schedule/${created.id}`, { token: owner.token, body: { court: null, startTime: '16:00' } }), 200).body;
    expect(updated.court).toBeUndefined();
    expect(updated.startTime).toBe('16:00');
    expect((await h.call('POST', `${base()}/tbd-schedule`, { token: owner.token, body: { categoryId: 'nocategory', roundLabel: 'X', startTime: '1', endTime: '2' } })).status).toBe(404);
    expect((await h.call('POST', `${base()}/tbd-schedule`, { token: scorekeeper.token, body: { categoryId: ws.categoryId, roundLabel: 'X', startTime: '1', endTime: '2' } })).status).toBe(403);
    expectStatus(await h.call('DELETE', `${base()}/tbd-schedule/${created.id}`, { token: owner.token }), 204);
    expect((await h.call('DELETE', `${base()}/tbd-schedule/${created.id}`, { token: owner.token })).status).toBe(404);
  });
});

describe('standings, leaderboard, timeline and consistency', () => {
  it('ranks a round robin from completed matches and lists every category on the leaderboard', async () => {
    const standingsT = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 21 } })).id;
    const ws = await workspace(h, owner, standingsT, 3, { category: { format: 'round_robin' } });
    const bracket = await generate(h, owner, ws);
    const empty = expectStatus(await h.call<{ standings: { mp: number }[] }>('GET', `${base(standingsT)}/categories/${ws.categoryId}/standings`, { token: owner.token }), 200);
    expect(empty.body.standings).toHaveLength(3);
    expect(empty.body.standings.every((s) => s.mp === 0)).toBe(true);
    const winnerReg = ws.registrationIds[0];
    for (const m of bracket.matches) {
      if (!m.participant1Id || !m.participant2Id) continue;
      expectStatus(await completeWith(h, owner, standingsT, m, m.participant2Id === winnerReg ? 'participant2' : 'participant1'), 200);
    }
    const res = await h.call<{ standings: { rank: number; registrationId: string; wins: number; losses: number; setWins: number; ptsFor: number; name: string }[]; rankingPreset: string }>(
      'GET',
      `${base(standingsT)}/categories/${ws.categoryId}/standings`,
      { token: owner.token },
    );
    expectStatus(res, 200);
    expect(res.headers.get('etag')).toMatch(/^"\d+"$/);
    expect(res.body.rankingPreset).toBe('courtmaster_default');
    expect(res.body.standings[0]).toMatchObject({ rank: 1, registrationId: winnerReg, wins: 2, losses: 0, setWins: 4 });
    expect(res.body.standings.map((s) => s.rank)).toEqual([1, 2, 3]);
    expect(res.body.standings[0].name).toMatch(/Test$/);

    const board = expectStatus(await h.call<{ categories: { categoryId: string }[] }>('GET', `${base(standingsT)}/leaderboard`, { token: owner.token }), 200).body;
    expect(board.categories.map((c) => c.categoryId)).toEqual([ws.categoryId]);
    expect((await h.call('GET', `${base(standingsT)}/categories/nocategory/standings`, { token: owner.token })).status).toBe(404);

    const events = expectStatus(await h.call<{ items: { type: string; title: string }[] }>('GET', `${base(standingsT)}/matches/${bracket.matches[0].id}/events`, { token: owner.token }), 200).body;
    expect(events.items.map((e) => e.type)).toContain('completed');
  });

  it('reports a stale court claim and releases it with repair', async () => {
    const { semi1 } = await semis();
    const court = await newCourt();
    expectStatus(await assign(semi1.id, court), 200);
    const clean = expectStatus(await h.call<{ checked: number; issues: { code: string }[] }>('POST', `${base()}/matches/consistency-check`, { token: owner.token }), 200).body;
    expect(clean.issues.filter((i) => i.code === 'STALE_COURT_CLAIM')).toEqual([]);
    expect(clean.checked).toBeGreaterThan(0);
    // Simulate drift: the match leaves the court without the court being released.
    const ms = await getMatch(h, owner, tournamentId, semi1.id);
    const items = await h.scanTable();
    const msItem = items.find((i) => i.type === 'MatchState' && i.apiMatchId === semi1.id) as { PK: string; SK: string };
    await h.runtime.deps.table.update({ Key: { PK: msItem.PK, SK: msItem.SK }, UpdateExpression: 'REMOVE courtId SET #s = :s', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':s': 'scheduled' } });
    expect(ms.courtId).toBe(court);
    const report = expectStatus(await h.call<{ fixed: number; issues: { code: string; matchId: string; fixed: boolean }[] }>('POST', `${base()}/matches/consistency-check`, { token: owner.token }), 200).body;
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'STALE_COURT_CLAIM', matchId: semi1.id, fixed: false }));
    const repaired = expectStatus(await h.call<{ fixed: number }>('POST', `${base()}/matches/consistency-check?repair=true`, { token: owner.token, headers: { 'idempotency-key': uuid() } }), 200).body;
    expect(repaired.fixed).toBeGreaterThanOrEqual(1);
    expect(expectStatus(await h.call<{ status: string }>('GET', `${base()}/courts/${court}`, { token: owner.token }), 200).body.status).toBe('available');
    expect((await h.call('POST', `${base()}/matches/consistency-check`, { token: scorekeeper.token })).status).toBe(403);
  });
});

describe('submitScoreEvents (offline outbox replay)', () => {
  const event = (matchId: string, sequence: number, type: string, extra: Record<string, unknown> = {}) => ({ eventId: uuid(), matchId, sequence, type, occurredAt: '2026-12-05T10:00:00Z', ...extra });
  const pointEvent = (matchId: string, sequence: number, side: 'participant1' | 'participant2' = 'participant1', delta: 1 | -1 = 1) =>
    event(matchId, sequence, delta === 1 ? 'point' : 'undo', { point: { seq: sequence, side, delta, gameNumber: 1 } });
  const submit = (actorToken: string, events: unknown[], t = tournamentId) =>
    h.call<{ results: EventResult[] }>('POST', `${base(t)}/score-events`, { token: actorToken, body: { events }, headers: { 'idempotency-key': uuid() } });

  it('applies events in per-match sequence order, out of order inside a batch, and classifies replays', async () => {
    const { semi1 } = await semis();
    expectStatus(await assign(semi1.id, await newCourt()), 200);
    const start = event(semi1.id, 1, 'start');
    const p2 = pointEvent(semi1.id, 2);
    const p3 = pointEvent(semi1.id, 3, 'participant2');
    // Out of order inside one batch: sorted by sequence before applying.
    const first = expectStatus(await submit(scorekeeper.token, [p3, start, p2]), 200).body.results;
    expect(first.map((r) => [r.eventId, r.status])).toEqual([
      [p3.eventId, 'applied'],
      [start.eventId, 'applied'],
      [p2.eventId, 'applied'],
    ]);
    let ms = await getMatch(h, owner, tournamentId, semi1.id);
    expect(ms.status).toBe('in_progress');
    expect(ms.lastSeq).toBe(3);
    expect(ms.scores[0]).toMatchObject({ score1: 1, score2: 1 });

    // A gap across batches is rejected until the missing event arrives; then both apply in order.
    const p4 = pointEvent(semi1.id, 4);
    const p5 = pointEvent(semi1.id, 5);
    const gap = expectStatus(await submit(scorekeeper.token, [p5]), 200).body.results;
    expect(gap[0]).toMatchObject({ status: 'rejected', code: 'SEQ_GAP' });
    const filled = expectStatus(await submit(scorekeeper.token, [p5, p4]), 200).body.results;
    expect(filled.map((r) => r.status)).toEqual(['applied', 'applied']);

    // Replays: the same event id is a duplicate; a different event at a used sequence is stale.
    const replay = expectStatus(await submit(scorekeeper.token, [p2, pointEvent(semi1.id, 2)]), 200).body.results;
    expect(replay.map((r) => r.status)).toEqual(['duplicate', 'stale']);
    ms = await getMatch(h, owner, tournamentId, semi1.id);
    expect(ms.lastSeq).toBe(5);
    expect(ms.scores[0]).toMatchObject({ score1: 3, score2: 1 });

    // Payload checks and an undo.
    const bad = expectStatus(await submit(scorekeeper.token, [event(semi1.id, 6, 'point', { point: { seq: 9, side: 'participant1', delta: 1, gameNumber: 1 } })]), 200).body.results;
    expect(bad[0]).toMatchObject({ status: 'rejected', code: 'INVALID_EVENT' });
    expect(expectStatus(await submit(scorekeeper.token, [pointEvent(semi1.id, 6, 'participant1', -1)]), 200).body.results[0].status).toBe('applied');

    // set_scores and complete consume the sequence inside their own MatchState write.
    const scores = [{ gameNumber: 1, score1: 5, score2: 1 }, { gameNumber: 2, score1: 5, score2: 0 }];
    const done = expectStatus(await submit(owner.token, [event(semi1.id, 7, 'complete', { scores })]), 200).body.results;
    expect(done[0].status).toBe('applied');
    ms = await getMatch(h, owner, tournamentId, semi1.id);
    expect(ms.status).toBe('completed');
    expect(ms.lastSeq).toBe(7);
    const afterFinal = expectStatus(await submit(owner.token, [pointEvent(semi1.id, 8)]), 200).body.results;
    expect(afterFinal[0]).toMatchObject({ status: 'rejected', code: 'MATCH_FINAL' });
  });

  it('B-09: a retried full batch reports its own applied events as duplicates, and a foreign event at a used sequence stays stale', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 1, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 } })).id;
    const { semi1 } = await semis(t);
    expectStatus(await assign(semi1.id, await newCourt(t), { t }), 200);
    // A full 50-event outbox: start, then 49 points alternating sides so no game ends.
    const batch = [event(semi1.id, 1, 'start'), ...Array.from({ length: 49 }, (_v, i) => pointEvent(semi1.id, i + 2, i % 2 === 0 ? 'participant1' : 'participant2'))];
    const first = expectStatus(await submit(owner.token, batch, t), 200).body.results;
    expect(first.every((r) => r.status === 'applied')).toBe(true);

    // The response was lost; the device retries the same events under a new Idempotency-Key.
    const retry = expectStatus(await submit(owner.token, batch, t), 200).body.results;
    expect(retry.map((r) => r.status)).toEqual(batch.map(() => 'duplicate'));
    const foreign = expectStatus(await submit(owner.token, [pointEvent(semi1.id, 2)], t), 200).body.results;
    expect(foreign[0]).toMatchObject({ status: 'stale', code: 'SEQ_CONFLICT' });
    const ms = await getMatch(h, owner, t, semi1.id);
    expect(ms.lastSeq).toBe(50);
    expect(ms.scores[0]).toMatchObject({ score1: 25, score2: 24 });
  });

  it('authorizes each event as its command: a volunteer scorekeeper cannot record a walkover', async () => {
    const vol = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 1, pointsToWin: 5, mustWinBy: 1, maxPoints: 5 } })).id;
    const { semi1, semi2 } = await semis(vol);
    expectStatus(await assign(semi1.id, await newCourt(vol), { t: vol }), 200);
    await h.setPin(owner, vol, 'scorekeeper', '731905');
    const volunteer = await h.volunteer(vol, 'scorekeeper', '731905');
    const results = expectStatus(
      await submit(
        volunteer,
        [event(semi1.id, 1, 'start'), pointEvent(semi1.id, 2), event(semi2.id, 1, 'walkover', { walkover: { winnerId: semi2.participant1Id, reason: 'no_show' } }), event('nomatch', 1, 'start')],
        vol,
      ),
      200,
    ).body.results;
    expect(results.map((r) => [r.status, r.code ?? null])).toEqual([
      ['applied', null],
      ['applied', null],
      ['rejected', 'FORBIDDEN'],
      ['rejected', 'MATCH_NOT_FOUND'],
    ]);
    expect((await getMatch(h, owner, vol, semi2.id)).status).toBe('scheduled');
  });
});

describe('Me notifications', () => {
  it('lists, marks read (one and all) and deletes only the caller’s own notifications', async () => {
    const reader = await h.user('e6b-reader');
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    const { semi1, semi2 } = await semis(t);
    for (const m of [semi1, semi2]) {
      const reg = expectStatus(await h.call<{ playerId: string }>('GET', `${base(t)}/registrations/${m.participant1Id}`, { token: owner.token }), 200).body;
      await h.runtime.deps.table.update({ Key: keys.player(t, reg.playerId), UpdateExpression: 'SET userId = :u', ExpressionAttributeValues: { ':u': reader.id } });
      const court = await newCourt(t);
      expectStatus(await h.call('POST', `${base(t)}/courts/${court}/call`, { token: owner.token, body: { matchId: m.id }, headers: cmd(m.version) }), 200);
      h.clock.advance(1);
    }
    const list = async (query = ''): Promise<{ id: string; read: boolean }[]> =>
      expectStatus(await h.call<{ items: { id: string; read: boolean }[] }>('GET', `/v1/me/notifications${query}`, { token: reader.token }), 200).body.items;
    const all = await list();
    expect(all).toHaveLength(2);
    expectStatus(await h.call('POST', `/v1/me/notifications/${all[0].id}/read`, { token: reader.token }), 204);
    expect(await list('?unreadOnly=true')).toHaveLength(1);
    expect((await h.call('POST', `/v1/me/notifications/${all[0].id}/read`, { token: owner.token })).status).toBe(404);
    expectStatus(await h.call('POST', '/v1/me/notifications/read-all', { token: reader.token }), 204);
    expect(await list('?unreadOnly=true')).toHaveLength(0);
    expect((await h.call('DELETE', `/v1/me/notifications/${all[1].id}`, { token: owner.token })).status).toBe(404);
    expectStatus(await h.call('DELETE', `/v1/me/notifications/${all[1].id}`, { token: reader.token }), 204);
    expect((await list()).map((n) => n.id)).toEqual([all[0].id]);
    // Expired by TTL (90 days): filtered out even before the TTL sweep deletes it.
    h.clock.advance(91 * 86_400);
    expect(await list()).toHaveLength(0);
  });
});

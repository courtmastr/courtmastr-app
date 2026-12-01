// @vitest-environment node
// PATCH /matches/{m}/schedule (deprecated, on the venue-day ledger since spec 03) refuses a move that double-books a
// person (across categories: registrations resolve to players, so a singles player and the same person in a doubles
// team are one person), breaks the tournament's rest time, or puts two matches on one court at once. `force` lifts
// the rest only. Refusals keep the old SCHEDULE_CONFLICT shape.
// Each test builds its own tournament, so the tests do not depend on each other's order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, createCategory, createCourt, createPlayer, expectStatus, generate, getMatch, register, type MatchView } from './support/workspace';

interface Conflict {
  readonly matchId: string;
  readonly reason: string;
}
interface Problem {
  readonly code: string;
  readonly conflicts?: Conflict[];
}

let h: Harness;
let owner: TestUser;
let orgId: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('move-owner');
  orgId = await h.org(owner);
});

afterAll(async () => {
  await h.close();
});

interface Setup {
  readonly t: string;
  readonly p: (name: string) => Promise<string>;
  /** A two-entry round robin (one match) in its own category; entries are player ids or [player, partner]. */
  readonly oneMatch: (entries: (string | [string, string])[]) => Promise<MatchView>;
  readonly move: (match: MatchView, plannedStartAt: string, extra?: Record<string, unknown>) => ReturnType<typeof h.call<Problem & MatchView>>;
  readonly courts: readonly string[];
}

/** A tournament with rest 15 min, 30-minute matches and two courts. */
const setup = async (): Promise<Setup> => {
  const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 15, matchDurationMinutes: 30 } })).id;
  const courts = [await createCourt(h, owner, t, 1), await createCourt(h, owner, t, 2)];
  const oneMatch = async (entries: (string | [string, string])[]): Promise<MatchView> => {
    const doubles = entries.some((e) => Array.isArray(e));
    const categoryId = await createCategory(h, owner, t, { format: 'round_robin', type: doubles ? 'doubles' : 'singles' });
    for (const entry of entries) {
      if (Array.isArray(entry)) {
        expectStatus(
          await h.call('POST', `/v1/tournaments/${t}/registrations`, {
            token: owner.token,
            body: { categoryId, participantType: 'team', playerId: entry[0], partnerPlayerId: entry[1], status: 'approved' },
          }),
          201,
        );
      } else await register(h, owner, t, categoryId, entry);
    }
    const bracket = await generate(h, owner, { tournamentId: t, categoryId, registrationIds: [] });
    return bracket.matches.find((m) => m.participant1Id && m.participant2Id) as MatchView;
  };
  const move: Setup['move'] = async (match, plannedStartAt, extra = {}) => {
    const current = await getMatch(h, owner, t, match.id);
    return h.call<Problem & MatchView>('PATCH', `/v1/tournaments/${t}/matches/${match.id}/schedule`, { token: owner.token, body: { plannedStartAt, plannedCourtId: courts[0], ...extra }, headers: cmd(current.version) });
  };
  return { t, p: (name) => createPlayer(h, owner, t, name), oneMatch, move, courts };
};

describe('manual schedule moves', () => {
  it('accepts a valid move', async () => {
    const s = await setup();
    const singles = await s.oneMatch([await s.p('A'), await s.p('B')]);
    expect(expectStatus(await s.move(singles, '2026-12-05T10:00:00Z'), 200).body.plannedStartAt).toBe('2026-12-05T10:00:00.000Z');
  });

  it('refuses a player overlap across two categories (singles player in a doubles team), even with force', async () => {
    const s = await setup();
    const a = await s.p('A');
    const singles = await s.oneMatch([a, await s.p('B')]);
    const doubles = await s.oneMatch([
      [a, await s.p('C')],
      [await s.p('D'), await s.p('E')],
    ]);
    expectStatus(await s.move(singles, '2026-12-05T10:00:00Z'), 200);
    for (const extra of [{}, { force: true }]) {
      const res = await s.move(doubles, '2026-12-05T10:15:00Z', { plannedCourtId: s.courts[1], ...extra });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SCHEDULE_CONFLICT');
      expect(res.body.conflicts).toEqual([expect.objectContaining({ matchId: singles.id, reason: 'PLAYER_OVERLAP', playerId: a })]);
    }
    expect((await getMatch(h, owner, s.t, doubles.id)).plannedStartAt).toBeNull();
  });

  it('refuses a move that breaks the minimum rest, accepts one that keeps it, and lets force override it (audited)', async () => {
    const s = await setup();
    const a = await s.p('A');
    const first = await s.oneMatch([a, await s.p('B')]);
    const second = await s.oneMatch([a, await s.p('C')]);
    expectStatus(await s.move(first, '2026-12-05T10:00:00Z'), 200);
    // The first match ends at 10:30; 15 minutes of rest means 10:45 at the earliest.
    const other = { plannedCourtId: s.courts[1] };
    const res = await s.move(second, '2026-12-05T10:40:00Z', other);
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ matchId: first.id, reason: 'REST_TIME' })]);
    expectStatus(await s.move(second, '2026-12-05T10:45:00Z', other), 200);
    expectStatus(await s.move(second, '2026-12-05T10:40:00Z', { ...other, force: true }), 200);
    const audits = (await h.scanTable()).filter((i) => i.type === 'AuditEntry' && i.action === 'schedule.slot_placed' && i.entityId === second.id);
    expect(audits.map((i) => (i.metadata as { overridden?: string[] }).overridden ?? [])).toContainEqual(['PLAYER_REST']);
  });

  it('one match per court at a time: back-to-back is fine, an overlap is refused even with force', async () => {
    const s = await setup();
    const m1 = await s.oneMatch([await s.p('A'), await s.p('B')]);
    const m2 = await s.oneMatch([await s.p('C'), await s.p('D')]);
    const m3 = await s.oneMatch([await s.p('E'), await s.p('G')]);
    expectStatus(await s.move(m1, '2026-12-05T10:00:00Z'), 200);
    expectStatus(await s.move(m2, '2026-12-05T10:30:00Z'), 200);
    for (const extra of [{}, { force: true }]) {
      const res = await s.move(m3, '2026-12-05T10:15:00Z', extra);
      expect(res.status).toBe(409);
      expect(res.body.conflicts?.map((c) => c.reason)).toContain('COURT_CAPACITY');
    }
    expectStatus(await s.move(m3, '2026-12-05T10:15:00Z', { plannedCourtId: s.courts[1] }), 200);
  });

  it('a moved match keeps its own planned duration', async () => {
    const s = await setup();
    const a = await s.p('A');
    const long = await s.oneMatch([a, await s.p('B')]);
    const next = await s.oneMatch([a, await s.p('C')]);
    const courts = expectStatus(await h.call<{ items: { id: string }[] }>('GET', `/v1/tournaments/${s.t}/courts`, { token: owner.token }), 200).body.items.map((c) => c.id);
    expectStatus(
      await h.call('POST', `/v1/tournaments/${s.t}/schedule`, {
        token: owner.token,
        body: { categoryIds: [long.categoryId], courtIds: courts, startTime: '2026-12-05T08:00:00Z', matchDurationMinutes: 60 },
        headers: cmd(),
      }),
      200,
    );
    // The move keeps the planned court when none is sent.
    const current = await getMatch(h, owner, s.t, long.id);
    const moved = expectStatus(
      await h.call<Problem & MatchView>('PATCH', `/v1/tournaments/${s.t}/matches/${long.id}/schedule`, { token: owner.token, body: { plannedStartAt: '2026-12-05T10:00:00Z' }, headers: cmd(current.version) }),
      200,
    ).body;
    expect(moved.plannedCourtId).toBe(current.plannedCourtId);
    expect(moved.plannedEndAt).toBe('2026-12-05T11:00:00.000Z');
    // 10:45 would be fine after a 30-minute match, but the 60-minute one runs until 11:00.
    const res = await s.move(next, '2026-12-05T10:45:00Z', { plannedCourtId: moved.plannedCourtId === s.courts[0] ? s.courts[1] : s.courts[0] });
    expect(res.status).toBe(409);
    expect(res.body.conflicts?.map((c) => c.reason)).toEqual(['PLAYER_OVERLAP']);
  });
});

// @vitest-environment node
// The projector: allow-list serializers carry no PII, every built file validates against its spec response schema,
// keys stay under public/, object keys follow the CloudFront mapping, changes coalesce per tournament, rebuilds
// are debounced, skip unchanged files and never replace a newer generation, and DynamoDB Streams records decode to the same changes as the local feed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cmd, completeWith, createCourt, expectStatus, generate, playable, workspace } from '../../api/test/support/workspace';
import { startHarness, uuid, type Harness, type TestUser } from '../../api/test/support/harness';
import { bracketKeys, scopeOf } from '../../api/src/data/bracket/scope';
import { MemoryMetrics } from '../../api/src/metrics';
import {
  assertPublicKey,
  batchItemFailures,
  buildOpenTournaments,
  buildReadModels,
  cacheControlFor,
  changesOf,
  coalesceRequests,
  indexSource,
  loadTournamentSource,
  MemoryPublicStore,
  objectKeyFor,
  orgIdOf,
  projectionRequestOf,
  Projector,
  PublicKeyError,
  S3PublicStore,
  scopesOf,
  toPlayerStandings,
  toPublicBracket,
  validateReadModels,
  type PublicObject,
  type PublicObjectStore,
  type ReadModelFile,
} from '../src';
import { keys } from '../../api/src/data/keys';
import { tournamentToken, venueDayStart, writePlanCopies } from '../../api/src/schedule/ledger-store';
import { createLedger } from '@courtmastr/domain';

let h: Harness;
let owner: TestUser;
let tournamentId: string;
let draftId: string;
let orgId: string;
const SECRET_EMAIL = 'very-private@example.test';
const SECRET_PHONE = '+15550109999';
const PII_KEYS = ['email', 'phone', 'userId', 'paymentNote', 'contactEmail', 'dateOfBirth', 'notes', 'createdBy'];

const keysOf = (value: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
};

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('proj-owner');
  orgId = await h.org(owner);
  const t = await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } });
  tournamentId = t.id;
  draftId = (await h.tournament(owner, orgId)).id;
  expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  const ws = await workspace(h, owner, tournamentId, 4);
  // A player with contact details: none of it may reach a public file.
  const player = expectStatus(
    await h.call<{ id: string }>('POST', `/v1/tournaments/${tournamentId}/players`, { token: owner.token, body: { firstName: 'Pia', lastName: 'Private', email: SECRET_EMAIL, phone: SECRET_PHONE } }),
    201,
  ).body.id;
  expectStatus(
    await h.call('POST', `/v1/tournaments/${tournamentId}/registrations`, { token: owner.token, body: { categoryId: ws.categoryId, participantType: 'player', playerId: player, status: 'approved' } }),
    201,
  );
  const bracket = await generate(h, owner, ws);
  await createCourt(h, owner, tournamentId, 1);
  const first = bracket.matches.find((m) => m.participant1Id && m.participant2Id);
  if (first) expectStatus(await completeWith(h, owner, tournamentId, first), 200);
  expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/announcements`, { token: owner.token, body: { text: 'Finals at 5pm' } }), 201);
});

afterAll(async () => {
  await h.close();
});

const build = async (id: string, now = new Date()): Promise<ReadModelFile[]> => {
  const source = await loadTournamentSource(h.runtime.deps.table, id);
  if (!source) throw new Error('no source');
  return buildReadModels(source, { now });
};

describe('allow-list serializers', () => {
  it('builds every read model of a public tournament, and every file validates against the spec', async () => {
    const files = await build(tournamentId);
    expect(validateReadModels(files)).toEqual([]);
    const ops = new Set(files.map((f) => f.operationId));
    for (const op of [
      'getPublicTournament',
      'getPublicSchedule',
      'getPublicCourtBoard',
      'getPublicLiveMatches',
      'listPublicParticipants',
      'getPublicChampions',
      'listPublicAnnouncements',
      'getPublicSnapshot',
      'getPublicBracket',
      'getPublicStandings',
      'getPublicMatch',
      'getPublicParticipantSchedule',
      'getPublicOrganization',
      'listPublicOrgTournaments',
    ]) {
      expect(ops.has(op as ReadModelFile['operationId'])).toBe(true);
    }
    for (const f of files) {
      expect(assertPublicKey(f.key)).toBe(f.key);
      if (f.operationId) expect(f.cacheControl).toBe(cacheControlFor(f.operationId));
    }
  });

  it('carries no PII: no contact fields, no contact values, no user ids', async () => {
    const files = await build(tournamentId);
    for (const f of files) {
      const text = JSON.stringify(f.body);
      expect(text).not.toContain(SECRET_EMAIL);
      expect(text).not.toContain(SECRET_PHONE);
      expect(text).not.toContain(owner.id);
      const found = keysOf(f.body);
      for (const k of PII_KEYS) expect(found.has(k), `${f.key} has ${k}`).toBe(false);
    }
  });

  it('a draft tournament gets no tournament files and stays out of the org lists', async () => {
    const files = await build(draftId);
    expect(files.every((f) => f.key.startsWith('public/o/'))).toBe(true);
    const all = files.find((f) => f.key.endsWith('/tournaments-all.json'))?.body as { items: { id: string }[] };
    expect(all.items.map((i) => i.id)).toContain(tournamentId);
    expect(all.items.map((i) => i.id)).not.toContain(draftId);
  });

  it('rebuilds snapshot.json on every change, stamped with the build time (#282)', async () => {
    const now = new Date('2026-11-28T10:00:00.000Z');
    const snapshot = (await build(tournamentId, now)).find((f) => f.operationId === 'getPublicSnapshot')?.body as { meta: { pushedAt: string } } | undefined;
    expect(snapshot?.meta.pushedAt).toBe(now.toISOString());
  });
});

describe('court board on deck (slice 2a)', () => {
  it('shows the called match on deck with its call time, not as the current match', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const match = (await generate(h, owner, await workspace(h, owner, t, 2))).matches[0];
    const court = await createCourt(h, owner, t, 1);
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/courts/${court}/call`, { token: owner.token, body: { matchId: match.id }, headers: cmd(match.version) }), 200);
    const board = (await build(t)).find((f) => f.operationId === 'getPublicCourtBoard')?.body as {
      courts: { id: string; currentMatch: { id: string } | null; onDeckMatch: { id: string } | null; calledAt: string | null }[];
    };
    expect(board.courts.find((c) => c.id === court)).toMatchObject({ currentMatch: null, onDeckMatch: { id: match.id }, calledAt: expect.any(String) });
  });
});

describe('server dot (redesign PR 6)', () => {
  it('shows the side serving on an in-play match: the last rally winner, unknown after an undo', async () => {
    const t = (await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0 } })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const match = (await generate(h, owner, await workspace(h, owner, t, 2))).matches[0];
    const court = await createCourt(h, owner, t, 1);
    expectStatus(await h.call('PUT', `/v1/tournaments/${t}/matches/${match.id}/court-assignment`, { token: owner.token, body: { courtId: court }, headers: cmd(match.version) }), 200);
    const point = async (seq: number, side: 'participant1' | 'participant2', delta: 1 | -1 = 1): Promise<void> => {
      expectStatus(await h.call('POST', `/v1/tournaments/${t}/matches/${match.id}/points`, { token: owner.token, body: { seq, side, delta, gameNumber: 1 }, headers: { 'idempotency-key': uuid() } }), 200);
    };
    const servingOf = async (): Promise<string | undefined> => {
      const board = (await build(t)).find((f) => f.operationId === 'getPublicCourtBoard')?.body as { courts: { id: string; currentMatch: { id: string; servingSide?: string } | null }[] };
      const current = board.courts.find((c) => c.id === court)?.currentMatch;
      expect(current?.id).toBe(match.id);
      return current?.servingSide;
    };

    await point(1, 'participant1');
    await point(2, 'participant2');
    expect(await servingOf()).toBe('participant2');
    await point(3, 'participant2', -1);
    expect(await servingOf()).toBeUndefined();
    await point(4, 'participant1');
    expect(await servingOf()).toBe('participant1');
  });
});

describe('court board on a shared venue (spec 03)', () => {
  it("shows another event's match only as in use with its holder's name", async () => {
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const match = (await generate(h, owner, await workspace(h, owner, t, 2))).matches[0];
    const court = await createCourt(h, owner, t, 1);
    // The other event's ref even reuses one of our match ids: the holder, not the id, decides what is shown.
    await h.runtime.deps.table.update({
      Key: keys.court(t, court),
      UpdateExpression: 'SET currentMatch = :m, onDeck = :d, #status = :s',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':m': { scope: 'S#c#_', matchId: match.id, bracketMatchId: '1', tournamentId: 'OTHER03', holderName: 'Fall Classic' },
        ':d': { scope: 'S#c#_', matchId: match.id, bracketMatchId: '1', tournamentId: 'OTHER03', holderName: 'Fall Classic', calledAt: '2026-12-01T10:00:00.000Z' },
        ':s': 'in_use',
      },
    });
    const files = await build(t);
    expect(validateReadModels(files)).toEqual([]);
    const board = files.find((f) => f.operationId === 'getPublicCourtBoard')?.body as { courts: Record<string, unknown>[] };
    expect(board.courts.find((c) => c.id === court)).toMatchObject({ status: 'in_use', currentMatch: null, onDeckMatch: null, calledAt: null, heldBy: { holderName: 'In use' } });
  });

  it('shows a court another event has only called a match to as in use', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const court = await createCourt(h, owner, t, 1);
    await h.runtime.deps.table.update({
      Key: keys.court(t, court),
      UpdateExpression: 'SET onDeck = :d',
      ExpressionAttributeValues: { ':d': { scope: 'S#c#_', matchId: 'their-match', bracketMatchId: '1', tournamentId: 'OTHER04', calledAt: '2026-12-01T10:00:00.000Z' } },
    });
    const board = (await build(t)).find((f) => f.operationId === 'getPublicCourtBoard')?.body as { courts: Record<string, unknown>[] };
    expect(board.courts.find((c) => c.id === court)).toMatchObject({ status: 'in_use', onDeckMatch: null, heldBy: { holderName: 'In use' } });
  });
});

describe('champions of a double grand final (B-02)', () => {
  type View = Awaited<ReturnType<typeof generate>>;
  type Match = View['matches'][number];
  const isFinals = (m: Match): boolean => (m.bracketPosition as { bracket: string }).bracket === 'finals';
  const view = async (categoryId: string): Promise<View> =>
    expectStatus(await h.call<View>('GET', `/v1/tournaments/${tournamentId}/categories/${categoryId}/bracket`, { token: owner.token }), 200).body;
  const grandFinals = async (categoryId: string): Promise<Match[]> => (await view(categoryId)).matches.filter(isFinals).sort((a, b) => a.round - b.round);
  /** Winners and losers brackets won by participant1, then GF1 by `gf1Winner` and, when it is played, GF2 by `gf2Winner`. */
  const play = async (gf1Winner: 'participant1' | 'participant2', gf2Winner: 'participant1' | 'participant2'): Promise<{ categoryId: string; gf1: Match }> => {
    const ws = await workspace(h, owner, tournamentId, 4, { category: { format: 'double_elimination' } });
    await generate(h, owner, ws);
    for (let guard = 0; guard < 20; guard += 1) {
      const open = playable(await view(ws.categoryId)).filter((m) => !isFinals(m));
      if (open.length === 0) break;
      for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m), 200);
    }
    const [gf1] = await grandFinals(ws.categoryId);
    expectStatus(await completeWith(h, owner, tournamentId, gf1, gf1Winner), 200);
    const [, gf2] = await grandFinals(ws.categoryId);
    if (gf2.status !== 'cancelled') expectStatus(await completeWith(h, owner, tournamentId, gf2, gf2Winner), 200);
    return { categoryId: ws.categoryId, gf1: (await grandFinals(ws.categoryId))[0] };
  };
  const championsOf = async (categoryId: string): Promise<{ champion: string | null; runnerUp: string | null }> => {
    const files = await build(tournamentId);
    const body = files.find((f) => f.operationId === 'getPublicChampions')?.body as { categories: { categoryId: string; champion: string | null; runnerUp: string | null }[] };
    return body.categories.find((c) => c.categoryId === categoryId) as { champion: string | null; runnerUp: string | null };
  };

  it('the winners-bracket champion wins GF1: GF1 decides, the cancelled reset is not public', async () => {
    const { categoryId, gf1 } = await play('participant1', 'participant2');
    expect(await championsOf(categoryId)).toMatchObject({ champion: gf1.participant1Name, runnerUp: gf1.participant2Name });
    const [, gf2] = await grandFinals(categoryId);
    const files = await build(tournamentId);
    expect(files.some((f) => f.operationId === 'getPublicMatch' && (f.body as { id: string }).id === gf2.id)).toBe(false);
  });

  it('a reset still scheduled from before the fix (or a migrated one) does not hide the GF1 champion', async () => {
    const { categoryId, gf1 } = await play('participant1', 'participant2');
    const [, gf2] = await grandFinals(categoryId);
    await h.runtime.deps.table.update({
      Key: { ...bracketKeys.matchState(tournamentId, scopeOf(categoryId), gf2.bracketMatchId as string) },
      UpdateExpression: 'SET #status = :scheduled, scores = :scores REMOVE bye, completedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':scheduled': 'scheduled', ':scores': [{ gameNumber: 1, score1: 0, score2: 0, isComplete: false }] },
    });
    expect((await grandFinals(categoryId))[1].status).toBe('scheduled');
    expect(await championsOf(categoryId)).toMatchObject({ champion: gf1.participant1Name, runnerUp: gf1.participant2Name });
  });

  it('the losers-bracket champion wins GF1: the reset decides', async () => {
    const { categoryId, gf1 } = await play('participant2', 'participant2');
    expect(await championsOf(categoryId)).toMatchObject({ champion: gf1.participant2Name, runnerUp: gf1.participant1Name });
  });
});

describe('public bracket order (#122)', () => {
  /** The category's public bracket, built from a source whose matches are fed in a scrambled order. */
  const publicBracket = async (categoryId: string) => {
    const source = await loadTournamentSource(h.runtime.deps.table, tournamentId);
    if (!source) throw new Error('no source');
    // Deterministic scramble: reversed, then odd positions before even ones (storage order must not matter).
    const reversed = [...source.matches].reverse();
    const scrambled = [...reversed.filter((_, i) => i % 2 === 1), ...reversed.filter((_, i) => i % 2 === 0)];
    const index = indexSource({ ...source, matches: scrambled });
    const scope = scopesOf(index).find((s) => s.category.id === categoryId && s.levelId === null);
    if (!scope) throw new Error('no scope');
    return toPublicBracket(index, scope);
  };
  const roundLabels = (b: Awaited<ReturnType<typeof publicBracket>>): string[] => (b.bracket?.rounds ?? []).map((r) => r.label);

  it('single elimination: rounds in round order, no pools', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'single_elimination' } });
    await generate(h, owner, ws);
    const b = await publicBracket(ws.categoryId);
    expect(b.pools).toEqual([]);
    expect(roundLabels(b)).toEqual(['Round 1', 'Round 2', 'Round 3']);
  });

  it('#284: a draw with byes keeps every slot: BYEs are marked, every box has its match number', async () => {
    const ws = await workspace(h, owner, tournamentId, 6, { category: { format: 'single_elimination' } });
    await generate(h, owner, ws);
    const b = await publicBracket(ws.categoryId);
    const rounds = b.bracket?.rounds ?? [];
    expect(rounds.map((r) => r.matches.length)).toEqual([4, 2, 1]);
    for (const r of rounds) expect(r.matches.map((m) => m.matchNumber)).toEqual(r.matches.map((_, i) => i + 1));
    const byes = rounds[0].matches.filter((m) => m.bye);
    expect(byes).toHaveLength(2);
    for (const m of byes) {
      expect([m.player1, m.player2].filter((p) => p === 'TBD')).toHaveLength(1);
      expect(m.score).toBeUndefined();
      expect(m.winnerId).toBeDefined();
    }
  });

  it('double elimination: winners rounds, then losers rounds, then the grand final', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'double_elimination' } });
    await generate(h, owner, ws);
    const b = await publicBracket(ws.categoryId);
    expect(b.pools).toEqual([]);
    expect(roundLabels(b)).toEqual(['Round 1', 'Round 2', 'Round 3', 'Losers round 1', 'Losers round 2', 'Losers round 3', 'Losers round 4', 'Grand final']);
  });

  it('pool to elimination: pools sorted by label, then the elimination rounds in order', async () => {
    const ws = await workspace(h, owner, tournamentId, 8, { category: { format: 'pool_to_elimination' }, seeded: true });
    await generate(h, owner, ws, { poolGroupCount: 2 });
    const bracketPath = `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/bracket`;
    for (let guard = 0; guard < 20; guard += 1) {
      const open = playable(expectStatus(await h.call<Awaited<ReturnType<typeof generate>>>('GET', bracketPath, { token: owner.token }), 200).body);
      if (open.length === 0) break;
      // The lower registration id wins: a total order, so no pool ends in an unbreakable tie (PD-3).
      for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m, String(m.participant1Id) < String(m.participant2Id) ? 'participant1' : 'participant2'), 200);
    }
    expectStatus(
      await h.call('POST', `/v1/tournaments/${tournamentId}/categories/${ws.categoryId}/elimination`, {
        token: owner.token,
        body: { qualifierCutMode: 'top_n_per_pool', qualifiersPerPool: 2 },
        headers: cmd(),
      }),
      201,
    );
    const b = await publicBracket(ws.categoryId);
    expect((b.pools ?? []).map((p) => p.label)).toEqual(['Pool A', 'Pool B']);
    expect((b.pools ?? []).map((p) => p.matches.length)).toEqual([6, 6]);
    expect(roundLabels(b)).toEqual(['Round 1', 'Round 2']);

    // R-02: once the knockout is played, the published pool tables still count pool matches only (3 in a pool of 4).
    for (let guard = 0; guard < 20; guard += 1) {
      const open = playable(expectStatus(await h.call<Awaited<ReturnType<typeof generate>>>('GET', bracketPath, { token: owner.token }), 200).body);
      if (open.length === 0) break;
      for (const m of open) expectStatus(await completeWith(h, owner, tournamentId, m, 'participant1'), 200);
    }
    const source = await loadTournamentSource(h.runtime.deps.table, tournamentId);
    if (!source) throw new Error('no source');
    const index = indexSource(source);
    const scope = scopesOf(index).find((s) => s.category.id === ws.categoryId && s.levelId === null);
    if (!scope) throw new Error('no scope');
    const rows = toPlayerStandings(index, scope);
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.wins + r.losses === 3)).toBe(true);
    expect(rows.map((r) => r.poolLabel)).toEqual(['Pool A', 'Pool A', 'Pool A', 'Pool A', 'Pool B', 'Pool B', 'Pool B', 'Pool B']);
  });
});

describe('keys', () => {
  it('refuses keys outside public/ and path tricks', () => {
    for (const bad of ['private/x.json', 'public/../secret.json', 'public/t/a/./b.json', 'public/t/x.txt', '/public/t/x.json', 'public/t/a b.json']) {
      expect(() => assertPublicKey(bad)).toThrow(PublicKeyError);
    }
    expect(assertPublicKey('public/t/open-2026/m/abc.json')).toBe('public/t/open-2026/m/abc.json');
  });

  it('maps operations to object keys like the CloudFront Function', () => {
    expect(objectKeyFor('getPublicBracket', { slug: 's', categoryId: 'c' })).toBe('public/t/s/bracket-c.json');
    expect(objectKeyFor('getPublicBracket', { slug: 's', categoryId: 'c', levelId: 'l' })).toBe('public/t/s/bracket-c-l.json');
    expect(objectKeyFor('listPublicOrgTournaments', { orgSlug: 'o', when: 'past' })).toBe('public/o/o/tournaments-past.json');
    expect(objectKeyFor('getPublicMatch', { slug: 's', matchId: '../x' })).toBeNull();
    expect(objectKeyFor('getPublicMatch', { slug: 's' })).toBeNull();
  });
});

describe('change coalescing', () => {
  const ms = (t: string, id: string, extra: Record<string, unknown> = {}) => ({ keys: { PK: `TOURN#${t}#BRKT`, SK: id }, newImage: { type: 'MatchState', ...extra } });

  it('maps changes to one request per tournament, ignoring unprojected types and non-tournament keys', () => {
    const requests = coalesceRequests([
      ms('t1', 'a'),
      ms('t1', 'b'),
      ms('t2', 'a'),
      { keys: { PK: 'TOURN#t1', SK: 'PII#x' }, newImage: { type: 'PlayerContact' } },
      { keys: { PK: 'USER#u', SK: 'NOTIF#1' }, newImage: { type: 'Notification' } },
      { keys: { PK: 'ORG#o', SK: 'META' }, newImage: { type: 'Org' } },
    ]);
    expect(requests).toEqual([
      { tournamentId: 't1', snapshot: false },
      { tournamentId: 't2', snapshot: false },
    ]);
  });

  it('asks for snapshot.json only when publicSnapshot.version goes up', () => {
    const tournament = (from: number, to: number) => ({ keys: { PK: 'TOURN#t1', SK: 'META' }, oldImage: { type: 'Tournament', publicSnapshot: { version: from } }, newImage: { type: 'Tournament', publicSnapshot: { version: to } } });
    expect(projectionRequestOf(tournament(1, 2))).toEqual({ tournamentId: 't1', snapshot: true });
    expect(projectionRequestOf(tournament(2, 2))).toEqual({ tournamentId: 't1', snapshot: false });
    expect(coalesceRequests([ms('t1', 'a'), tournament(1, 2), ms('t1', 'b')])).toEqual([{ tournamentId: 't1', snapshot: true }]);
  });

  it('asks for the open list only when a tournament enters, leaves or changes in registration (issue 261)', () => {
    const tournament = (from: string | undefined, to: string | undefined) => ({ keys: { PK: 'TOURN#t1', SK: 'META' }, ...(from ? { oldImage: { type: 'Tournament', status: from } } : {}), ...(to ? { newImage: { type: 'Tournament', status: to } } : {}) });
    expect(projectionRequestOf(tournament('draft', 'registration'))).toEqual({ tournamentId: 't1', snapshot: false, openList: true });
    expect(projectionRequestOf(tournament('registration', 'active'))).toEqual({ tournamentId: 't1', snapshot: false, openList: true });
    expect(projectionRequestOf(tournament('registration', undefined))).toEqual({ tournamentId: 't1', snapshot: false, openList: true });
    expect(projectionRequestOf(tournament('active', 'completed'))).toEqual({ tournamentId: 't1', snapshot: false });
    expect(coalesceRequests([ms('t1', 'a'), tournament('draft', 'registration'), ms('t1', 'b')])).toEqual([{ tournamentId: 't1', snapshot: false, openList: true }]);
  });

  it('decodes DynamoDB Streams records to the same changes', () => {
    const changes = changesOf({
      Records: [
        {
          eventName: 'MODIFY',
          dynamodb: {
            Keys: { PK: { S: 'TOURN#t1#BRKT' }, SK: { S: 'S#1' } },
            NewImage: { PK: { S: 'TOURN#t1#BRKT' }, SK: { S: 'S#1' }, type: { S: 'MatchState' }, ver: { N: '3' }, scores: { L: [{ M: { score1: { N: '1' }, isComplete: { BOOL: false } } }] }, courtId: { NULL: true } },
          },
        },
      ],
    });
    expect(changes).toEqual([
      {
        keys: { PK: 'TOURN#t1#BRKT', SK: 'S#1' },
        newImage: { PK: 'TOURN#t1#BRKT', SK: 'S#1', type: 'MatchState', ver: 3, scores: [{ score1: 1, isComplete: false }], courtId: null },
      },
    ]);
  });
});

describe('open for registration list (issue 261)', () => {
  const base = { startDate: '2027-03-01T09:00:00.000Z', endDate: '2027-03-01T18:00:00.000Z', archived: false } as const;
  const t = (id: string, extra: Record<string, unknown>) => ({ ...base, id, slug: `s-${id}`, name: `T ${id}`, orgId: 'o1', status: 'registration', state: 'REG_OPEN', ...extra }) as unknown as Parameters<typeof buildOpenTournaments>[0][number];
  const orgs = new Map([
    ['o1', { id: 'o1', slug: 'lakeside', name: 'Lakeside' }],
    ['o2', { id: 'o2', slug: 'gone', name: 'Gone', suspended: true }],
  ]);

  it('lists REG_OPEN tournaments soonest first with their org; drafts, closed entries, leagues, suspended or missing orgs are left out', () => {
    const f = buildOpenTournaments(
      [
        t('late', { startDate: '2027-05-01T09:00:00.000Z' }),
        t('early', {}),
        t('draft', { status: 'draft' }),
        t('league', { kind: 'league' }),
        t('suspended', { orgId: 'o2' }),
        t('orphan', { orgId: undefined }),
        t('archived', { archived: true }),
        t('closed', { state: 'REG_CLOSED' }),
      ],
      orgs,
    );
    expect(f.key).toBe('public/open-tournaments.json');
    expect(f.openList).toBe(true);
    const body = f.body as { items: { id: string; org: { slug: string; name: string }; status?: string }[]; nextCursor: null };
    expect(body.items.map((i) => i.id)).toEqual(['early', 'late']);
    expect(body.items[0].org).toEqual({ slug: 'lakeside', name: 'Lakeside' });
    expect(body.items[0]).not.toHaveProperty('status');
    expect(validateReadModels([f])).toEqual([]);
  });

  it('a tournament change in registration writes the list with that tournament; a draft stays out', async () => {
    const store = new MemoryPublicStore();
    const [result] = await new Projector({ table: h.runtime.deps.table, store }).handleBatch([
      { keys: { PK: `TOURN#${tournamentId}`, SK: 'META' }, oldImage: { type: 'Tournament', status: 'draft' }, newImage: { type: 'Tournament', status: 'registration' } },
    ]);
    expect(result.failures).toEqual([]);
    expect(result.written).toContain('public/open-tournaments.json');
    const list = store.json<{ items: { id: string; org: { slug: string } }[] }>('public/open-tournaments.json');
    expect(list?.items.map((i) => i.id)).toContain(tournamentId);
    expect(list?.items.map((i) => i.id)).not.toContain(draftId);
    expect(list?.items.find((i) => i.id === tournamentId)?.org.slug).toBeTruthy();

    // The local debounced path keeps the flag too.
    const localStore = new MemoryPublicStore();
    const local = new Projector({ table: h.runtime.deps.table, store: localStore, debounceMs: 5 });
    local.notify([{ keys: { PK: `TOURN#${tournamentId}`, SK: 'META' }, newImage: { type: 'Tournament', status: 'registration' } }]);
    await local.flush();
    expect(local.results[0]?.written).toContain('public/open-tournaments.json');

    const plain = await new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore() }).handleBatch([{ keys: { PK: `TOURN#${tournamentId}#BRKT`, SK: 'S#x' }, newImage: { type: 'MatchState' } }]);
    expect(plain[0].written).not.toContain('public/open-tournaments.json');
  });
});

describe('Projector', () => {
  it('debounces a burst into one rebuild, writes valid files and skips unchanged ones', async () => {
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store, debounceMs: 20 });
    const change = { keys: { PK: `TOURN#${tournamentId}`, SK: 'META' }, newImage: { type: 'Tournament' } };
    for (let i = 0; i < 5; i += 1) projector.notify([change]);
    await projector.flush();
    expect(projector.results).toHaveLength(1);
    const first = projector.results[0];
    expect(first.failures).toEqual([]);
    expect(first.written.length).toBeGreaterThan(5);
    expect(store.json<{ slug: string }>(`public/tid/${tournamentId}.json`)).toBeDefined();

    projector.notify([change]);
    await projector.flush();
    expect(projector.results).toHaveLength(2);
    // Nothing changed between the rebuilds except the timestamped boards and the snapshot (stamped per build, #282).
    expect(projector.results[1].written.every((k) => /\/(courts|live|snapshot)\.json$|standings-/.test(k))).toBe(true);
  });

  it('a rebuild writes the org player index for the tournament: names only, no contact data', async () => {
    await new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore() }).handleBatch([
      { keys: { PK: `TOURN#${tournamentId}`, SK: 'REG#x' }, newImage: { type: 'Registration' } },
    ]);
    const item = await h.runtime.deps.table.get({ PK: `ORG#${orgId}#PLAYERS`, SK: `TOURN#${tournamentId}` }, { consistent: true });
    expect(item).toMatchObject({ type: 'OrgPlayerIndex', tournamentId });
    expect(item?.entries).toEqual(expect.arrayContaining([expect.objectContaining({ f: 'Pia', l: 'Private', e: 1 })]));
    expect(JSON.stringify(item)).not.toContain(SECRET_EMAIL);
    expect(JSON.stringify(item)).not.toContain(SECRET_PHONE);
  });

  it('an org player index write failure is counted, drops the stale item and does not fail the rebuild', async () => {
    const real = h.runtime.deps.table;
    const indexKey = { PK: `ORG#${orgId}#PLAYERS`, SK: `TOURN#${tournamentId}` };
    expect(await real.get(indexKey, { consistent: true })).toBeDefined();
    const failing = Object.create(real) as typeof real;
    failing.put = async (input) => {
      if (String((input.Item as { PK?: string }).PK).endsWith('#PLAYERS')) throw new Error('index down');
      return real.put(input);
    };
    const errors: string[] = [];
    const logger = { info: () => undefined, warn: () => undefined, error: (msg: string) => { errors.push(msg); } };
    const metrics = new MemoryMetrics();
    const [result] = await new Projector({ table: failing, store: new MemoryPublicStore(), logger: logger as never, metrics }).handleBatch([
      { keys: { PK: `TOURN#${tournamentId}`, SK: 'REG#x' }, newImage: { type: 'Registration' } },
    ]);
    expect(result.failures).toEqual([]);
    expect(errors).toContain('org player index write failed');
    expect(metrics.entries).toEqual([{ counts: { OrgPlayerIndexWriteFailed: 1 }, dimensions: {} }]);
    // The older item is gone, so the API reads this tournament live instead of serving a stale roster.
    expect(await real.get(indexKey, { consistent: true })).toBeUndefined();
  });

  it('handleBatch rebuilds once per tournament in the batch', async () => {
    const projector = new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore() });
    const results = await projector.handleBatch([
      { keys: { PK: `TOURN#${tournamentId}#BRKT`, SK: 'S#x' }, newImage: { type: 'MatchState' } },
      { keys: { PK: `TOURN#${tournamentId}`, SK: 'COURT#x' }, newImage: { type: 'Court' } },
    ]);
    expect(results.map((r) => r.tournamentId)).toEqual([tournamentId]);
  });

  it('a court change under a venue rebuilds every tournament using the venue (slice 3)', async () => {
    const venueId = 'venue-shared';
    const table = h.runtime.deps.table;
    await table.put({ Item: { ...keys.venueUse(venueId, tournamentId), type: 'VenueUse', venueId, tournamentId } });
    const results = await new Projector({ table, store: new MemoryPublicStore() }).handleBatch([{ keys: { ...keys.court(venueId, 'c9') }, newImage: { type: 'Court' } }]);
    expect(results.map((r) => r.tournamentId)).toEqual([tournamentId]);
    await table.delete({ Key: keys.venueUse(venueId, tournamentId) });
  });

  it('an org profile change rebuilds the org files through one of its tournaments', async () => {
    const live = await h.runtime.deps.repos.tournaments.get(tournamentId);
    const orgId = String(live?.orgId);
    const orgChange = { keys: { PK: `ORG#${orgId}`, SK: 'PROFILE' }, newImage: { type: 'Org' } };
    expect(orgIdOf(orgChange)).toBe(orgId);

    const store = new MemoryPublicStore();
    const batch = await new Projector({ table: h.runtime.deps.table, store }).handleBatch([orgChange]);
    expect(batch).toHaveLength(1);
    expect([tournamentId, draftId]).toContain(batch[0].tournamentId);
    expect(batch[0].written.some((k) => k.startsWith('public/o/'))).toBe(true);
    // A suspension or rename also reaches the cross-org open list (issue 261).
    expect(batch[0].written).toContain('public/open-tournaments.json');

    const local = new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore(), debounceMs: 5 });
    local.notify([orgChange]);
    await local.flush();
    expect(local.results).toHaveLength(1);
  });
});

describe('ordering and consistency', () => {
  // A fixed clock: two rebuilds of the same state build byte-identical files.
  const fixed = { now: () => new Date('2026-11-28T10:00:00.000Z') };
  const counter = async (t = tournamentId): Promise<number> => Number((await h.runtime.deps.table.get(keys.projectionGeneration(t), { consistent: true }))?.generation ?? 0);
  const silentLogger = (lines: { message: string; attributes?: Record<string, unknown> }[] = []) => {
    const record = (message: string, attributes?: Record<string, unknown>): void => void lines.push({ message, ...(attributes ? { attributes } : {}) });
    const logger = { debug: record, info: record, warn: record, error: record, child: () => logger };
    return logger;
  };

  it('takes its generation from the per-tournament counter, one more per rebuild', async () => {
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store, clock: fixed });
    const before = await counter();
    await projector.rebuild({ tournamentId, snapshot: false });
    expect(await counter()).toBe(before + 1);
    expect([...store.objects.values()].every((o) => o.generation === before + 1)).toBe(true);
    await projector.rebuild({ tournamentId, snapshot: false });
    expect(await counter()).toBe(before + 2);
  });

  it('unchanged content makes no PUT; one changed file makes exactly one', async () => {
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store, clock: fixed });
    const first = await projector.rebuild({ tournamentId, snapshot: false });
    expect(first.written.length).toBeGreaterThan(5);
    store.writes.length = 0;
    const again = await projector.rebuild({ tournamentId, snapshot: false });
    expect(store.writes).toEqual([]);
    expect(again.unchanged).toBe(first.written.length);

    // Another writer left different content (an older generation) on one key: only that key is written.
    const key = `public/tid/${tournamentId}.json`;
    const held = store.objects.get(key) as PublicObject;
    store.objects.set(key, { ...held, body: '{"slug":"someone-else"}', hash: 'other' });
    const repaired = await projector.rebuild({ tournamentId, snapshot: false });
    expect(store.writes).toEqual([key]);
    expect(repaired.written).toEqual([key]);
    expect(store.objects.get(key)?.body).toBe(held.body);
  });

  it('an older generation never overwrites a newer one, and says so in one log line', async () => {
    const store = new MemoryPublicStore();
    const lines: { message: string; attributes?: Record<string, unknown> }[] = [];
    const projector = new Projector({ table: h.runtime.deps.table, store, clock: fixed, logger: silentLogger(lines) });
    await projector.rebuild({ tournamentId, snapshot: false });
    const key = `public/tid/${tournamentId}.json`;
    const held = store.objects.get(key) as PublicObject;
    // A newer rebuild (another instance) already wrote this key.
    store.objects.set(key, { ...held, body: '{"slug":"newer"}', hash: 'newer', generation: (await counter()) + 100 });
    const older = await projector.rebuild({ tournamentId, snapshot: false });
    expect(older.stale).toBe(1);
    expect(store.objects.get(key)?.body).toBe('{"slug":"newer"}');
    expect(lines.filter((l) => l.message === 'projector skipped stale writes')).toEqual([
      { message: 'projector skipped stale writes', attributes: expect.objectContaining({ tournamentId, stale: 1, keys: [key] }) },
    ]);
  });

  it('org files are ordered by the org counter: a busy tournament does not block another tournament or a branding edit', async () => {
    const store = new MemoryPublicStore();
    const table = h.runtime.deps.table;
    const projector = new Projector({ table, store, clock: fixed });
    // The first tournament is busy: its own counter is far ahead of the org's.
    await table.update({ Key: keys.projectionGeneration(tournamentId), UpdateExpression: 'ADD generation :n', ExpressionAttributeValues: { ':n': 800 } });
    await projector.rebuild({ tournamentId, snapshot: false });
    const orgKey = [...store.objects.keys()].find((k) => /^public\/o\/[^/]+\.json$/.test(k)) as string;
    expect(store.objects.get(orgKey)?.scope).toBe(`ORG#${orgId}`);
    expect(store.objects.get(`public/tid/${tournamentId}.json`)?.scope).toBe(`T#${tournamentId}`);
    // A branding edit, then a rebuild of the other (low-counter) tournament: the org page follows.
    await table.update({ Key: keys.org(orgId), UpdateExpression: 'SET #n = :n', ExpressionAttributeNames: { '#n': 'name' }, ExpressionAttributeValues: { ':n': 'Renamed Club' } });
    const other = await projector.rebuild({ tournamentId: draftId, snapshot: false });
    expect(other.written).toContain(orgKey);
    expect(store.json<{ name: string }>(orgKey)?.name).toBe('Renamed Club');
  });

  it('a different scope, or none, is not stale: a reused slug or a pre-scope object is overwritten', async () => {
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store, clock: fixed });
    await projector.rebuild({ tournamentId, snapshot: false });
    const [reused, legacy] = [...store.objects.keys()].filter((k) => k.startsWith('public/t/'));
    // reused: written by an old tournament that had this slug; legacy: written before objects carried a scope.
    store.objects.set(reused, { ...(store.objects.get(reused) as PublicObject), body: '{}', hash: 'old', scope: 'T#old-tournament', generation: 1e9 });
    store.objects.set(legacy, { ...(store.objects.get(legacy) as PublicObject), body: '{}', hash: 'old', scope: undefined as unknown as string, generation: 1e9 });
    const result = await projector.rebuild({ tournamentId, snapshot: false });
    expect(result.written).toEqual(expect.arrayContaining([reused, legacy]));
    expect(result.stale).toBe(0);
    expect(store.objects.get(reused)?.scope).toBe(`T#${tournamentId}`);
  });

  it('a writer superseded during its writes runs once more and converges to the current content', async () => {
    const inner = new MemoryPublicStore();
    const projector0 = new Projector({ table: h.runtime.deps.table, store: inner, clock: fixed });
    await projector0.rebuild({ tournamentId, snapshot: false });
    const key = `public/tid/${tournamentId}.json`;
    const current = inner.objects.get(key) as PublicObject;
    // An older state sits in the store (as if a slow, older rebuild had written it after a newer one skipped it).
    inner.objects.set(key, { ...current, body: '{"slug":"older"}', hash: 'older', generation: current.generation });
    let bumped = false;
    const store: PublicObjectStore = {
      put: async (object) => {
        // A newer rebuild starts while this one writes.
        if (!bumped) {
          bumped = true;
          await h.runtime.deps.table.update({ Key: keys.projectionGeneration(tournamentId), UpdateExpression: 'ADD generation :one', ExpressionAttributeValues: { ':one': 1 } });
        }
        return inner.put(object);
      },
    };
    const before = await counter();
    const result = await new Projector({ table: h.runtime.deps.table, store, clock: fixed }).rebuild({ tournamentId, snapshot: false });
    expect(result.passes).toBe(2);
    expect(await counter()).toBe(before + 3);
    // Pass 1 wrote the current content; pass 2 found it identical and left it (no PUT).
    expect(inner.objects.get(key)).toMatchObject({ body: current.body, generation: before + 1 });
  });

  it('stops after three passes when it keeps being superseded, with one log line', async () => {
    const inner = new MemoryPublicStore();
    const lines: { message: string; attributes?: Record<string, unknown> }[] = [];
    const store: PublicObjectStore = {
      put: async (object) => {
        await h.runtime.deps.table.update({ Key: keys.projectionGeneration(tournamentId), UpdateExpression: 'ADD generation :one', ExpressionAttributeValues: { ':one': 1 } });
        return inner.put({ ...object, hash: `${object.hash}-${Math.random()}` });
      },
    };
    const result = await new Projector({ table: h.runtime.deps.table, store, clock: fixed, logger: silentLogger(lines) }).rebuild({ tournamentId, snapshot: false });
    expect(result.passes).toBe(3);
    expect(lines.filter((l) => l.message === 'projector rebuild pass cap reached')).toHaveLength(1);
  });

  it('runs the per-file writes with bounded concurrency', async () => {
    const inner = new MemoryPublicStore();
    let inFlight = 0;
    let peak = 0;
    const store: PublicObjectStore = {
      put: async (object) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return inner.put(object);
      },
    };
    const result = await new Projector({ table: h.runtime.deps.table, store, clock: fixed }).rebuild({ tournamentId, snapshot: false });
    expect(result.written.length).toBeGreaterThan(8);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it('S3: skips an object of a newer generation, writes conditionally, and re-reads after a concurrent write', async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const heads: (Record<string, unknown> | number)[] = [];
    const puts: number[] = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<unknown> => {
        sent.push({ name: command.constructor.name, input: command.input });
        const reply = command.constructor.name === 'HeadObjectCommand' ? heads.shift() : puts.shift();
        if (typeof reply === 'number') throw Object.assign(new Error(`status ${reply}`), { $metadata: { httpStatusCode: reply } });
        return reply ?? {};
      },
    };
    const store = new S3PublicStore('bucket', client as unknown as ConstructorParameters<typeof S3PublicStore>[1]);
    const object = { key: 'public/tid/x.json', body: '{}', cacheControl: 'no-cache', contentType: 'application/json', generation: 100, hash: 'h1', scope: 'T#x' };

    heads.push({ ETag: '"e1"', Metadata: { generation: '200', hash: 'h0', scope: 'T#x' } });
    expect(await store.put(object)).toBe('stale');
    expect(sent.map((s) => s.name)).toEqual(['HeadObjectCommand']);

    // A newer generation of another scope (or of none) does not order against this one: write it.
    for (const scope of ['ORG#o', undefined]) {
      sent.length = 0;
      heads.push({ ETag: '"e1"', Metadata: { generation: '200', hash: 'h0', ...(scope ? { scope } : {}) } });
      expect(await store.put(object)).toBe('written');
      expect(sent[1].input).toMatchObject({ IfMatch: '"e1"', Metadata: { generation: '100', hash: 'h1', scope: 'T#x' } });
    }

    // Same content already stored: one HEAD, no PUT.
    sent.length = 0;
    heads.push({ ETag: '"e1"', Metadata: { generation: '50', hash: 'h1' } });
    expect(await store.put(object)).toBe('unchanged');
    expect(sent.map((s) => s.name)).toEqual(['HeadObjectCommand']);

    sent.length = 0;
    heads.push(404);
    expect(await store.put(object)).toBe('written');
    expect(sent[1].input).toMatchObject({ IfNoneMatch: '*', Metadata: { generation: '100', hash: 'h1', scope: 'T#x' } });

    // Someone wrote between the read and the write (412): read again; now it is newer, so leave it.
    sent.length = 0;
    heads.push({ ETag: '"e1"', Metadata: { generation: '50', scope: 'T#x' } }, { ETag: '"e2"', Metadata: { generation: '150', scope: 'T#x' } });
    puts.push(412);
    expect(await store.put(object)).toBe('stale');
    expect(sent.map((s) => s.name)).toEqual(['HeadObjectCommand', 'PutObjectCommand', 'HeadObjectCommand']);
    expect(sent[1].input).toMatchObject({ IfMatch: '"e1"' });

    // Only a 404 means absent. A 403 (missing s3:ListBucket or GetObject) is a real permission error: no blind write.
    sent.length = 0;
    heads.push(403);
    await expect(store.put(object)).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });
    expect(sent.map((s) => s.name)).toEqual(['HeadObjectCommand']);
  });

  it('reads its source with consistent reads', async () => {
    const reads: (boolean | undefined)[] = [];
    const table = h.runtime.deps.table;
    const spy = new Proxy(table, {
      get(target, prop, receiver) {
        // GSI queries (the org's tournament list) cannot be consistent; every base-table read must be.
        if (prop === 'queryAll') {
          return (input: Parameters<typeof target.queryAll>[0]) => {
            if (!input.IndexName) reads.push(input.ConsistentRead);
            return target.queryAll(input);
          };
        }
        if (prop === 'get') {
          return (key: Parameters<typeof target.get>[0], options?: { consistent?: boolean }) => {
            reads.push(options?.consistent);
            return target.get(key, options);
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    await loadTournamentSource(spy, tournamentId);
    expect(reads.length).toBeGreaterThan(5);
    expect(reads.every((r) => r === true)).toBe(true);
  });

  it('publishing a schedule rebuilds the public schedule', async () => {
    const t = (await h.tournament(owner, String((await h.runtime.deps.repos.tournaments.get(tournamentId))?.orgId), { settings: { minRestTimeMinutes: 0 } })).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const ws = await workspace(h, owner, t, 2, { category: { format: 'round_robin' } });
    await generate(h, owner, ws);
    const court = await createCourt(h, owner, t, 1);
    const generated = expectStatus(
      await h.call<{ scheduleVersion: number }>('POST', `/v1/tournaments/${t}/schedule`, { token: owner.token, body: { categoryIds: [ws.categoryId], courtIds: [court], startTime: '2026-12-05T09:00:00Z' }, headers: cmd() }),
      200,
    ).body;
    const store = new MemoryPublicStore();
    const projector = new Projector({ table: h.runtime.deps.table, store });
    const before = (await h.scanTable()).filter((i) => i.type === 'MatchState' && i.tournamentId === t);
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/schedule/publish`, { token: owner.token, body: { scheduleVersion: generated.scheduleVersion }, headers: cmd() }), 200);
    const after = (await h.scanTable()).filter((i) => i.type === 'MatchState' && i.tournamentId === t);
    // The publish is a MatchState change of the tournament: the stream maps it to one rebuild of that tournament.
    const changes = after.map((item) => ({ keys: { PK: item.PK, SK: item.SK }, newImage: item, oldImage: before.find((b) => b.SK === item.SK) }));
    const results = await projector.handleBatch(changes);
    expect(results.map((r) => r.tournamentId)).toEqual([t]);
    const schedule = [...store.objects.keys()].filter((k) => k.includes(t) || /schedule/.test(k));
    expect(schedule.length).toBeGreaterThan(0);
    expect(JSON.stringify([...store.objects.values()].map((o) => o.body))).toContain('2026-12-05T09:00:00.000Z');
  });

  it('shows the published copy of a ledger plan, not a later draft move (spec 03)', async () => {
    const t = (await h.tournament(owner, orgId)).id;
    expectStatus(await h.call('POST', `/v1/tournaments/${t}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
    const ws = await workspace(h, owner, t, 2, { category: { format: 'round_robin' } });
    const [match] = playable(await generate(h, owner, ws));
    const slot = { courtId: 'C1', start: 540, end: 570, flags: 'P', categoryId: ws.categoryId, personIds: [], owner: tournamentToken(t) };
    const published = { ...createLedger(t, '2026-12-05'), version: 1, slots: { [match!.id]: slot } };
    const draft = { ...published, version: 2, slots: { [match!.id]: { ...slot, start: 720, end: 750, flags: '' } } };
    const dayStart = venueDayStart('2026-12-05', 'UTC');
    await writePlanCopies(h.runtime.deps.table, createLedger(t, '2026-12-05'), published, [match!.id], dayStart, new Date().toISOString());
    await writePlanCopies(h.runtime.deps.table, published, draft, [match!.id], dayStart, new Date().toISOString());
    const store = new MemoryPublicStore();
    await new Projector({ table: h.runtime.deps.table, store }).handleBatch([{ keys: { PK: `TOURN#${t}`, SK: 'META' }, newImage: { type: 'Tournament' } }]);
    const bodies = JSON.stringify([...store.objects.values()].map((o) => o.body));
    expect(bodies).toContain('2026-12-05T09:00:00.000Z');
    expect(bodies).not.toContain('2026-12-05T12:00:00.000Z');

    // A legacy publish of the newer plan (before 3b moves those writers) is not hidden behind the older ledger copy.
    const state = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === match!.id)!;
    await h.runtime.deps.table.update({ Key: { PK: state.PK, SK: state.SK }, UpdateExpression: 'SET scheduleStatus = :p', ExpressionAttributeValues: { ':p': 'published' } });
    const again = new MemoryPublicStore();
    await new Projector({ table: h.runtime.deps.table, store: again }).handleBatch([{ keys: { PK: `TOURN#${t}`, SK: 'META' }, newImage: { type: 'Tournament' } }]);
    expect(JSON.stringify([...again.objects.values()].map((o) => o.body))).toContain('2026-12-05T12:00:00.000Z');
  });
});

describe('stream failure isolation (CP-128)', () => {
  it('a tournament whose rebuild throws does not hold back the others; its changes are reported', async () => {
    // Every write of the live tournament fails (an S3 outage for its keys); the draft tournament still completes.
    const live = await h.runtime.deps.repos.tournaments.get(tournamentId);
    const store = new MemoryPublicStore();
    const failing = {
      put: async (o: Parameters<MemoryPublicStore['put']>[0]): ReturnType<MemoryPublicStore['put']> =>
        o.key.includes(tournamentId) || o.key.includes(`/t/${String(live?.slug)}/`) ? Promise.reject(new Error('S3 down')) : store.put(o),
    };
    const projector = new Projector({ table: h.runtime.deps.table, store: failing });
    const change = (id: string, sequenceNumber: string) => ({ sequenceNumber, keys: { PK: `TOURN#${id}`, SK: 'META' }, newImage: { type: 'Tournament' } });
    const { results, failed } = await projector.handleBatchIsolated([change(tournamentId, '7'), change(draftId, '8'), change(tournamentId, '9')]);
    expect(results.map((r) => r.tournamentId)).toEqual([draftId]);
    expect(failed.map((c) => c.sequenceNumber)).toEqual(['7', '9']);
    expect(batchItemFailures(failed)).toEqual({ batchItemFailures: [{ itemIdentifier: '7' }] });
    expect(changesOf({ Records: [{ dynamodb: { SequenceNumber: '42', Keys: { PK: { S: 'TOURN#x' }, SK: { S: 'META' } } } }] })[0].sequenceNumber).toBe('42');
  });
});

describe('public link fields', () => {
  it('accepts web links only, so a script URL never reaches a public read model', async () => {
    const { isUri } = await import('../src/serializers');
    expect(isUri('https://sponsor.example/shop')).toBe(true);
    expect(isUri('http://sponsor.example')).toBe(true);
    expect(isUri('javascript:alert(document.domain)')).toBe(false);
    expect(isUri('data:text/html,<script>1</script>')).toBe(false);
    expect(isUri('sponsor.example')).toBe(false);
    expect(isUri(`https://sponsor.example/${'a'.repeat(2048)}`)).toBe(false);
  });
});

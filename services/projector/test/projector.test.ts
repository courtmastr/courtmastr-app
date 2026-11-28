// @vitest-environment node
// The projector: allow-list serializers carry no PII, every built file validates against its spec response schema,
// keys stay under public/, object keys follow the CloudFront mapping, changes coalesce per tournament, rebuilds
// are debounced and skip unchanged files, and DynamoDB Streams records decode to the same changes as the local feed.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cmd, completeWith, createCourt, expectStatus, generate, playable, workspace } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import { bracketKeys, scopeOf } from '../../api/src/data/bracket/scope';
import {
  assertPublicKey,
  batchItemFailures,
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
  scopesOf,
  toPlayerStandings,
  toPublicBracket,
  validateReadModels,
  type ReadModelFile,
} from '../src';

let h: Harness;
let owner: TestUser;
let tournamentId: string;
let draftId: string;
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
  const orgId = await h.org(owner);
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

  it('handleBatch rebuilds once per tournament in the batch', async () => {
    const projector = new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore() });
    const results = await projector.handleBatch([
      { keys: { PK: `TOURN#${tournamentId}#BRKT`, SK: 'S#x' }, newImage: { type: 'MatchState' } },
      { keys: { PK: `TOURN#${tournamentId}`, SK: 'COURT#x' }, newImage: { type: 'Court' } },
    ]);
    expect(results.map((r) => r.tournamentId)).toEqual([tournamentId]);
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

    const local = new Projector({ table: h.runtime.deps.table, store: new MemoryPublicStore(), debounceMs: 5 });
    local.notify([orgChange]);
    await local.flush();
    expect(local.results).toHaveLength(1);
  });
});

describe('stream failure isolation (CP-128)', () => {
  it('a tournament whose rebuild throws does not hold back the others; its changes are reported', async () => {
    // Every write of the live tournament fails (an S3 outage for its keys); the draft tournament still completes.
    const live = await h.runtime.deps.repos.tournaments.get(tournamentId);
    const store = new MemoryPublicStore();
    const failing = {
      put: async (o: Parameters<MemoryPublicStore['put']>[0]): Promise<void> =>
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

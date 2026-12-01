// @vitest-environment node
// Realtime units: connection authentication ($connect: staff JWT, volunteer session, public ticket behind the flag),
// channel authorization against the spec's x-websocket, the gateway's message handling (subscription cap, token
// expiry close 4401), broadcaster coalescing, reasons, public projections and gone-connection cleanup, the
// API Gateway poster's 410 mapping, the dev WebSocket framing and the stream pump.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { componentValidators } from '@courtmastr/api-schema/readmodel-validators';
import { signLiveTicket, verifyLiveTicket, InvalidLiveTicket, keys, type MatchStateRecord } from '@courtmastr/services-api';
import { ChangeFeed } from '@courtmastr/ddb-local-fake';
import { batchItemFailures } from '@courtmastr/services-projector';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseYaml } from '@redocly/openapi-core';
import { cmd, entitle, expectStatus, generate, workspace } from '../../api/test/support/workspace';
import { startHarness, type Harness, type TestUser } from '../../api/test/support/harness';
import { acceptKey, decodeFrame, encodeFrame, ProtocolError } from '../../api/dev/ws-server';
import { StreamPump } from '../../api/dev/stream-pump';
import {
  ApiGatewayPoster,
  THROTTLE_RETRY_BUDGET_MS,
  WARM_CONNECTION_ID,
  authenticateConnection,
  authorizeChannel,
  Broadcaster,
  CHANNEL_AUTHZ,
  coalesceChanges,
  ConnectionRejected,
  ConnectionStore,
  GoneConnection,
  parseChannel,
  POST_CONCURRENCY,
  RealtimeGateway,
  reasonOf,
  RecordingPoster,
} from '../src';

const here = path.dirname(fileURLToPath(import.meta.url));

let h: Harness;
let owner: TestUser;
let outsider: TestUser;
let tournamentId: string;
let sessionKey: string;

beforeAll(async () => {
  h = await startHarness();
  owner = await h.user('rt-unit-owner');
  outsider = await h.user('rt-unit-outsider');
  const orgId = await h.org(owner);
  tournamentId = (await h.tournament(owner, orgId)).id;
  expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  sessionKey = await h.runtime.deps.secrets.get('volunteerSessionKey');
  await entitle(h, tournamentId);
  // The first court read runs transition 3a: the venue's use item routes court changes to this tournament.
  expectStatus(await h.call('GET', `/v1/tournaments/${tournamentId}/courts`, { token: owner.token }), 200);
});

afterAll(async () => {
  await h.close();
});

const ticket = (tId = tournamentId, ticketId = `tk${Math.random().toString(36).slice(2, 10)}`, ttlMs = 60_000): string =>
  signLiveTicket({ tournamentId: tId, ticketId, expiresAtMs: h.clock.now().getTime() + ttlMs }, sessionKey);

const gateway = (poster = new RecordingPoster(), publicWsEnabled = true) => {
  const store = new ConnectionStore(h.runtime.deps.table);
  return { poster, store, gw: new RealtimeGateway({ deps: h.runtime.deps, store, poster, publicWsEnabled, apiBaseUrl: 'http://api/v1', publicBaseUrl: 'http://api/v1/public' }) };
};

describe('live tickets', () => {
  it('verify with the right key before expiry only', () => {
    const now = Date.now();
    const t = signLiveTicket({ tournamentId: 't1', ticketId: 'k1', expiresAtMs: now + 1000 }, 'key-a');
    expect(verifyLiveTicket(t, ['old', 'key-a'], now)).toEqual({ tournamentId: 't1', ticketId: 'k1', expiresAtMs: now + 1000 });
    expect(() => verifyLiveTicket(t, ['key-b'], now)).toThrow(InvalidLiveTicket);
    expect(() => verifyLiveTicket(t, ['key-a'], now + 1000)).toThrow('expired');
    const [prefix, , sig] = t.split('.');
    const forged = `${prefix}.${Buffer.from(JSON.stringify({ t: 't2', tid: 'k1', exp: now + 1000 })).toString('base64url')}.${sig}`;
    expect(() => verifyLiveTicket(forged, ['key-a'], now)).toThrow('bad signature');
  });

  it('createLiveTicket answers 404 LIVE_TICKETS_DISABLED while PUBLIC_WS_ENABLED is off', async () => {
    const t = await h.runtime.deps.repos.tournaments.get(tournamentId);
    const res = await h.call<{ code: string }>('POST', `/v1/public/tournaments/${t?.slug}/live-tickets`, {});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('LIVE_TICKETS_DISABLED');
  });
});

describe('$connect authentication', () => {
  const connect = (token: string | undefined, publicWsEnabled = true) => authenticateConnection(h.runtime.deps, token, { publicWsEnabled, nowMs: h.clock.now().getTime() });

  it('accepts a staff JWT with its expiry', async () => {
    const auth = await connect(owner.token);
    expect(auth.kind).toBe('staff');
    expect(auth.principal.kind).toBe('user');
    expect(auth.credentialExpiresAtMs).toBeGreaterThan(h.clock.now().getTime());
  });

  it('accepts a volunteer session', async () => {
    await h.setPin(owner, tournamentId, 'checkin', '730146');
    const auth = await connect(await h.volunteer(tournamentId, 'checkin', '730146'));
    expect(auth.kind).toBe('volunteer');
  });

  it('accepts a public ticket only with the flag on', async () => {
    const t = ticket();
    expect((await connect(t)).kind).toBe('public');
    await expect(connect(t, false)).rejects.toMatchObject({ closeCode: 4401 });
  });

  it('rejects a missing, malformed, expired or forged token with 4401', async () => {
    for (const bad of [undefined, '', 'garbage', `${owner.token}x`, ticket(tournamentId, 'k', -1)]) {
      const err = await connect(bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectionRejected);
      expect((err as ConnectionRejected).closeCode).toBe(4401);
    }
  });

  it('caps a public ticket at two open connections (4429) and frees the slot on $disconnect', async () => {
    const { gw } = gateway();
    const t = ticket();
    await gw.connect('c-a', t);
    await gw.connect('c-b', t);
    await expect(gw.connect('c-c', t)).rejects.toMatchObject({ closeCode: 4429 });
    await gw.disconnect('c-a');
    await gw.connect('c-c', t);
  });

  it('frees a slot once when $disconnect and a GoneException cleanup race on the same connection', async () => {
    const { gw, store } = gateway();
    const t = ticket();
    await gw.connect('r-a', t);
    await gw.connect('r-b', t);
    // Both removers read the record before either deletes it; only the one that deletes it releases the counters.
    await Promise.all([store.remove('r-a'), store.remove('r-a')]);
    await gw.connect('r-c', t);
    await expect(gw.connect('r-d', t)).rejects.toMatchObject({ closeCode: 4429 });
  });

  it('gives back the ticket and viewer slots when storing the connection fails', async () => {
    const { gw, store } = gateway();
    const t = ticket();
    const put = vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('throttled'));
    await expect(gw.connect('p-a', t)).rejects.toThrow('throttled');
    put.mockRestore();
    await gw.connect('p-b', t);
    await gw.connect('p-c', t);
  });
});

describe('channel authorization', () => {
  it('mirrors the spec x-websocket channels', () => {
    const spec = parseYaml(readFileSync(path.resolve(here, '../../../api/openapi.yaml'), 'utf8')) as {
      'x-websocket': { channels: Record<string, { 'x-courtmastr-authz': { anyOf: string[] } }> };
    };
    const channels = spec['x-websocket'].channels;
    expect([...CHANNEL_AUTHZ.tournament]).toEqual(channels['tournament/{tournamentId}']['x-courtmastr-authz'].anyOf);
    expect([...CHANNEL_AUTHZ.match]).toEqual(channels['match/{tournamentId}/{matchId}']['x-courtmastr-authz'].anyOf);
  });

  it('parses only spec channel names', () => {
    expect(parseChannel('tournament/t1')).toMatchObject({ kind: 'tournament', tournamentId: 't1', matchId: null });
    expect(parseChannel('match/t1/m1')).toMatchObject({ kind: 'match', tournamentId: 't1', matchId: 'm1' });
    for (const bad of ['tournament/', 'match/t1', 'court/t1', 'tournament/t1/x', 'tournament/../x']) expect(parseChannel(bad)).toBeNull();
  });

  it('allows members and the bound ticket, refuses everyone else', async () => {
    const channel = parseChannel(`tournament/${tournamentId}`);
    if (!channel) throw new Error('channel');
    const staff = await authenticateConnection(h.runtime.deps, owner.token, { publicWsEnabled: true, nowMs: Date.now() });
    const stranger = await authenticateConnection(h.runtime.deps, outsider.token, { publicWsEnabled: true, nowMs: Date.now() });
    expect(await authorizeChannel(h.runtime.deps, staff.principal, channel)).toBe(true);
    expect(await authorizeChannel(h.runtime.deps, stranger.principal, channel)).toBe(false);
    expect(await authorizeChannel(h.runtime.deps, { kind: 'ticket', tournamentId, ticketId: 'k' }, channel)).toBe(true);
    expect(await authorizeChannel(h.runtime.deps, { kind: 'ticket', tournamentId: 'other', ticketId: 'k' }, channel)).toBe(false);
  });
});

describe('gateway messages', () => {
  it('caps subscriptions at 10 and closes with 4401 once the token expires', async () => {
    const { gw, poster, store } = gateway();
    await gw.connect('c-cap', owner.token);
    for (let i = 0; i < 11; i += 1) await gw.message('c-cap', JSON.stringify({ action: 'subscribe', channel: `match/${tournamentId}/m${i}`, requestId: `r${i}` }));
    const replies = poster.sent.filter((s) => s.connectionId === 'c-cap').map((s) => s.message);
    expect(replies.slice(0, 10).every((m) => m.type === 'subscribed')).toBe(true);
    expect(replies[10]).toMatchObject({ type: 'error', requestId: 'r10', data: { code: 'TOO_MANY_SUBSCRIPTIONS' } });
    for (const m of replies) expect(componentValidators.WsEnvelope(m)).toBe(true);
    expect((await store.get('c-cap'))?.topics).toHaveLength(10);

    h.clock.advance(3601);
    try {
      await gw.message('c-cap', JSON.stringify({ action: 'ping' }));
      expect(poster.sent.at(-1)?.message).toMatchObject({ type: 'error', data: { code: 'TOKEN_EXPIRED' } });
      expect(poster.closed).toEqual([{ connectionId: 'c-cap', code: 4401 }]);
      expect(await store.get('c-cap')).toBeNull();
      const topics = (await h.scanTable()).filter((i) => String(i.SK) === 'CONN#c-cap');
      expect(topics).toHaveLength(0);
    } finally {
      h.clock.advance(-3601);
    }
  });
  it('drops the connection instead of throwing when the client left before the reply', async () => {
    const { gw, poster, store } = gateway();
    await gw.connect('c-gone', owner.token);
    poster.gone.add('c-gone');
    await expect(gw.message('c-gone', JSON.stringify({ action: 'ping' }))).resolves.toBeUndefined();
    expect(await store.get('c-gone')).toBeNull();
  });
});

describe('broadcaster', () => {
  const msItem = (over: Partial<MatchStateRecord> & Record<string, unknown>) => ({ type: 'MatchState', ...over });

  it('coalesces to the latest image per item, keeping the oldest old image', () => {
    const k = { PK: 'TOURN#t#BRKT', SK: 'S#1' };
    const out = coalesceChanges([
      { keys: k, oldImage: msItem({ ver: 1 }), newImage: msItem({ ver: 2 }) },
      { keys: { PK: 'TOURN#t', SK: 'PLAYER#x' }, newImage: { type: 'TournamentPlayer' } },
      { keys: k, oldImage: msItem({ ver: 2 }), newImage: msItem({ ver: 3 }) },
      { keys: { PK: 'TOURN#t', SK: 'COURT#c' }, newImage: { type: 'Court' } },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ keys: k, newImage: msItem({ ver: 3 }), oldImage: msItem({ ver: 1 }) });
  });

  it('names the reason of a change', () => {
    const base = { status: 'in_progress', scores: [{ gameNumber: 1, score1: 1, score2: 0 }], courtId: 'c', correctionCount: 0 } as unknown as MatchStateRecord;
    const w = (over: Record<string, unknown>) => ({ ...base, ...over }) as MatchStateRecord;
    expect(reasonOf(null, base)).toBe('other');
    expect(reasonOf(w({ status: 'ready' }), base)).toBe('start');
    expect(reasonOf(base, w({ status: 'completed' }))).toBe('complete');
    expect(reasonOf(base, w({ status: 'walkover' }))).toBe('walkover');
    expect(reasonOf(w({ status: 'completed' }), w({ status: 'scheduled' }))).toBe('reset');
    expect(reasonOf(base, w({ correctionCount: 1 }))).toBe('correction');
    expect(reasonOf(base, w({ scores: [{ gameNumber: 1, score1: 2, score2: 0 }] }))).toBe('point');
    expect(reasonOf(base, w({ courtId: 'd' }))).toBe('court');
    expect(reasonOf(base, w({ plannedStartAt: '2026-12-05T09:00:00Z' }))).toBe('schedule');
  });

  it('sends staff Match and public PublicMatch bodies, and removes gone connections', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const bracket = await generate(h, owner, ws);
    const matchId = bracket.matches[0].id;
    const { gw, poster, store } = gateway();
    await gw.connect('b-staff', owner.token);
    await gw.connect('b-public', ticket());
    await gw.connect('b-gone', owner.token);
    for (const id of ['b-staff', 'b-public', 'b-gone']) await gw.message(id, JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;
    poster.gone.add('b-gone');

    const items = await h.scanTable();
    const item = items.find((i) => i.type === 'MatchState' && i.apiMatchId === matchId) as Record<string, unknown>;
    const result = await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([{ keys: { PK: item.PK, SK: item.SK }, oldImage: { ...item, ver: 0 }, newImage: item }]);
    expect(result.events).toBe(1);
    expect(result.gone).toEqual(['b-gone']);
    expect(await store.get('b-gone')).toBeNull();

    const staff = poster.sent.find((s) => s.connectionId === 'b-staff')?.message as { data: { match: Record<string, unknown> } };
    const pub = poster.sent.find((s) => s.connectionId === 'b-public')?.message as { data: { match: Record<string, unknown> } };
    expect(componentValidators.MatchUpdatedEvent(staff.data)).toBe(true);
    expect(componentValidators.MatchUpdatedEvent(pub.data)).toBe(true);
    expect(componentValidators.PublicMatch(pub.data.match)).toBe(true);
    expect(staff.data.match.participant1Id).toBeDefined();
    expect(pub.data.match.participant1Id).toBeUndefined();
  });

  it('a removed item becomes a resync on the tournament channel', async () => {
    const { gw, poster, store } = gateway();
    await gw.connect('r-staff', owner.token);
    await gw.message('r-staff', JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([{ keys: { ...keys.court(tournamentId, 'gone-court') }, oldImage: { type: 'Court' } }]);
    expect(poster.sent.find((s) => s.connectionId === 'r-staff')?.message).toMatchObject({ type: 'resync', channel: `tournament/${tournamentId}` });
  });

  const courtRemoved = () => [{ keys: { ...keys.court(tournamentId, 'c-x') }, oldImage: { type: 'Court' } }];

  it('a court change at a shared venue reaches every tournament using the venue (slice 3)', async () => {
    const other = (await h.tournament(owner, (await h.runtime.deps.repos.tournaments.get(tournamentId))?.orgId ?? '')).id;
    await h.runtime.deps.table.put({ Item: { ...keys.venueUse(tournamentId, other), type: 'VenueUse', venueId: tournamentId, tournamentId: other, holderName: 'Other', status: 'active' } });
    const { gw, poster, store } = gateway();
    await gw.connect('v-a', owner.token);
    await gw.message('v-a', JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    await gw.connect('v-b', owner.token);
    await gw.message('v-b', JSON.stringify({ action: 'subscribe', channel: `tournament/${other}` }));
    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle(courtRemoved());
    expect(poster.sent.find((s) => s.connectionId === 'v-a')?.message).toMatchObject({ type: 'resync', channel: `tournament/${tournamentId}` });
    expect(poster.sent.find((s) => s.connectionId === 'v-b')?.message).toMatchObject({ type: 'resync', channel: `tournament/${other}` });
    await h.runtime.deps.table.delete({ Key: keys.venueUse(tournamentId, other) });
  });

  it('a ledger change is scheduleUpdated for staff of every tournament at the venue, never for a public ticket (spec 03)', async () => {
    const other = (await h.tournament(owner, (await h.runtime.deps.repos.tournaments.get(tournamentId))?.orgId ?? '')).id;
    await h.runtime.deps.table.put({ Item: { ...keys.venueUse(tournamentId, other), type: 'VenueUse', venueId: tournamentId, tournamentId: other, holderName: 'Other', status: 'active' } });
    const { gw, poster, store } = gateway();
    await gw.connect('s-a', owner.token);
    await gw.connect('s-b', owner.token);
    await gw.connect('s-public', ticket());
    for (const [id, t] of [['s-a', tournamentId], ['s-b', other], ['s-public', tournamentId]]) await gw.message(id, JSON.stringify({ action: 'subscribe', channel: `tournament/${t}` }));
    poster.sent.length = 0;
    const ledgerKey = keys.ledger(tournamentId, '2026-12-05');
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([{ keys: { ...ledgerKey }, newImage: { ...ledgerKey, type: 'Ledger', day: '2026-12-05', ver: 4, windowsVer: 1, slots: {}, windows: [] } }]);
    const sentTo = (id: string) => poster.sent.filter((s) => s.connectionId === id).map((s) => s.message as { type: string; data: Record<string, unknown> });
    expect(sentTo('s-a')).toMatchObject([{ type: 'scheduleUpdated', data: { tournamentId, venueId: tournamentId, day: '2026-12-05', version: 4 } }]);
    expect(componentValidators.ScheduleUpdatedEvent(sentTo('s-a')[0].data)).toBe(true);
    expect(sentTo('s-b')).toMatchObject([{ type: 'scheduleUpdated', data: { tournamentId: other, version: 4 } }]);
    expect(sentTo('s-public')).toEqual([]);

    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([{ keys: { ...ledgerKey }, oldImage: { type: 'Ledger' } }]);
    expect(sentTo('s-a')).toMatchObject([{ type: 'resync' }]);
    expect(sentTo('s-public')).toEqual([]);
    await h.runtime.deps.table.delete({ Key: keys.venueUse(tournamentId, other) });
  });

  it("sends another event's court hold as in_use with heldBy and no match (slice 3)", async () => {
    const other = (await h.tournament(owner, (await h.runtime.deps.repos.tournaments.get(tournamentId))?.orgId ?? '')).id;
    await h.runtime.deps.table.put({ Item: { ...keys.venueUse(tournamentId, other), type: 'VenueUse', venueId: tournamentId, tournamentId: other, holderName: 'Fall Classic', status: 'active' } });
    const { gw, poster, store } = gateway();
    await gw.connect('h-a', owner.token);
    await gw.message('h-a', JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;
    const ref = { scope: 'S#c#_', matchId: 'their-match', bracketMatchId: '1', tournamentId: other, holderName: 'Fall Classic' };
    const image = { ...keys.court(tournamentId, 'c-held'), type: 'Court', id: 'c-held', venueId: tournamentId, name: 'Court 9', number: 9, status: 'in_use', currentMatch: ref, ver: 2, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' };
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([{ keys: { ...keys.court(tournamentId, 'c-held') }, newImage: image }]);
    const sent = poster.sent.find((s) => s.connectionId === 'h-a')?.message as { type: string; data: { court: Record<string, unknown>; currentMatch: unknown } };
    expect(sent.type).toBe('courtUpdated');
    expect(sent.data.court).toMatchObject({ status: 'in_use', heldBy: { holderName: 'In use' } });
    expect(sent.data.court.currentMatch).toBeUndefined();
    expect(sent.data.currentMatch).toBeNull();
    await h.runtime.deps.table.delete({ Key: keys.venueUse(tournamentId, other) });
  });

  it('never sends a league session fixture to a public ticket: match, standings, court or replay (spec 05)', async () => {
    const ws = await workspace(h, owner, tournamentId, 2);
    const bracket = await generate(h, owner, ws);
    const matchId = bracket.matches[0].id;
    // The category becomes a hidden league session category, as createLeagueSession makes it.
    await h.runtime.deps.table.update({ Key: keys.category(tournamentId, ws.categoryId), UpdateExpression: 'SET #f = :f', ExpressionAttributeNames: { '#f': 'format' }, ExpressionAttributeValues: { ':f': 'league_session' } });
    const { gw, poster, store } = gateway();
    await gw.connect('l-staff', owner.token);
    await gw.connect('l-public', ticket());
    for (const id of ['l-staff', 'l-public']) await gw.message(id, JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;

    const item = (await h.scanTable()).find((i) => i.type === 'MatchState' && i.apiMatchId === matchId) as Record<string, unknown>;
    const done = { ...item, status: 'completed', winnerId: item.participant1Id, ver: Number(item.ver) + 1 };
    const court = { ...keys.court(tournamentId, 'c-league'), type: 'Court', id: 'c-league', venueId: tournamentId, name: 'Court 7', number: 7, status: 'in_use', currentMatch: { scope: item.scope, matchId, bracketMatchId: item.bracketMatchId }, ver: 2, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' };
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([
      { keys: { PK: item.PK, SK: item.SK }, oldImage: item, newImage: done },
      { keys: { ...keys.court(tournamentId, 'c-league') }, newImage: court },
    ]);
    const types = (id: string) => poster.sent.filter((s) => s.connectionId === id).map((s) => s.message.type);
    expect(types('l-staff')).toEqual(expect.arrayContaining(['matchUpdated', 'standingsUpdated', 'courtUpdated']));
    expect(types('l-public')).toEqual(['courtUpdated']);
    const pubCourt = poster.sent.find((s) => s.connectionId === 'l-public')?.message as { data: { currentMatch: unknown } };
    expect(pubCourt.data.currentMatch).toBeNull();

    // A late public subscriber asking for a replay gets no fixture either; staff does.
    poster.sent.length = 0;
    const since = new Date(h.clock.now().getTime() - 60_000).toISOString();
    await gw.connect('l-replay-pub', ticket());
    await gw.connect('l-replay-staff', owner.token);
    for (const id of ['l-replay-pub', 'l-replay-staff']) await gw.message(id, JSON.stringify({ action: 'subscribe', channel: `match/${tournamentId}/${matchId}`, since }));
    expect(types('l-replay-pub')).toEqual(['subscribed']);
    expect(types('l-replay-staff')).toEqual(['subscribed', 'matchUpdated']);
  });

  it('closes an expired-credential subscriber with 4401 instead of delivering to it (CP-126)', async () => {
    const { gw, poster, store } = gateway();
    await gw.connect('x-staff', owner.token);
    await gw.message('x-staff', JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;
    h.clock.advance(3601);
    try {
      const result = await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle(courtRemoved());
      const toIt = poster.sent.filter((s) => s.connectionId === 'x-staff').map((s) => s.message);
      expect(toIt).toEqual([expect.objectContaining({ type: 'error', data: expect.objectContaining({ code: 'TOKEN_EXPIRED' }) })]);
      expect(poster.closed).toContainEqual({ connectionId: 'x-staff', code: 4401 });
      expect(result.expired).toContain('x-staff');
      expect(await store.get('x-staff')).toBeNull();
      expect((await h.scanTable()).filter((i) => String(i.SK) === 'CONN#x-staff')).toHaveLength(0);
    } finally {
      h.clock.advance(-3601);
    }
  });

  it('deletes an orphaned topic item of a gone connection even without its WSCONN item (CP-127)', async () => {
    const { poster, store } = gateway();
    const nowSeconds = Math.floor(h.clock.now().getTime() / 1000);
    await h.runtime.deps.table.put({ Item: { ...keys.wsTopic(`tournament/${tournamentId}`, 'orphan'), type: 'WsSubscription', connectionId: 'orphan', kind: 'staff', expiresAt: nowSeconds + 600 } });
    poster.gone.add('orphan');
    const result = await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle(courtRemoved());
    expect(result.gone).toEqual(['orphan']);
    expect((await h.scanTable()).filter((i) => String(i.SK) === 'CONN#orphan')).toHaveLength(0);
  });

  it('posts to a 220-subscriber channel in one round, not waves of 50; a failed post is counted (spec 01, 2 s gate)', async () => {
    const { store } = gateway();
    const nowSeconds = Math.floor(h.clock.now().getTime() / 1000);
    const ids = Array.from({ length: 220 }, (_, i) => `fan-${i}`);
    for (const id of ids) await h.runtime.deps.table.put({ Item: { ...keys.wsTopic(`tournament/${tournamentId}`, id), type: 'WsSubscription', connectionId: id, kind: 'staff', expiresAt: nowSeconds + 600 } });
    let inFlight = 0;
    let maxInFlight = 0;
    const poster = new RecordingPoster();
    const slow = {
      post: async (connectionId: string, data: string): Promise<void> => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        if (connectionId === 'fan-7') throw new Error('Throttled');
        return poster.post(connectionId, data);
      },
      close: (connectionId: string, code: number) => poster.close(connectionId, code),
    };
    try {
      const result = await new Broadcaster({ deps: h.runtime.deps, store, poster: slow }).handle(courtRemoved());
      expect(maxInFlight).toBeGreaterThanOrEqual(220);
      expect(maxInFlight).toBeLessThanOrEqual(POST_CONCURRENCY);
      expect(poster.sent.filter((x) => x.connectionId.startsWith('fan-'))).toHaveLength(219);
      expect(result.postFailures).toBe(1);
    } finally {
      for (const id of ids) await h.runtime.deps.table.delete({ Key: keys.wsTopic(`tournament/${tournamentId}`, id) });
    }
  });

  it('isolates a poison change: the rest of the batch is delivered and the poison one is reported (CP-128)', async () => {
    const { gw, poster, store } = gateway();
    await gw.connect('p-staff', owner.token);
    await gw.message('p-staff', JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}` }));
    poster.sent.length = 0;
    // structuredClone of a function throws: stands in for any item the event builders cannot read.
    const poison = { sequenceNumber: '200', keys: { PK: `TOURN#${tournamentId}#BRKT`, SK: 'S#poison' }, newImage: { type: 'MatchState', scores: () => 0 } };
    const result = await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle([poison, ...courtRemoved()]);
    expect(result.failed.map((c) => c.sequenceNumber)).toEqual(['200']);
    expect(poster.sent.find((s) => s.connectionId === 'p-staff')?.message).toMatchObject({ type: 'resync' });
    expect(batchItemFailures(result.failed)).toEqual({ batchItemFailures: [{ itemIdentifier: '200' }] });
  });
});

describe('batchItemFailures', () => {
  it('reports the lowest failed sequence number, none when nothing failed, and throws when one cannot be named', () => {
    expect(batchItemFailures([])).toEqual({ batchItemFailures: [] });
    const at = (sequenceNumber?: string) => ({ ...(sequenceNumber ? { sequenceNumber } : {}), keys: {} });
    expect(batchItemFailures([at('1000'), at('999'), at('10001')])).toEqual({ batchItemFailures: [{ itemIdentifier: '999' }] });
    expect(() => batchItemFailures([at('5'), at()])).toThrow('cannot be reported');
  });

  it('coalescing keeps the earliest sequence number of an item', () => {
    const k = { PK: 'TOURN#t#BRKT', SK: 'S#1' };
    const out = coalesceChanges([
      { sequenceNumber: '10', keys: k, newImage: { type: 'MatchState', ver: 1 } },
      { sequenceNumber: '11', keys: k, newImage: { type: 'MatchState', ver: 2 } },
    ]);
    expect(out[0].sequenceNumber).toBe('10');
  });
});

describe('ApiGatewayPoster', () => {
  it('maps 410 GoneException to GoneConnection and passes other errors through', async () => {
    const gone = new ApiGatewayPoster('https://x', { send: () => Promise.reject(Object.assign(new Error('gone'), { name: 'GoneException', $metadata: { httpStatusCode: 410 } })) });
    await expect(gone.post('c1', '{}')).rejects.toBeInstanceOf(GoneConnection);
    await expect(gone.close('c1')).resolves.toBeUndefined();
    const broken = new ApiGatewayPoster('https://x', { send: () => Promise.reject(Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 500 } })) });
    await expect(broken.post('c1', '{}')).rejects.toThrow('boom');
  });

  const throttled = (): Error => Object.assign(new Error('Too Many Requests'), { name: 'TooManyRequestsException', $metadata: { httpStatusCode: 429 } });
  const fakeTiming = () => {
    let clock = 0;
    const waits: number[] = [];
    return { waits, timing: { now: () => clock, random: () => 0.5, sleep: async (ms: number) => { waits.push(ms); clock += ms; } } };
  };

  it('retries a throttled post with jittered, growing waits and then delivers it', async () => {
    let calls = 0;
    const { waits, timing } = fakeTiming();
    const poster = new ApiGatewayPoster('https://x', { send: () => (++calls < 4 ? Promise.reject(throttled()) : Promise.resolve({})) }, timing);
    await expect(poster.post('c1', '{}')).resolves.toBeUndefined();
    expect(calls).toBe(4);
    expect(waits).toEqual([25, 50, 100]);
  });

  it('gives up on a throttled post once the retry budget is spent', async () => {
    let calls = 0;
    const { waits, timing } = fakeTiming();
    const poster = new ApiGatewayPoster('https://x', { send: () => { calls += 1; return Promise.reject(throttled()); } }, timing);
    await expect(poster.post('c1', '{}')).rejects.toThrow('Too Many Requests');
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(THROTTLE_RETRY_BUDGET_MS);
    expect(calls).toBe(waits.length + 1);
  });

  it('warms the socket pool with one ignored probe per socket, aimed at a connection that cannot exist', async () => {
    const targets: string[] = [];
    const poster = new ApiGatewayPoster('https://x', {
      send: (command) => {
        targets.push(String((command.input as { ConnectionId?: string }).ConnectionId));
        return targets.length % 2 ? Promise.reject(Object.assign(new Error('gone'), { name: 'GoneException', $metadata: { httpStatusCode: 410 } })) : Promise.resolve({});
      },
    });
    await expect(poster.warm(4)).resolves.toBeUndefined();
    expect(targets).toEqual(Array(4).fill(WARM_CONNECTION_ID));
  });

  it('does not retry an error that is not a throttle', async () => {
    let calls = 0;
    const { waits, timing } = fakeTiming();
    const poster = new ApiGatewayPoster('https://x', { send: () => { calls += 1; return Promise.reject(Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 500 } })); } }, timing);
    await expect(poster.post('c1', '{}')).rejects.toThrow('boom');
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });
});

describe('dev WebSocket framing (RFC 6455)', () => {
  const masked = (opcode: number, payload: Buffer, fin = true): Buffer => {
    const mask = Buffer.from([1, 2, 3, 4]);
    const len = payload.length;
    const first = (fin ? 0x80 : 0) | opcode;
    let header: Buffer;
    if (len < 126) header = Buffer.from([first, 0x80 | len]);
    else if (len < 65_536) header = Buffer.from([first, 0x80 | 126, len >> 8, len & 0xff]);
    else {
      header = Buffer.alloc(10);
      header[0] = first;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
  };

  it('computes the RFC example accept key', () => {
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('decodes masked frames of every length class and waits for partial ones', () => {
    for (const size of [5, 300, 65_536]) {
      const payload = Buffer.alloc(size, 'a');
      const frame = masked(0x1, payload);
      expect(decodeFrame(frame.subarray(0, frame.length - 1))).toBeNull();
      const out = decodeFrame(frame);
      expect(out?.payload.equals(payload)).toBe(true);
      expect(out?.size).toBe(frame.length);
    }
  });

  it('rejects unmasked, oversized and fragmented control frames', () => {
    expect(() => decodeFrame(Buffer.from([0x81, 0x01, 0x61]))).toThrow(ProtocolError);
    expect(() => decodeFrame(Buffer.concat([Buffer.from([0x81, 0xff]), Buffer.alloc(8, 0xff)]))).toThrow('frame too large');
    expect(() => decodeFrame(masked(0x9, Buffer.from('x'), false))).toThrow('invalid control frame');
  });

  it('encodes unmasked server frames', () => {
    expect([...encodeFrame(0x1, Buffer.from('hi'))]).toEqual([0x81, 2, 0x68, 0x69]);
    expect(encodeFrame(0x1, Buffer.alloc(200)).subarray(0, 4)).toEqual(Buffer.from([0x81, 126, 0, 200]));
    expect(encodeFrame(0x1, Buffer.alloc(70_000))[1]).toBe(127);
  });
});

describe('stream pump', () => {
  it('drains an empty feed and later delivers every record in order, once (CP-124)', async () => {
    const feed = new ChangeFeed('t');
    const seen: string[] = [];
    const pump = new StreamPump({ source: feed, consumers: [{ name: 'c', handle: async (cs) => void seen.push(...cs.map((c) => String(c.keys.SK))) }], windowMs: 1 }).start();
    await pump.drain();
    await pump.drain();
    for (let i = 0; i < 5; i += 1) feed.append({ PK: 'p', SK: `s${i}` }, undefined, { PK: 'p', SK: `s${i}`, v: i });
    await pump.drain();
    feed.append({ PK: 'p', SK: 's5' }, undefined, { PK: 'p', SK: 's5' });
    await new Promise((r) => setTimeout(r, 20));
    await pump.drain();
    pump.stop();
    expect(seen).toEqual(['s0', 's1', 's2', 's3', 's4', 's5']);
    expect(pump.delivered).toBe(6);
  });
});

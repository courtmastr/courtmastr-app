// @vitest-environment node
// E7 end to end on the local runner: a write through the HTTP API lands in the fake's change feed, the stream pump
// replays it to the broadcaster (which delivers matchUpdated to a real WebSocket client on /ws) and to the
// projector (which rewrites the public read models the runner serves at the CloudFront paths). Also: $connect
// authentication (staff JWT, volunteer session, public live ticket behind PUBLIC_WS_ENABLED), channel authz, the
// subscription cap, public payloads carrying no PII, conditional GETs and $disconnect cleanup.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { componentValidators, readModelValidators } from '@courtmastr/api-schema/readmodel-validators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/data/keys';
import { startHarness, uuid, type Harness, type TestUser } from './support/harness';
import { cmd, createCourt, entitle, expectStatus, generate, getMatch, workspace, type MatchView } from './support/workspace';

interface WsMessage {
  readonly type: string;
  readonly channel?: string;
  readonly requestId?: string;
  readonly data?: Record<string, unknown>;
  readonly [extra: string]: unknown;
}

interface Client {
  readonly socket: WebSocket;
  readonly messages: WsMessage[];
  send(message: Record<string, unknown>): void;
  next(predicate: (m: WsMessage) => boolean, timeoutMs?: number): Promise<WsMessage>;
  closed: Promise<number>;
}

let h: Harness;
let owner: TestUser;
let outsider: TestUser;
let orgId: string;
let publicDir: string;
let tournamentId: string;
let slug: string;
const clients: Client[] = [];

const wsUrl = (token: string): string => `${h.server.url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}`;

/** Opens a WebSocket; resolves once open, rejects when the upgrade is refused. */
const connect = (token: string): Promise<Client> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl(token));
    const messages: WsMessage[] = [];
    const waiters: { predicate: (m: WsMessage) => boolean; resolve: (m: WsMessage) => void }[] = [];
    let resolveClosed: (code: number) => void = () => undefined;
    const closed = new Promise<number>((done) => {
      resolveClosed = done;
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as WsMessage;
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    socket.addEventListener('close', (event) => resolveClosed(event.code));
    socket.addEventListener('error', () => reject(new Error('upgrade refused')));
    socket.addEventListener('open', () => {
      const client: Client = {
        socket,
        messages,
        closed,
        send: (message) => socket.send(JSON.stringify(message)),
        next: (predicate, timeoutMs = 3000) => {
          const seen = messages.find(predicate);
          if (seen) return Promise.resolve(seen);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`no matching message; got ${JSON.stringify(messages.map((m) => m.type))}`)), timeoutMs);
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(timer);
                done(m);
              },
            });
          });
        },
      };
      clients.push(client);
      resolve(client);
    });
  });

const subscribe = async (client: Client, channel: string): Promise<WsMessage> => {
  const requestId = uuid();
  client.send({ action: 'subscribe', channel, requestId });
  return client.next((m) => m.requestId === requestId);
};

const matchPath = (matchId: string, suffix = ''): string => `/v1/tournaments/${tournamentId}/matches/${matchId}${suffix}`;

const point = (matchId: string, seq: number, side: 'participant1' | 'participant2' = 'participant1') =>
  h.call('POST', matchPath(matchId, '/points'), { token: owner.token, body: { seq, side, delta: 1, gameNumber: 1 }, headers: { 'idempotency-key': uuid() } });

/** Walks a JSON value and collects every key (PII checks). */
const allKeys = (value: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
};
const PII_KEYS = ['email', 'phone', 'userId', 'paymentNote', 'contactEmail', 'dateOfBirth', 'notes'];

let match: MatchView;
let courtId: string;

beforeAll(async () => {
  publicDir = await mkdtemp(path.join(tmpdir(), 'courtmastr-public-'));
  h = await startHarness({ realtime: { publicDir, publicWsEnabled: true, debounceMs: 10, windowMs: 5 } });
  owner = await h.user('rt-owner');
  outsider = await h.user('rt-outsider');
  orgId = await h.org(owner);
  const t = await h.tournament(owner, orgId, { settings: { minRestTimeMinutes: 0, gamesPerMatch: 3, pointsToWin: 5, mustWinBy: 2, maxPoints: 7 } });
  tournamentId = t.id;
  slug = String(t.slug);
  expectStatus(await h.call('POST', `/v1/tournaments/${tournamentId}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  const ws = await workspace(h, owner, tournamentId, 2);
  const bracket = await generate(h, owner, ws);
  match = bracket.matches[0];
  courtId = await createCourt(h, owner, tournamentId, 1);
  await entitle(h, tournamentId);
  await h.runtime.realtime?.settle();
});

afterAll(async () => {
  for (const c of clients) c.socket.close();
  await h.close();
  await rm(publicDir, { recursive: true, force: true });
});

describe('public read models on the local runner', () => {
  it('serves projector-written files at the read-model paths with Cache-Control, ETag and 304', async () => {
    const res = await fetch(`${h.server.url}/v1/public/tournaments/${slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=30, stale-while-revalidate=60');
    const body = (await res.json()) as Record<string, unknown>;
    expect(readModelValidators.getPublicTournament(body)).toBe(true);
    expect(body.slug).toBe(slug);
    const etag = res.headers.get('etag') as string;
    const again = await fetch(`${h.server.url}/v1/public/tournaments/${slug}`, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
    expect((await fetch(`${h.server.url}/v1/public/tournaments/no-such-slug`)).status).toBe(404);
  });

  it('serves the org lists by `when` and treats a missing `when` as all', async () => {
    const org = await h.runtime.deps.repos.orgs.get(orgId);
    const all = await fetch(`${h.server.url}/v1/public/orgs/${org?.slug}/tournaments`);
    expect(all.status).toBe(200);
    const items = ((await all.json()) as { items: { slug: string }[] }).items;
    expect(items.map((i) => i.slug)).toContain(slug);
    expect((await fetch(`${h.server.url}/v1/public/orgs/${org?.slug}/tournaments?when=past`)).status).toBe(200);
  });

  it('carries no PII in any public file', async () => {
    const res = await fetch(`${h.server.url}/v1/public/tournaments/${slug}/participants`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const found = allKeys(body);
    for (const k of PII_KEYS) expect(found.has(k)).toBe(false);
  });
});

describe('$connect', () => {
  it('refuses a missing or invalid token at the upgrade', async () => {
    await expect(connect('')).rejects.toThrow('upgrade refused');
    await expect(connect('not-a-token')).rejects.toThrow('upgrade refused');
    const items = await h.scanTable();
    expect(items.filter((i) => String(i.PK).startsWith('WSCONN#'))).toHaveLength(0);
  });

  it('answers ping, rejects bad messages and channels the caller may not read', async () => {
    const client = await connect(owner.token);
    client.send({ action: 'ping' });
    expect((await client.next((m) => m.type === 'pong')).type).toBe('pong');
    client.socket.send('{"action":"dance"}');
    const bad = await client.next((m) => m.type === 'error');
    expect(componentValidators.WsEnvelope(bad)).toBe(true);
    expect(componentValidators.WsError(bad.data)).toBe(true);
    expect((bad.data as { code: string }).code).toBe('INVALID_MESSAGE');

    const intruder = await connect(outsider.token);
    const denied = await subscribe(intruder, `tournament/${tournamentId}`);
    expect(denied.type).toBe('error');
    expect((denied.data as { code: string }).code).toBe('FORBIDDEN_CHANNEL');
  });

  it('caps a connection at 10 subscriptions', async () => {
    const client = await connect(owner.token);
    for (let i = 0; i < 10; i += 1) expect((await subscribe(client, `match/${tournamentId}/m${i}`)).type).toBe('subscribed');
    const over = await subscribe(client, `match/${tournamentId}/m10`);
    expect((over.data as { code: string }).code).toBe('TOO_MANY_SUBSCRIPTIONS');
    const unsubscribed = await (async () => {
      const requestId = uuid();
      client.send({ action: 'unsubscribe', channel: `match/${tournamentId}/m0`, requestId });
      return client.next((m) => m.requestId === requestId);
    })();
    expect(unsubscribed.type).toBe('unsubscribed');
    expect((await subscribe(client, `match/${tournamentId}/m10`)).type).toBe('subscribed');
  });

  it('accepts a volunteer session token for its tournament', async () => {
    await h.setPin(owner, tournamentId, 'scorekeeper', '482913');
    const volunteerToken = await h.volunteer(tournamentId, 'scorekeeper', '482913');
    const client = await connect(volunteerToken);
    const ack = await subscribe(client, `match/${tournamentId}/${match.id}`);
    expect(ack.type).toBe('subscribed');
    expect((ack.data as { snapshotUrl: string }).snapshotUrl).toBe(`${h.server.url}/v1/tournaments/${tournamentId}/matches/${match.id}`);
  });
});

describe('score -> stream -> broadcaster + projector', () => {
  it('delivers matchUpdated to staff and public subscribers and updates the public match file', async () => {
    const staff = await connect(owner.token);
    expect((await subscribe(staff, `match/${tournamentId}/${match.id}`)).type).toBe('subscribed');

    const ticketRes = expectStatus(await h.call<{ ticket: string; wsUrl: string; tournamentId: string }>('POST', `/v1/public/tournaments/${slug}/live-tickets`, {}), 201);
    expect(componentValidators.LiveTicket(ticketRes.body)).toBe(true);
    expect(ticketRes.headers.get('cache-control')).toBe('no-store');
    expect(ticketRes.body.wsUrl).toBe(`${h.server.url.replace(/^http/, 'ws')}/ws`);
    const viewer = await connect(ticketRes.body.ticket);
    const viewerAck = await subscribe(viewer, `tournament/${tournamentId}`);
    expect(viewerAck.type).toBe('subscribed');
    expect((viewerAck.data as { snapshotUrl: string }).snapshotUrl).toBe(`${h.server.url}/v1/public/tournaments/${slug}/live`);
    const otherTournament = await subscribe(viewer, `tournament/someone-else`);
    expect((otherTournament.data as { code: string }).code).toBe('FORBIDDEN_CHANNEL');

    const current = await getMatch(h, owner, tournamentId, match.id);
    expectStatus(await h.call('POST', matchPath(match.id, '/start'), { token: owner.token, body: { courtId }, headers: cmd(current.version) }), 200);
    expectStatus(await point(match.id, 1), 200);
    await h.runtime.realtime?.settle();

    const staffEvent = await staff.next((m) => m.type === 'matchUpdated' && (m.data as { reason: string }).reason === 'point');
    expect(componentValidators.WsEnvelope(staffEvent)).toBe(true);
    expect(componentValidators.MatchUpdatedEvent(staffEvent.data)).toBe(true);
    const staffMatch = (staffEvent.data as { match: { scores: { score1: number }[] } }).match;
    expect(staffMatch.scores[0].score1).toBe(1);

    const publicEvent = await viewer.next((m) => m.type === 'matchUpdated' && (m.data as { reason: string }).reason === 'point');
    expect(componentValidators.MatchUpdatedEvent(publicEvent.data)).toBe(true);
    expect(componentValidators.PublicMatch((publicEvent.data as { match: unknown }).match)).toBe(true);
    for (const k of PII_KEYS) expect(allKeys(publicEvent).has(k)).toBe(false);
    // The start went out too (court change and status), and every event carries the match version.
    expect(staff.messages.some((m) => m.type === 'matchUpdated' && (m.data as { reason: string }).reason === 'start')).toBe(true);
    const courtEvent = viewer.messages.find((m) => m.type === 'courtUpdated');
    expect(courtEvent).toBeDefined();
    // Spec 02: the event carries the on-deck slot (null here: nothing is called to the court).
    expect(componentValidators.CourtUpdatedEvent(courtEvent?.data)).toBe(true);
    expect(courtEvent?.data).toMatchObject({ onDeckMatch: null, calledAt: null });

    const file = await fetch(`${h.server.url}/v1/public/tournaments/${slug}/matches/${match.id}`);
    expect(file.status).toBe(200);
    const body = (await file.json()) as Record<string, unknown>;
    expect(readModelValidators.getPublicMatch(body)).toBe(true);
    const live = await fetch(`${h.server.url}/v1/public/tournaments/${slug}/live`);
    expect(readModelValidators.getPublicLiveMatches(await live.json())).toBe(true);
  });

  it('coalesces a burst of points into one rebuild per tournament', async () => {
    const before = h.runtime.realtime?.projector.results.length ?? 0;
    for (let seq = 2; seq <= 4; seq += 1) expectStatus(await point(match.id, seq, 'participant2'), 200);
    await h.runtime.realtime?.settle();
    const rebuilds = (h.runtime.realtime?.projector.results ?? []).slice(before).filter((r) => r.tournamentId === tournamentId);
    expect(rebuilds.length).toBeGreaterThanOrEqual(1);
    expect(rebuilds.length).toBeLessThan(3);
    expect(rebuilds.every((r) => r.failures.length === 0)).toBe(true);
  });

  it('caps a public ticket at two connections', async () => {
    const ticket = expectStatus(await h.call<{ ticket: string }>('POST', `/v1/public/tournaments/${slug}/live-tickets`, {}), 201).body.ticket;
    await connect(ticket);
    await connect(ticket);
    await expect(connect(ticket)).rejects.toThrow('upgrade refused');
  });

  it('removes the connection and its topic items on $disconnect', async () => {
    const client = await connect(owner.token);
    await subscribe(client, `tournament/${tournamentId}`);
    const partition = keys.wsTopicPartition(`tournament/${tournamentId}`);
    const countTopics = async (): Promise<number> => (await h.scanTable()).filter((i) => i.PK === partition).length;
    const n = await countTopics();
    client.socket.close(1000);
    await client.closed;
    for (let i = 0; i < 50 && (await countTopics()) === n; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await countTopics()).toBe(n - 1);
  });
});

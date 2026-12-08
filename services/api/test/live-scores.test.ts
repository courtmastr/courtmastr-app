// @vitest-environment node
// Spec 01 live scores: the entitlement resolver, entitled live tickets (404 LIVE_SCORES_NOT_ENABLED otherwise), venue
// displays (free limit, key per tournament, revoke), the per-display connection cap, the gateway and broadcaster gates,
// subscribe replay with `since`, and the public fan-out cap.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { componentValidators } from '@courtmastr/api-schema/readmodel-validators';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Broadcaster, ConnectionStore, RealtimeGateway, RecordingPoster } from '../../realtime/src';
import { displayLimit, LiveAccessCache, liveScoresEnabled, signLiveTicket } from '../src';
import { startHarness, type Harness, type TestUser } from './support/harness';
import { cmd, entitle, expectStatus, generate, workspace } from './support/workspace';

let publicDir: string;
let h: Harness;
let owner: TestUser;
let admin: TestUser;
let sessionKey: string;

beforeAll(async () => {
  publicDir = await mkdtemp(path.join(tmpdir(), 'courtmastr-live-'));
  h = await startHarness({ realtime: { publicDir, publicWsEnabled: true, debounceMs: 10, windowMs: 5 } });
  owner = await h.user('live-owner');
  admin = await h.user('live-admin', { groups: ['admin'] });
  sessionKey = await h.runtime.deps.secrets.get('volunteerSessionKey');
});

afterAll(async () => {
  await quiet();
  await h.close();
  await rm(publicDir, { recursive: true, force: true });
});

// The harness's own broadcaster posts to connections its WebSocket server does not know and drops them as gone, so let it
// finish before a test opens connections on the RecordingPoster.
const quiet = async (): Promise<void> => {
  await h.runtime.realtime?.settle();
};

/** A publicly visible tournament with a generated bracket of two. */
const openTournament = async (orgId?: string): Promise<{ id: string; slug: string }> => {
  const t = await h.tournament(owner, orgId ?? (await h.org(owner)));
  expectStatus(await h.call('POST', `/v1/tournaments/${t.id}/state-transitions`, { token: owner.token, body: { to: 'REG_OPEN' }, headers: cmd() }), 200);
  await generate(h, owner, await workspace(h, owner, t.id, 2));
  await quiet();
  return { id: t.id, slug: String(t.slug) };
};

const liveTicket = (slug: string, displayKey?: string) =>
  h.call<{ ticket: string; code: string }>('POST', `/v1/public/tournaments/${slug}/live-tickets`, displayKey ? { body: { displayKey } } : {});

const createDisplay = (tournamentId: string, label = 'Court board') =>
  h.call<{ display: { id: string; active: boolean }; key: string; code: string }>('POST', `/v1/tournaments/${tournamentId}/displays`, { token: owner.token, body: { label }, headers: cmd() });

const gateway = () => {
  const store = new ConnectionStore(h.runtime.deps.table);
  const poster = new RecordingPoster();
  return { store, poster, gw: new RealtimeGateway({ deps: h.runtime.deps, store, poster, publicWsEnabled: true, apiBaseUrl: 'http://api/v1', publicBaseUrl: 'http://api/v1/public' }) };
};

const subscribe = (gw: RealtimeGateway, connectionId: string, tournamentId: string, since?: string) =>
  gw.message(connectionId, JSON.stringify({ action: 'subscribe', channel: `tournament/${tournamentId}`, requestId: 'r', ...(since ? { since } : {}) }));

const matchChange = async (tournamentId: string) => {
  const item = (await h.scanTable()).find((i) => i.type === 'MatchState' && String(i.PK) === `TOURN#${tournamentId}#BRKT`) as Record<string, unknown>;
  return [{ keys: { PK: item.PK, SK: item.SK }, oldImage: { ...item, ver: 0 }, newImage: item }];
};

describe('entitlement resolver', () => {
  it('takes the tournament override, then the org, then off; no display limit while live scores are on', () => {
    expect(liveScoresEnabled({}, null)).toBe(false);
    expect(liveScoresEnabled({}, { entitlements: { liveScores: true } })).toBe(true);
    expect(liveScoresEnabled({ entitlements: { liveScores: false } }, { entitlements: { liveScores: true } })).toBe(false);
    expect(liveScoresEnabled({ entitlements: { liveScores: null } }, { entitlements: { liveScores: true } })).toBe(true);
    expect(displayLimit({}, null)).toBe(2);
    expect(displayLimit({ entitlements: { freeDisplayLimit: 5 } }, { entitlements: { freeDisplayLimit: 1 } })).toBe(5);
    expect(displayLimit({}, { entitlements: { liveScores: true } })).toBeNull();
  });
});

describe('live tickets', () => {
  it('answer 404 LIVE_SCORES_NOT_ENABLED until the org or the tournament turns live scores on', async () => {
    const orgId = await h.org(owner);
    const t = await openTournament(orgId);
    expect((await liveTicket(t.slug)).body.code).toBe('LIVE_SCORES_NOT_ENABLED');

    expectStatus(await h.call('PUT', `/v1/orgs/${orgId}/entitlements`, { token: admin.token, body: { liveScores: true }, headers: cmd() }), 200);
    const org = expectStatus(await h.call<{ entitlements: unknown }>('GET', `/v1/orgs/${orgId}`, { token: owner.token }), 200);
    expect(org.body.entitlements).toEqual({ liveScores: true, freeDisplayLimit: 2, partnerApi: false });
    expectStatus(await liveTicket(t.slug), 201);

    await entitle(h, t.id, false);
    expect((await liveTicket(t.slug)).body.code).toBe('LIVE_SCORES_NOT_ENABLED');
  });

  it('only platform admins set entitlements', async () => {
    const t = await openTournament();
    expectStatus(await h.call('PUT', `/v1/tournaments/${t.id}/entitlements`, { token: owner.token, body: { liveScores: true }, headers: cmd() }), 403);
  });
});

describe('venue displays', () => {
  it('issue a key once, cap free displays at the limit (409) and free a slot on revoke', async () => {
    const t = await openTournament();
    const first = expectStatus(await createDisplay(t.id), 201).body;
    expect(first.key).toMatch(new RegExp(`^cmdk1_${first.display.id}\\.`));
    expectStatus(await createDisplay(t.id), 201);
    expect(expectStatus(await createDisplay(t.id), 409).body.code).toBe('DISPLAY_LIMIT');

    const list = expectStatus(await h.call<{ items: Record<string, unknown>[]; activeCount: number; freeLimit: number | null }>('GET', `/v1/tournaments/${t.id}/displays`, { token: owner.token }), 200).body;
    expect(list).toMatchObject({ activeCount: 2, freeLimit: 2 });
    expect(JSON.stringify(list)).not.toContain(first.key.split('.')[1]);

    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}/displays/${first.display.id}`, { token: owner.token, headers: cmd() }), 204);
    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}/displays/${first.display.id}`, { token: owner.token, headers: cmd() }), 204);
    expectStatus(await createDisplay(t.id), 201);
  });

  it('earn a ticket without live scores; a wrong, foreign or revoked key earns nothing', async () => {
    const a = await openTournament();
    const b = await openTournament();
    const { display, key } = expectStatus(await createDisplay(a.id), 201).body;
    expectStatus(await liveTicket(a.slug, key), 201);
    expect((await liveTicket(b.slug, key)).body.code).toBe('LIVE_SCORES_NOT_ENABLED');
    expect((await liveTicket(a.slug, `${key.slice(0, -2)}xx`)).body.code).toBe('LIVE_SCORES_NOT_ENABLED');
    expectStatus(await h.call('DELETE', `/v1/tournaments/${a.id}/displays/${display.id}`, { token: owner.token, headers: cmd() }), 204);
    expect((await liveTicket(a.slug, key)).body.code).toBe('LIVE_SCORES_NOT_ENABLED');
  });

  it('allow four connections per display (4429 on the fifth), across its tickets', async () => {
    const t = await openTournament();
    const { key } = expectStatus(await createDisplay(t.id), 201).body;
    const { gw } = gateway();
    for (let i = 0; i < 4; i += 1) await gw.connect(`d-${i}`, (await liveTicket(t.slug, key)).body.ticket);
    await expect(gw.connect('d-4', (await liveTicket(t.slug, key)).body.ticket)).rejects.toMatchObject({ closeCode: 4429 });
  });
});

describe('connection caps', () => {
  it('push the counter TTL out on every claim, so an all-day display keeps its cap', async () => {
    const store = new ConnectionStore(h.runtime.deps.table);
    await store.claimTicket('d_all-day', 1_000, 4);
    await store.claimTicket('d_all-day', 9_000, 4);
    const item = await h.runtime.deps.table.get({ PK: 'WSTICKET#d_all-day', SK: 'META' }, { consistent: true });
    expect(item).toMatchObject({ connections: 2, expiresAt: 9_000 });
  });

  it('answer public subscribes from the shared live access cache', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    await quiet();
    const accessCache = new LiveAccessCache(h.runtime.deps);
    const get = vi.spyOn(accessCache, 'get');
    const store = new ConnectionStore(h.runtime.deps.table);
    const gw = new RealtimeGateway({ deps: h.runtime.deps, store, poster: new RecordingPoster(), publicWsEnabled: true, apiBaseUrl: 'http://api/v1', publicBaseUrl: 'http://api/v1/public', accessCache });
    await gw.connect('c-pub', (await liveTicket(t.slug)).body.ticket);
    await subscribe(gw, 'c-pub', t.id);
    expect(get).toHaveBeenCalledWith(t.id, expect.any(Number));
  });
});

describe('downgrade', () => {
  it('keeps only the oldest displays up to the free limit live once live scores are off', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    const keysIssued: string[] = [];
    for (let i = 0; i < 3; i += 1) keysIssued.push(expectStatus(await createDisplay(t.id, `Board ${i}`), 201).body.key);
    await entitle(h, t.id, false);
    expectStatus(await liveTicket(t.slug, keysIssued[0]), 201);
    expectStatus(await liveTicket(t.slug, keysIssued[1]), 201);
    expect((await liveTicket(t.slug, keysIssued[2])).body.code).toBe('LIVE_SCORES_NOT_ENABLED');
    expect(expectStatus(await createDisplay(t.id), 409).body.code).toBe('DISPLAY_LIMIT');
  });
});

describe('gates', () => {
  it('refuses a public subscribe once live scores are off', async () => {
    const t = await openTournament();
    const { gw, poster } = gateway();
    await gw.connect('g-old', signLiveTicket({ tournamentId: t.id, ticketId: 'old-ticket', expiresAtMs: h.clock.now().getTime() + 60_000 }, sessionKey));
    await subscribe(gw, 'g-old', t.id);
    expect(poster.sent.at(-1)?.message).toMatchObject({ type: 'error', data: { code: 'FORBIDDEN_CHANNEL' } });
  });

  it('stops events to a revoked display while staff keep theirs', async () => {
    const t = await openTournament();
    const { display, key } = expectStatus(await createDisplay(t.id), 201).body;
    await quiet();
    const { gw, poster, store } = gateway();
    await gw.connect('v-display', (await liveTicket(t.slug, key)).body.ticket);
    await gw.connect('v-staff', owner.token);
    await subscribe(gw, 'v-display', t.id);
    await subscribe(gw, 'v-staff', t.id);
    expect(poster.sent.map((s) => s.message.type)).toEqual(['subscribed', 'subscribed']);

    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle(await matchChange(t.id));
    expect(poster.sent.filter((s) => s.message.type === 'matchUpdated').map((s) => s.connectionId).sort()).toEqual(['v-display', 'v-staff']);

    expectStatus(await h.call('DELETE', `/v1/tournaments/${t.id}/displays/${display.id}`, { token: owner.token, headers: cmd() }), 204);
    await quiet();
    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster }).handle(await matchChange(t.id));
    expect(poster.sent.map((s) => s.connectionId)).toEqual(['v-staff']);
  });

  it('caps public posts per event and channel; staff are never cut', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    await quiet();
    const { gw, poster, store } = gateway();
    for (let i = 0; i < 5; i += 1) {
      await gw.connect(`f-pub-${i}`, (await liveTicket(t.slug)).body.ticket);
      await subscribe(gw, `f-pub-${i}`, t.id);
    }
    for (const id of ['f-staff-0', 'f-staff-1']) {
      await gw.connect(id, owner.token);
      await subscribe(gw, id, t.id);
    }
    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster, publicFanoutCap: 3 }).handle(await matchChange(t.id));
    const to = poster.sent.map((s) => s.connectionId);
    expect(to.filter((id) => id.startsWith('f-staff'))).toHaveLength(2);
    expect(to.filter((id) => id.startsWith('f-pub'))).toHaveLength(3);
  });
});

describe('viewer caps', () => {
  it('never cuts venue displays by the viewer fan-out cap', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    const { key } = expectStatus(await createDisplay(t.id), 201).body;
    await quiet();
    const { gw, poster, store } = gateway();
    for (let i = 0; i < 2; i += 1) {
      await gw.connect(`x-pub-${i}`, (await liveTicket(t.slug)).body.ticket);
      await subscribe(gw, `x-pub-${i}`, t.id);
    }
    await gw.connect('x-display', (await liveTicket(t.slug, key)).body.ticket);
    await subscribe(gw, 'x-display', t.id);
    poster.sent.length = 0;
    await new Broadcaster({ deps: h.runtime.deps, store, poster, publicFanoutCap: 1 }).handle(await matchChange(t.id));
    const to = poster.sent.map((s) => s.connectionId);
    expect(to).toContain('x-display');
    expect(to.filter((id) => id.startsWith('x-pub'))).toHaveLength(1);
  });

  it('caps viewer connections per tournament at connect (displays exempt) and frees a slot on disconnect', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    const { key } = expectStatus(await createDisplay(t.id), 201).body;
    await quiet();
    const store = new ConnectionStore(h.runtime.deps.table);
    const gw = new RealtimeGateway({ deps: h.runtime.deps, store, poster: new RecordingPoster(), publicWsEnabled: true, maxPublicConnectionsPerTournament: 2, apiBaseUrl: 'http://api/v1', publicBaseUrl: 'http://api/v1/public' });
    await gw.connect('y-0', (await liveTicket(t.slug)).body.ticket);
    await gw.connect('y-1', (await liveTicket(t.slug)).body.ticket);
    const third = (await liveTicket(t.slug)).body.ticket;
    await expect(gw.connect('y-2', third)).rejects.toMatchObject({ closeCode: 4429 });
    await gw.connect('y-display', (await liveTicket(t.slug, key)).body.ticket);
    await gw.disconnect('y-0');
    await gw.connect('y-2', third);
  });
});

describe('subscribe replay', () => {
  it('sends public matchUpdated events changed after `since`, and resync when `since` is too old', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    await quiet();
    const { gw, poster } = gateway();
    await gw.connect('s-pub', (await liveTicket(t.slug)).body.ticket);
    await subscribe(gw, 's-pub', t.id, new Date(h.clock.now().getTime() - 60_000).toISOString());
    const replayed = poster.sent.filter((s) => s.message.type === 'matchUpdated').map((s) => s.message as { data: { match: Record<string, unknown> } });
    expect(replayed.length).toBeGreaterThan(0);
    for (const m of replayed) {
      expect(componentValidators.MatchUpdatedEvent(m.data)).toBe(true);
      expect(componentValidators.PublicMatch(m.data.match)).toBe(true);
    }

    await gw.connect('s-old', (await liveTicket(t.slug)).body.ticket);
    await subscribe(gw, 's-old', t.id, new Date(h.clock.now().getTime() - 16 * 60_000).toISOString());
    expect(poster.sent.at(-1)?.message).toMatchObject({ type: 'resync', data: { hint: 'since too old' } });
  });

  it('replays once per connection per 30 s, and never on a re-subscribe to a held channel', async () => {
    const t = await openTournament();
    await entitle(h, t.id);
    await quiet();
    const { gw, poster } = gateway();
    const since = (): string => new Date(h.clock.now().getTime() - 60_000).toISOString();
    const replays = (): number => poster.sent.filter((s) => s.message.type === 'matchUpdated').length;
    await gw.connect('t-pub', (await liveTicket(t.slug)).body.ticket);
    await subscribe(gw, 't-pub', t.id, since());
    const first = replays();
    expect(first).toBeGreaterThan(0);
    await subscribe(gw, 't-pub', t.id, since());
    expect(replays()).toBe(first);
    await gw.message('t-pub', JSON.stringify({ action: 'unsubscribe', channel: `tournament/${t.id}` }));
    await subscribe(gw, 't-pub', t.id, since());
    expect(replays()).toBe(first);
    h.clock.advance(31);
    try {
      await gw.message('t-pub', JSON.stringify({ action: 'unsubscribe', channel: `tournament/${t.id}` }));
      await subscribe(gw, 't-pub', t.id, new Date(h.clock.now().getTime() - 120_000).toISOString());
      expect(replays()).toBe(first * 2);
    } finally {
      h.clock.advance(-31);
    }
  });
});

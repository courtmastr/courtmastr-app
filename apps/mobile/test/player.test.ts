import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { RealtimeSubscription } from '@courtmastr/api-client';

// Live sockets are faked: each client records its subscription and asks for its token once, like a first connect.
const sockets = vi.hoisted(() => ({ open: [] as Array<{ channel: string; sub: RealtimeSubscription; closed: boolean }> }));
vi.mock('@courtmastr/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@courtmastr/api-client')>()),
  RealtimeClient: class {
    private entry: { channel: string; sub: RealtimeSubscription; closed: boolean } | null = null;
    constructor(private readonly options: { getToken: () => Promise<string | null> }) {}
    subscribe(channel: string, sub: RealtimeSubscription): () => void {
      this.entry = { channel, sub, closed: false };
      sockets.open.push(this.entry);
      void this.options.getToken();
      return () => undefined;
    }
    close(): void {
      if (this.entry) this.entry.closed = true;
    }
  },
}));

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const setup = async (handler: (method: string, path: string, body: unknown) => Response) => {
  vi.resetModules();
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = await request.text();
    const url = new URL(request.url);
    const call = { method: request.method, path: `${url.pathname}${url.search}`, body: text ? JSON.parse(text) : undefined };
    calls.push(call);
    return handler(call.method, call.path, call.body);
  });
  const { usePlayerStore } = await import('../src/stores/player');
  setActivePinia(createPinia());
  return { player: usePlayerStore(), calls };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sockets.open.length = 0;
});

const wire = (id: string, status: string, liveScores?: boolean) => ({
  match: { id, categoryId: 'c1', status, round: 1, participant1Id: 'r1', participant2Id: 'r2', participant1Name: 'Me', participant2Name: 'Lee' },
  tournament: { id: 't1', name: 'Open', slug: 'open', ...(liveScores === undefined ? {} : { liveScores }) },
  registrationId: 'r1',
  side: 1,
  queuePosition: null,
  estimatedStartAt: null,
});

const registrations = (checkedIn: boolean) => json(200, { items: [{ id: 'r1', status: checkedIn ? 'checked_in' : 'approved', isCheckedIn: checkedIn }], nextCursor: null });

describe('player store', () => {
  it('loads my matches across pages and picks the next one', async () => {
    const { player } = await setup((_m, path) => {
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      return path.includes('cursor=') ? json(200, { items: [wire('m2', 'completed')], nextCursor: null }) : json(200, { items: [wire('m1', 'ready')], nextCursor: 'p2' });
    });
    await player.loadMatches();
    expect(player.matches.map((m) => m.matchId)).toEqual(['m1', 'm2']);
    expect(player.matches[0]).toMatchObject({ opponentName: 'Lee', checkedIn: false, tournamentSlug: 'open' });
    expect(player.next?.matchId).toBe('m1');
    expect(player.results).toHaveLength(1);
  });

  it('keeps matches when the registrations call fails', async () => {
    const { player } = await setup((_m, path) =>
      path.startsWith('/v1/me/registrations') ? json(500, { status: 500, title: 'Server error' }) : json(200, { items: [wire('m1', 'ready')], nextCursor: null }),
    );
    await player.loadMatches();
    expect(player.matches[0].checkedIn).toBeUndefined();
    expect(player.loadError).toBeNull();
  });

  it('self checks in with the venue code', async () => {
    const { player, calls } = await setup((m, path) => {
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      if (m === 'GET') return json(200, { items: [wire('m1', 'ready')], nextCursor: null });
      return json(200, { registrationId: 'r1', checkedIn: true });
    });
    await player.loadMatches();
    await player.checkIn(player.matches[0], 'cml1.abc.def');
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.path).toBe('/v1/tournaments/t1/registrations/r1/self-check-in');
    expect(post.body).toEqual({ venueCode: 'cml1.abc.def' });
    expect(player.matches[0].checkedIn).toBe(true);
  });

  it('lists entries before any match exists, and links with a player code', async () => {
    const { player, calls } = await setup((m, path) => {
      if (path.startsWith('/v1/me/registrations')) return json(200, { items: [{ id: 'r9', tournamentId: 't9', status: 'approved' }], nextCursor: null });
      if (path.startsWith('/v1/me/check-in')) {
        return json(200, {
          tournament: { id: 't9', name: 'Summit Grand Prix', slug: 'summit' },
          selfCheckInEnabled: true,
          dateKey: '2026-11-28',
          entries: [{ registrationId: 'r9', categoryId: 'c9', categoryName: 'Mixed Doubles', partnerName: 'Daniel Okafor', status: 'approved', checkInOpen: false, checkedIn: false, checkedInAt: null, bibNumber: null, partnerPresent: true }],
        });
      }
      if (m === 'POST' && path === '/v1/me/player-links') return json(200, { tournamentId: 't9', playerId: 'p9', tournamentName: 'Summit Grand Prix', playerName: 'Liam Novak' });
      return json(200, { items: [], nextCursor: null });
    });
    await player.loadMatches();
    expect(player.loaded).toBe(true);
    expect(player.matches).toHaveLength(0);
    expect(player.entries).toEqual([{ tournamentId: 't9', tournamentName: 'Summit Grand Prix', registrationId: 'r9', categoryName: 'Mixed Doubles', partnerName: 'Daniel Okafor', partnerPresent: true, checkedIn: false }]);

    const linked = await player.linkWithCode('ABCD-EFGH');
    expect(linked.playerName).toBe('Liam Novak');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ code: 'ABCD-EFGH' });
  });

  it('self checks in without a venue code', async () => {
    const { player, calls } = await setup((m, path) => {
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      if (m === 'GET') return json(200, { items: [wire('m1', 'ready')], nextCursor: null });
      return json(200, { registrationId: 'r1', checkedIn: true });
    });
    await player.loadMatches();
    await player.checkIn(player.matches[0]);
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({});
  });

  it('reads whether self check-in is on for the check-in screen, and null when it cannot', async () => {
    const off = await setup(() => json(200, { tournament: { id: 't1', name: 'Open', slug: 'open' }, selfCheckInEnabled: false, dateKey: '2026-11-28', entries: [] }));
    expect(await off.player.selfCheckInEnabled('t1')).toBe(false);
    expect(off.calls[0].path).toBe('/v1/me/check-in?tournamentId=t1');
    const failing = await setup(() => json(500, { status: 500, title: 'Server error' }));
    expect(await failing.player.selfCheckInEnabled('t1')).toBeNull();
  });

  it('reverts an alert toggle the server refused', async () => {
    const { player } = await setup(() => json(500, { status: 500, title: 'Server error' }));
    await expect(player.setPreference('match_next_up', false)).rejects.toBeTruthy();
    expect(player.preferences.types.match_next_up).toBe(true);
  });

  describe('live scores', () => {
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    const ticket = json(201, { ticket: 'tk', wsUrl: 'wss://ws.test/v1', expiresAt: '2099-01-01T00:00:00.000Z', tournamentId: 't1' });
    const liveSetup = (liveScores: boolean, ticketAnswer: () => Response = () => ticket.clone()) =>
      setup((m, path) => {
        if (path.startsWith('/v1/me/registrations')) return registrations(false);
        if (m === 'POST' && path === '/v1/public/tournaments/open/live-tickets') return ticketAnswer();
        return json(200, { items: [wire('m1', 'ready', liveScores)], nextCursor: null });
      });

    it('subscribes only to tournaments with live scores where a match is still to play', async () => {
      const off = await liveSetup(false);
      await off.player.loadMatches();
      await flush();
      expect(sockets.open).toHaveLength(0);
      expect(off.calls.some((c) => c.path.includes('live-tickets'))).toBe(false);

      const on = await liveSetup(true);
      await on.player.loadMatches();
      await flush();
      expect(sockets.open.map((s) => s.channel)).toEqual(['tournament/t1']);
      expect(on.calls.filter((c) => c.path === '/v1/public/tournaments/open/live-tickets')).toHaveLength(1);
    });

    it('refetches my matches once, 300 ms after a burst of pushed changes to them', async () => {
      const { player, calls } = await liveSetup(true);
      await player.loadMatches();
      await flush();
      vi.useFakeTimers();
      const reads = (): number => calls.filter((c) => c.path.startsWith('/v1/me/matches')).length;
      const before = reads();
      const event = (matchId: string) => ({ type: 'matchUpdated', channel: 'tournament/t1', tournamentId: 't1', matchId, version: 2, sentAt: '2026-11-30T10:00:00.000Z', match: {} });
      sockets.open[0].sub.onEvents([event('other')] as never);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads()).toBe(before);
      sockets.open[0].sub.onEvents([event('m1')] as never);
      sockets.open[0].sub.onEvents([event('m1')] as never);
      await vi.advanceTimersByTimeAsync(299);
      expect(reads()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads()).toBe(before + 1);
      expect(sockets.open[0].sub.since?.()).toBe('2026-11-30T09:59:00.000Z');
    });

    it('closes in the background and reconnects with a refetch in the foreground', async () => {
      const { player } = await liveSetup(true);
      await player.loadMatches();
      await flush();
      await player.setForeground(false);
      expect(sockets.open[0].closed).toBe(true);
      await player.setForeground(true);
      await flush();
      expect(sockets.open.filter((s) => !s.closed)).toHaveLength(1);
    });

    it('stops asking for a ticket once live scores are refused', async () => {
      const { player, calls } = await liveSetup(true, () => json(404, { status: 404, title: 'Not enabled', code: 'LIVE_SCORES_NOT_ENABLED' }));
      await player.loadMatches();
      await flush();
      expect(sockets.open[0].closed).toBe(true);
      await player.loadMatches();
      await flush();
      expect(sockets.open).toHaveLength(1);
      expect(calls.filter((c) => c.path.includes('live-tickets'))).toHaveLength(1);
    });
  });
});

describe('player store league sessions (spec 05 5c)', () => {
  const leagueSession = { tournament: { id: 'l1', name: 'Tuesday League', slug: 'tue' }, session: { id: 's1', name: 'Week 3', day: '2026-12-01', state: 'locked', categoryId: 'c-s1' }, inLineup: false, standby: true, late: true };

  it('loads league sessions with my matches and clears them on sign-out', async () => {
    const { player } = await setup((m, path) => {
      if (path.startsWith('/v1/me/registrations')) return json(200, { items: [], nextCursor: null });
      if (path.startsWith('/v1/me/league-sessions')) return json(200, { items: [leagueSession] });
      if (m === 'DELETE') return new Response(null, { status: 204 });
      return json(200, { items: [], nextCursor: null });
    });
    await player.loadMatches();
    expect(player.leagueSessions).toEqual([
      { tournamentId: 'l1', tournamentName: 'Tuesday League', sessionId: 's1', sessionName: 'Week 3', categoryId: 'c-s1', day: '2026-12-01', state: 'locked', inLineup: false, standby: true, late: true },
    ]);
    expect(player.leagueCards[0].status).toBe('Standby: arrived after the lineup was locked');
    await player.unregisterDevice();
    expect(player.leagueSessions).toEqual([]);
  });

  it('keeps my matches when the league sessions call fails', async () => {
    const { player } = await setup((_m, path) => {
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      if (path.startsWith('/v1/me/league-sessions')) return json(500, { status: 500, title: 'Server error' });
      return json(200, { items: [wire('m1', 'ready')], nextCursor: null });
    });
    await player.loadMatches();
    expect(player.matches).toHaveLength(1);
    expect(player.leagueSessions).toEqual([]);
    expect(player.loadError).toBeNull();
  });
  const notif = (id: string, read: boolean) => ({ id, userId: 'u1', type: 'match_ready', title: 'Court 2', message: 'Go to court 2', read, createdAt: '2026-12-03T07:00:00Z', data: { tournamentId: 't1', matchId: id } });

  it('marks every alert read at once and tells the server once', async () => {
    const { player, calls } = await setup((m, path) => {
      if (path.startsWith('/v1/me/notifications/read-all')) return new Response(null, { status: 204 });
      if (path.startsWith('/v1/me/notifications')) return json(200, { items: [notif('n1', false), notif('n2', true), notif('n3', false)], nextCursor: null });
      return json(404, { status: 404 });
    });
    await player.loadNotifications();
    expect(player.unread).toBe(2);
    await player.markAllRead();
    expect(player.unread).toBe(0);
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/v1/me/notifications/read-all')).toHaveLength(1);
    await player.markAllRead();
    expect(calls.filter((c) => c.path === '/v1/me/notifications/read-all')).toHaveLength(1);
  });

  it('keeps alerts read on screen when the read-all call fails', async () => {
    const { player } = await setup((_m, path) => {
      if (path.startsWith('/v1/me/notifications/read-all')) return json(500, { status: 500, title: 'Server error' });
      return json(200, { items: [notif('n1', false)], nextCursor: null });
    });
    await player.loadNotifications();
    await player.markAllRead();
    expect(player.unread).toBe(0);
  });
  it('deletes the account with confirm DELETE and clears my matches', async () => {
    const { player, calls } = await setup((m, path) => {
      if (m === 'DELETE' && path === '/v1/me') return new Response(null, { status: 204 });
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      return json(200, { items: [wire('m1', 'ready')], nextCursor: null });
    });
    await player.loadMatches();
    expect(player.matches).toHaveLength(1);
    expect(await player.deleteAccount()).toEqual({ deleted: true });
    expect(calls.find((c) => c.method === 'DELETE' && c.path === '/v1/me')?.body).toEqual({ confirm: 'DELETE' });
    expect(player.matches).toEqual([]);
  });

  it('returns the roles to hand over and keeps my data when the account holds a last role', async () => {
    const blockers = [{ kind: 'tournament', id: 't1', name: 'Spring Open', reason: 'last_owner' }];
    const { player } = await setup((m, path) => {
      if (m === 'DELETE' && path === '/v1/me') return json(409, { status: 409, title: 'Conflict', code: 'ACCOUNT_HOLDS_LAST_ROLE', detail: 'Hand over Spring Open first.', blockers });
      if (path.startsWith('/v1/me/registrations')) return registrations(false);
      return json(200, { items: [wire('m1', 'ready')], nextCursor: null });
    });
    await player.loadMatches();
    const result = await player.deleteAccount();
    expect(result).toEqual({ deleted: false, blockers, message: 'Hand over Spring Open first.' });
    expect(player.matches).toHaveLength(1);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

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

afterEach(() => vi.unstubAllGlobals());

const wire = (id: string, status: string) => ({
  match: { id, categoryId: 'c1', status, round: 1, participant1Id: 'r1', participant2Id: 'r2', participant1Name: 'Me', participant2Name: 'Lee' },
  tournament: { id: 't1', name: 'Open', slug: 'open' },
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
          entries: [{ registrationId: 'r9', categoryId: 'c9', categoryName: 'Mixed Doubles', partnerName: 'Daniel Okafor', status: 'approved', checkInOpen: false, checkedIn: false, checkedInAt: null, bibNumber: null }],
        });
      }
      if (m === 'POST' && path === '/v1/me/player-links') return json(200, { tournamentId: 't9', playerId: 'p9', tournamentName: 'Summit Grand Prix', playerName: 'Liam Novak' });
      return json(200, { items: [], nextCursor: null });
    });
    await player.loadMatches();
    expect(player.loaded).toBe(true);
    expect(player.matches).toHaveLength(0);
    expect(player.entries).toEqual([{ tournamentId: 't9', tournamentName: 'Summit Grand Prix', registrationId: 'r9', categoryName: 'Mixed Doubles', partnerName: 'Daniel Okafor', checkedIn: false }]);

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
});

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

const match = { matchId: 'm1', tournamentId: 't1', categoryId: 'c1', registrationId: 'r1', status: 'ready', partnerName: 'Lee', checkInOpen: true, checkedIn: false };

describe('player store', () => {
  it('loads my matches across pages and picks the next one', async () => {
    const { player } = await setup((_m, path) =>
      path.includes('cursor=') ? json(200, { items: [{ ...match, matchId: 'm2', status: 'completed' }], nextCursor: null }) : json(200, { items: [match], nextCursor: 'p2' }),
    );
    await player.loadMatches();
    expect(player.matches.map((m) => m.matchId)).toEqual(['m1', 'm2']);
    expect(player.next?.matchId).toBe('m1');
    expect(player.results).toHaveLength(1);
  });

  it('shows a plain notice while the server has no /me/matches yet', async () => {
    const { player } = await setup(() => json(404, { status: 404, title: 'Not Found' }));
    await player.loadMatches();
    expect(player.matchesUnavailable).toBe(true);
    expect(player.loadError).toBeNull();
  });

  it('self checks in both partners with the venue token', async () => {
    const { player, calls } = await setup((_m, path) =>
      path.startsWith('/v1/me/matches') ? json(200, { items: [match], nextCursor: null }) : json(200, { registrationId: 'r1', checkedIn: true }),
    );
    await player.loadMatches();
    await player.checkIn(player.matches[0], 'venue-token', true);
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.path).toBe('/v1/tournaments/t1/registrations/r1/self-check-in');
    expect(post.body).toEqual({ venueToken: 'venue-token', participants: ['player', 'partner'] });
    expect(player.matches[0]).toMatchObject({ checkedIn: true, checkInOpen: false, partnerCheckedIn: true });
  });

  it('reverts an alert toggle the server refused', async () => {
    const { player } = await setup(() => json(500, { status: 500, title: 'Server error' }));
    await expect(player.setPreference('next_up', false)).rejects.toBeTruthy();
    expect(player.preferences.next_up).toBe(true);
  });
});

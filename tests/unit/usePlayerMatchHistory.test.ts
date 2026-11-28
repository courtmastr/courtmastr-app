/**
 * usePlayerMatchHistory unit tests
 *
 * The server resolves registrations, opponents and partners (GET /players/{playerId}/history); these tests check
 * the request, the mapping and the newest-first order on the SPA side.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { fetchPlayerMatchHistory, usePlayerMatchHistory } from '@/composables/usePlayerMatchHistory';

const entry = (tournamentId: string, startDate: string, matches: unknown[] = []) => ({
  tournamentId,
  tournamentName: `Tournament ${tournamentId}`,
  startDate,
  sport: 'badminton',
  categoryId: 'cat-1',
  categoryName: "Men's Doubles",
  categoryType: 'doubles',
  registrationId: `reg-${tournamentId}`,
  matches,
});

describe('fetchPlayerMatchHistory', () => {
  beforeEach(() => {
    api.GET.mockReset();
  });

  it('returns an empty array when the player has no history', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([])));

    await expect(fetchPlayerMatchHistory('gp-1')).resolves.toEqual([]);
    expect(api.GET).toHaveBeenCalledWith('/players/{playerId}/history', {
      params: { path: { playerId: 'gp-1' }, query: { cursor: undefined, limit: 100 } },
    });
  });

  it('maps matches with opponent, partner, result and dates', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([entry('t1', '2026-03-01T09:00:00.000Z', [{
      matchId: 'm1',
      opponentName: 'Carla Cruz / Diana Diaz',
      partnerName: 'Bob Brown',
      scores: [
        { gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'reg-t1' },
        { gameNumber: 2, score1: 21, score2: 18, isComplete: true },
      ],
      result: 'win',
      completedAt: '2026-03-01T10:00:00.000Z',
      categoryType: 'doubles',
    }])])));

    const [history] = await fetchPlayerMatchHistory('gp-1');

    expect(history.startDate).toEqual(new Date('2026-03-01T09:00:00.000Z'));
    expect(history.matches[0]).toMatchObject({
      matchId: 'm1',
      opponentName: 'Carla Cruz / Diana Diaz',
      partnerName: 'Bob Brown',
      result: 'win',
      completedAt: new Date('2026-03-01T10:00:00.000Z'),
    });
    expect(history.matches[0].scores[0]).toEqual({ gameNumber: 1, score1: 21, score2: 15, isComplete: true, winnerId: 'reg-t1' });
    expect(history.matches[0].scores[1]).not.toHaveProperty('winnerId');
  });

  it('sorts tournaments by startDate descending across pages', async () => {
    api.GET
      .mockResolvedValueOnce(apiOk(page([entry('old', '2025-01-01T00:00:00.000Z')], 'next')))
      .mockResolvedValueOnce(apiOk(page([entry('new', '2026-06-01T00:00:00.000Z')])));

    const history = await fetchPlayerMatchHistory('gp-1');

    expect(history.map((h) => h.tournamentId)).toEqual(['new', 'old']);
    expect(api.GET).toHaveBeenLastCalledWith('/players/{playerId}/history', {
      params: { path: { playerId: 'gp-1' }, query: { cursor: 'next', limit: 100 } },
    });
  });
});

describe('usePlayerMatchHistory', () => {
  beforeEach(() => {
    api.GET.mockReset();
  });

  it('loads history into the ref', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([entry('t1', '2026-03-01T09:00:00.000Z')])));
    const { history, loading, loadHistory } = usePlayerMatchHistory();

    await loadHistory('gp-1');

    expect(history.value).toHaveLength(1);
    expect(loading.value).toBe(false);
  });
});

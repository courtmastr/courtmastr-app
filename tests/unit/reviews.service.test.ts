import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

describe('reviewsService', () => {
  beforeEach(() => {
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('submits the review through POST /reviews without client-chosen source fields', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ success: true, reviewId: 'review-1', status: 'pending' }, 201));
    const { submitReview } = await import('@/services/reviewsService');

    const result = await submitReview({
      quote: 'Great event flow and clear scheduling.',
      rating: 5,
      displayName: 'Alex Organizer',
      source: 'public',
    });

    const [path, options] = api.POST.mock.calls[0] as [string, { body: Record<string, unknown>; params: { header: Record<string, string> } }];
    expect(path).toBe('/reviews');
    expect(options.body).toEqual({
      rating: 5,
      quote: 'Great event flow and clear scheduling.',
      displayName: 'Alex Organizer',
      organization: undefined,
      tournamentId: undefined,
    });
    expect(options.params.header['Idempotency-Key']).toBeTruthy();
    expect(result).toEqual({ success: true, reviewId: 'review-1', status: 'pending' });
  });
});

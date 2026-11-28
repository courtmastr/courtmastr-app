import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { usePublishSnapshot } from '@/composables/usePublishSnapshot';

// The server builds the snapshot (standings included) from the public projections (SEC-11); the SPA only asks.
describe('usePublishSnapshot', () => {
  beforeEach(() => {
    api.POST.mockReset();
  });

  it('asks the server to publish and returns the public URL', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ url: 'https://cdn.example/public/t/spring-open/snapshot.json', pushedAt: '2026-04-18T10:00:00.000Z' }));
    const { publishSnapshot, publishing } = usePublishSnapshot();

    const url = await publishSnapshot('t-1');

    expect(url).toBe('https://cdn.example/public/t/spring-open/snapshot.json');
    expect(api.POST).toHaveBeenCalledWith('/tournaments/{tournamentId}/public-snapshot', {
      params: { path: { tournamentId: 't-1' }, header: { 'Idempotency-Key': expect.any(String) } },
    });
    expect(publishing.value).toBe(false);
  });

  it('returns an empty URL when the server publishes asynchronously (202)', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ id: 'op-1', status: 'running' }, 202));
    const { publishSnapshot } = usePublishSnapshot();

    await expect(publishSnapshot('t-1')).resolves.toBe('');
  });

  it('keeps the error and rethrows when the server refuses', async () => {
    api.POST.mockResolvedValueOnce(apiFail(409, { code: 'NOT_PUBLIC', detail: 'Tournament is a draft' }));
    const { publishSnapshot, error } = usePublishSnapshot();

    await expect(publishSnapshot('t-1')).rejects.toThrow();
    expect(error.value).toBeTruthy();
  });
});

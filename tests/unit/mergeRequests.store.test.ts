import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk, page } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useMergeRequestsStore } from '@/stores/mergeRequests';

const mergeRequest = (id: string, status: string) => ({
  id,
  sourcePlayerId: 'player-source',
  targetPlayerId: 'player-target',
  requestedBy: 'user-1',
  requestedByRole: 'admin',
  status,
  reason: 'Duplicate signup',
  createdAt: '2026-02-27T10:00:00.000Z',
  updatedAt: '2026-02-27T10:00:00.000Z',
});

describe('useMergeRequestsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('initializes with empty requests', () => {
    const store = useMergeRequestsStore();

    expect(store.requests).toEqual([]);
    expect(store.loading).toBe(false);
    expect(store.error).toBeNull();
  });

  it('requestMerge creates a pending merge request with an idempotency key', async () => {
    api.POST.mockResolvedValueOnce(apiOk(mergeRequest('mr-1', 'pending'), 201));
    const store = useMergeRequestsStore();

    const requestId = await store.requestMerge({
      sourcePlayerId: 'player-source',
      targetPlayerId: 'player-target',
      reason: 'Duplicate signup',
    });

    expect(requestId).toBe('mr-1');
    expect(api.POST).toHaveBeenCalledWith('/merge-requests', {
      params: { header: { 'Idempotency-Key': expect.any(String) } },
      body: { sourcePlayerId: 'player-source', targetPlayerId: 'player-target', reason: 'Duplicate signup' },
    });
    expect(store.requests[0]).toMatchObject({ id: 'mr-1', status: 'pending' });
    expect(store.requests[0].createdAt).toBeInstanceOf(Date);
  });

  it('reviewRequest approves or rejects through the decision endpoints', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([mergeRequest('mr-1', 'pending'), mergeRequest('mr-2', 'pending')])));
    api.POST
      .mockResolvedValueOnce(apiOk(mergeRequest('mr-1', 'approved')))
      .mockResolvedValueOnce(apiOk(mergeRequest('mr-2', 'rejected')));
    const store = useMergeRequestsStore();
    await store.fetchPendingRequests();

    await store.reviewRequest('mr-1', 'approved', 'admin-1', { conflictOverrideConfirmed: true });
    await store.reviewRequest('mr-2', 'rejected', 'admin-1', { note: 'Different people' });

    expect(api.POST).toHaveBeenNthCalledWith(1, '/merge-requests/{mergeRequestId}/approve', {
      params: { path: { mergeRequestId: 'mr-1' }, header: { 'Idempotency-Key': expect.any(String) } },
      body: { conflictOverrideConfirmed: true },
    });
    expect(api.POST).toHaveBeenNthCalledWith(2, '/merge-requests/{mergeRequestId}/reject', {
      params: { path: { mergeRequestId: 'mr-2' }, header: { 'Idempotency-Key': expect.any(String) } },
      body: { note: 'Different people' },
    });
    expect(store.requests.map((r) => r.status)).toEqual(['approved', 'rejected']);
  });

  it('executeRequest starts the server-side merge', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ id: 'op-1', status: 'running' }, 202));
    const store = useMergeRequestsStore();

    await store.executeRequest('mr-1');

    expect(api.POST).toHaveBeenCalledWith('/merge-requests/{mergeRequestId}/execute', {
      params: { path: { mergeRequestId: 'mr-1' }, header: { 'Idempotency-Key': expect.any(String) } },
    });
  });

  it('fetchPendingRequests loads pending requests and clears loading', async () => {
    api.GET.mockResolvedValueOnce(apiOk(page([mergeRequest('mr-1', 'pending')])));
    const store = useMergeRequestsStore();

    await store.fetchPendingRequests();

    expect(api.GET).toHaveBeenCalledWith('/merge-requests', { params: { query: { status: 'pending', limit: 100, cursor: undefined } } });
    expect(store.requests).toHaveLength(1);
    expect(store.loading).toBe(false);
  });
});

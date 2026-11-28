import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { keyPrefix, lastUsedDay, usePartnerCredentialsStore } from '@/stores/partnerCredentials';

const credential = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  orgId: 'org-1',
  name: `Key ${id}`,
  scope: 'sync',
  status: 'active',
  createdBy: 'user-1',
  createdAt: '2026-11-20T10:00:00.000Z',
  ...overrides,
});

const usage = (id: string, days: { date: string; requests: number }[]) => ({
  credentialId: id,
  totals: { requests: days.reduce((n, d) => n + d.requests, 0), throttled: 0 },
  days: days.map((d) => ({ ...d, throttled: 0 })),
});

describe('usePartnerCredentialsStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('lists keys newest first and reads the last day with requests for active keys only', async () => {
    api.GET.mockImplementation((path: string, init: { params: { path: { credentialId?: string } } }) => {
      if (path === '/orgs/{orgId}/partner-credentials') {
        return Promise.resolve(
          apiOk({ items: [credential('OLD', { createdAt: '2026-10-01T00:00:00.000Z', status: 'revoked' }), credential('NEW')] }),
        );
      }
      expect(init.params.path.credentialId).toBe('NEW');
      return Promise.resolve(apiOk(usage('NEW', [{ date: '2026-11-25', requests: 4 }, { date: '2026-11-26', requests: 0 }])));
    });
    const store = usePartnerCredentialsStore();

    await store.fetchKeys('org-1');

    expect(store.keys.map((k) => k.id)).toEqual(['NEW', 'OLD']);
    expect(store.keys[0].lastUsedOn?.toISOString()).toBe('2026-11-25T00:00:00.000Z');
    expect(store.keys[1].lastUsedOn).toBeUndefined();
    expect(api.GET).toHaveBeenCalledTimes(2);
    expect(store.error).toBeNull();
  });

  it('shows the load error without a toast', async () => {
    api.GET.mockResolvedValueOnce(apiFail(500));
    const store = usePartnerCredentialsStore();

    await store.fetchKeys('org-1');

    expect(store.error).toBe('Partner keys could not be loaded.');
    expect(store.keys).toEqual([]);
  });

  it('creates and rotates a key, returning the token without keeping it in state', async () => {
    api.POST
      .mockResolvedValueOnce(apiOk({ credential: credential('K1', { name: 'CourtReserve', scope: 'read' }), token: 'cmk_K1.secret-one' }, 201))
      .mockResolvedValueOnce(apiOk({ credential: credential('K1', { name: 'CourtReserve', scope: 'read' }), token: 'cmk_K1.secret-two' }));
    const store = usePartnerCredentialsStore();

    const created = await store.createKey('org-1', '  CourtReserve ', 'read');
    expect(api.POST).toHaveBeenCalledWith('/orgs/{orgId}/partner-credentials', {
      params: { path: { orgId: 'org-1' } },
      body: { name: 'CourtReserve', scope: 'read' },
    });
    expect(created.token).toBe('cmk_K1.secret-one');
    const rotated = await store.rotateKey('org-1', 'K1');
    expect(rotated.token).toBe('cmk_K1.secret-two');

    expect(store.keys).toHaveLength(1);
    expect(JSON.stringify(store.keys)).not.toContain('secret');
  });

  it('marks a revoked key as revoked', async () => {
    api.POST.mockResolvedValueOnce(apiOk({ credential: credential('K2'), token: 'cmk_K2.s' }, 201));
    api.DELETE.mockResolvedValueOnce(apiOk(undefined, 204));
    const store = usePartnerCredentialsStore();
    await store.createKey('org-1', 'Front desk', 'sync');

    await store.revokeKey('org-1', 'K2');

    expect(api.DELETE).toHaveBeenCalledWith('/orgs/{orgId}/partner-credentials/{credentialId}', {
      params: { path: { orgId: 'org-1', credentialId: 'K2' } },
    });
    expect(store.keys[0].status).toBe('revoked');
  });

  it('helpers: no usage gives null; the prefix never contains the secret', () => {
    expect(lastUsedDay([{ date: '2026-11-01', requests: 0, throttled: 0 }])).toBeNull();
    expect(keyPrefix('01M8H91D5PFRJ24V1B9KQ9Q149')).toBe('cmk_01M8H9…');
  });
});

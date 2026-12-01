import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiFail, apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

import { useOrganizationsStore } from '@/stores/organizations';

describe('useOrganizationsStore staff actions (spec 06 6c, 4.1)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('deletes the membership by org and user', async () => {
    api.DELETE.mockResolvedValue(apiOk(undefined));
    await useOrganizationsStore().removeOrgMember('org-1', 'user-2');
    expect(api.DELETE).toHaveBeenCalledWith('/orgs/{orgId}/members/{userId}', { params: { path: { orgId: 'org-1', userId: 'user-2' } } });
  });

  it('rejects when the server refuses (for example the last admin)', async () => {
    api.DELETE.mockResolvedValue(apiFail(409, { code: 'LAST_ADMIN', detail: 'An org needs one admin' }));
    await expect(useOrganizationsStore().removeOrgMember('org-1', 'user-1')).rejects.toThrow();
  });

  it('reports an email with no account as a pending invite', async () => {
    api.POST.mockResolvedValue(apiOk({ id: 'inv-1', email: 'new@club.test', role: 'organizer', status: 'pending', invitedAt: 'x', expiresAt: 'y' }));
    expect(await useOrganizationsStore().addOrgMember('org-1', 'new@club.test', 'organizer')).toBe('invited');
    api.POST.mockResolvedValue(apiOk({ uid: 'u-2', role: 'organizer', joinedAt: 'x' }));
    expect(await useOrganizationsStore().addOrgMember('org-1', 'u-2', 'organizer')).toBe('added');
  });

  it('reads pending invites from the first member page and removes them by id', async () => {
    api.GET.mockResolvedValue(apiOk({ items: [], nextCursor: null, pendingInvites: [{ id: 'inv-1', email: 'a@b.test', role: 'admin', status: 'pending', invitedAt: 'x', expiresAt: 'y' }] }));
    const store = useOrganizationsStore();
    expect((await store.fetchOrgInvites('org-1')).map((i) => i.id)).toEqual(['inv-1']);
    api.DELETE.mockResolvedValue(apiOk(undefined));
    await store.removeOrgInvite('org-1', 'inv-1');
    expect(api.DELETE).toHaveBeenCalledWith('/orgs/{orgId}/member-invites/{inviteId}', { params: { path: { orgId: 'org-1', inviteId: 'inv-1' } } });
  });
});

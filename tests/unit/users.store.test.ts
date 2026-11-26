import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { apiOk } from '../setup/mockApi';

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/api')>()),
  api,
}));

const apiUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-2',
  email: 'user2@example.com',
  displayName: 'User Two',
  role: 'organizer',
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

describe('users store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(api).forEach((fn) => fn.mockReset());
  });

  it('deactivates a user through PATCH /users/{id} and keeps the server copy', async () => {
    api.PATCH.mockResolvedValueOnce(apiOk(apiUser({ isActive: false })));
    const { useUserStore } = await import('@/stores/users');
    const store = useUserStore();

    await store.setUserActive('user-2', false);

    expect(api.PATCH).toHaveBeenCalledWith('/users/{userId}', {
      params: { path: { userId: 'user-2' } },
      body: { isActive: false },
    });
    expect(store.users[0]).toMatchObject({ id: 'user-2', isActive: false });
  });

  it('changes the platform role with an idempotency key', async () => {
    api.PUT.mockResolvedValueOnce(apiOk(apiUser({ role: 'admin' })));
    const { useUserStore } = await import('@/stores/users');
    const store = useUserStore();

    await store.updateUserRole('user-2', 'admin');

    const [path, options] = api.PUT.mock.calls[0] as [string, { body: unknown; params: { header: Record<string, string> } }];
    expect(path).toBe('/users/{userId}/platform-role');
    expect(options.body).toEqual({ role: 'admin' });
    expect(options.params.header['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
  });

  it('loads every page of the user directory', async () => {
    api.GET
      .mockResolvedValueOnce(apiOk({ items: [apiUser({ id: 'a' })], nextCursor: 'c1' }))
      .mockResolvedValueOnce(apiOk({ items: [apiUser({ id: 'b' })], nextCursor: null }));
    const { useUserStore } = await import('@/stores/users');
    const store = useUserStore();

    await store.fetchUsers();

    expect(api.GET).toHaveBeenCalledTimes(2);
    expect(store.users.map((u) => u.id).sort()).toEqual(['a', 'b']);
  });
});

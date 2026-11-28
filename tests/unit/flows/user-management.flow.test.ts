import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, shallowMount } from '@vue/test-utils';
import type { User } from '@/types';
import UserManagementView from '@/features/admin/views/UserManagementView.vue';
import { apiOk, page } from '@tests/setup/mockApi';

const runtime = {
  authUser: { id: 'admin-1', role: 'admin' },
};

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() }));
const mockDeps = vi.hoisted(() => ({ routerPush: vi.fn(), showToast: vi.fn() }));

vi.mock('@/services/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/services/api')>()), api }));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mockDeps.routerPush,
  }),
}));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  useAuthStore: () => ({
    currentUser: runtime.authUser,
  }),
}));

vi.mock('@/stores/notifications', () => ({
  useNotificationStore: () => ({
    showToast: mockDeps.showToast,
  }),
}));

const apiUser = (id: string, role: User['role'], isActive = true): Record<string, unknown> => ({
  id,
  email: `${id}@courtmastr.local`,
  displayName: id === 'admin-1' ? 'Admin User' : 'Operator User',
  role,
  isActive,
  createdAt: '2026-02-27T09:00:00.000Z',
  updatedAt: '2026-02-27T09:00:00.000Z',
});

const makeUser = (id: string, role: User['role'], isActive = true): User => ({
  id,
  displayName: id === 'admin-1' ? 'Admin User' : 'Operator User',
  email: `${id}@courtmastr.local`,
  role,
  isActive,
  createdAt: new Date('2026-02-27T09:00:00.000Z'),
  updatedAt: new Date('2026-02-27T09:00:00.000Z'),
});

const mountView = () =>
  shallowMount(UserManagementView, {
    global: {
      stubs: [
        'v-container',
        'v-btn',
        'v-card',
        'v-data-table',
        'v-select',
        'v-dialog',
        'v-card-title',
        'v-card-text',
        'v-card-actions',
        'v-spacer',
        'v-text-field',
        'FilterBar',
      ],
    },
  });

describe('user management integration', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    runtime.authUser = { id: 'admin-1', role: 'admin' };
    Object.values(api).forEach((fn) => fn.mockReset());
    api.GET.mockImplementation((path: string) =>
      Promise.resolve(path === '/users' ? apiOk(page([apiUser('admin-1', 'admin'), apiUser('user-2', 'viewer')])) : apiOk(page([]))),
    );
    mockDeps.showToast.mockReset();
    mockDeps.routerPush.mockReset();
  });

  it('enforces self-protection and changes role and activation through the users API', async () => {
    const wrapper = mountView();
    await flushPromises();
    expect(api.GET).toHaveBeenCalledWith('/users', expect.anything());

    const vm = wrapper.vm as unknown as {
      requestPlatformRoleChange: (user: User) => void;
      confirmPlatformRoleChange: () => Promise<void>;
      requestStatusChange: (user: User) => void;
      confirmStatusChange: () => Promise<void>;
    };

    vm.requestPlatformRoleChange(makeUser('admin-1', 'admin'));
    await vm.confirmPlatformRoleChange();
    expect(api.PUT).not.toHaveBeenCalled();
    expect(mockDeps.showToast).toHaveBeenCalledWith('error', 'You cannot remove your own admin role');

    api.PUT.mockResolvedValueOnce(apiOk(apiUser('user-2', 'admin')));
    vm.requestPlatformRoleChange(makeUser('user-2', 'viewer'));
    await vm.confirmPlatformRoleChange();
    expect(api.PUT).toHaveBeenCalledWith(
      '/users/{userId}/platform-role',
      expect.objectContaining({ params: expect.objectContaining({ path: { userId: 'user-2' } }), body: { role: 'admin' } }),
    );

    api.PATCH.mockResolvedValueOnce(apiOk(apiUser('user-2', 'admin', false)));
    vm.requestStatusChange(makeUser('user-2', 'viewer', true));
    await vm.confirmStatusChange();

    expect(api.PATCH).toHaveBeenCalledWith(
      '/users/{userId}',
      expect.objectContaining({ params: { path: { userId: 'user-2' } }, body: { isActive: false } }),
    );
    expect(mockDeps.showToast).toHaveBeenCalledWith('success', 'User deactivated');
  });
});

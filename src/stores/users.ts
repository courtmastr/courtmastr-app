// Users Store — platform user directory for platform admins (GET/PATCH /users, PUT /users/{id}/platform-role).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey } from '@/services/api';
import { mapApiUser } from '@/stores/auth';
import type { User, UserRole } from '@/types';
import { logger } from '@/utils/logger';

export const useUserStore = defineStore('users', () => {
  const users = ref<User[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const replaceUser = (next: User): void => {
    const index = users.value.findIndex((u) => u.id === next.id);
    if (index === -1) users.value = [next, ...users.value];
    else users.value.splice(index, 1, next);
  };

  async function fetchUsers(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/users', { params: { query: { cursor, limit: 100 } } }), { toast: 'Failed to load users' }),
      );
      users.value = items
        .map((u) => mapApiUser(u))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    } catch (err) {
      logger.error('Error fetching users:', err);
      error.value = 'Failed to fetch users';
    } finally {
      loading.value = false;
    }
  }

  /** Lists are REST with refetch on navigation (ADR-001 4.5); kept for the views that "subscribe". */
  function subscribeUsers(): void {
    void fetchUsers();
  }

  /** Platform role (Cognito group). Platform admins only; the server audits it. */
  async function updateUserRole(userId: string, newRole: UserRole): Promise<void> {
    const user = await call(
      api.PUT('/users/{userId}/platform-role', {
        params: { path: { userId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { role: newRole },
      }),
      { toast: 'Failed to update user role' },
    );
    replaceUser(mapApiUser(user));
  }

  /** Display name only: the email belongs to the identity provider. */
  async function updateUserProfile(userId: string, updates: Pick<User, 'displayName'> & Partial<Pick<User, 'email'>>): Promise<void> {
    const user = await call(
      api.PATCH('/users/{userId}', { params: { path: { userId } }, body: { displayName: updates.displayName } }),
      { toast: 'Failed to update user profile' },
    );
    replaceUser(mapApiUser(user));
  }

  async function setUserActive(userId: string, isActive: boolean): Promise<void> {
    const user = await call(
      api.PATCH('/users/{userId}', { params: { path: { userId } }, body: { isActive } }),
      { toast: 'Failed to update user status' },
    );
    replaceUser(mapApiUser(user));
  }

  function unsubscribeAll(): void {
    // Nothing to tear down: users are fetched, not streamed.
  }

  return {
    users,
    loading,
    error,
    fetchUsers,
    subscribeUsers,
    updateUserRole,
    updateUserProfile,
    setUserActive,
    unsubscribeAll,
  };
});

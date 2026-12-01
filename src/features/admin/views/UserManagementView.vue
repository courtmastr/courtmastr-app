<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useUserStore } from '@/stores/users';
import { useNotificationStore } from '@/stores/notifications';
import { useSuperAdminStore } from '@/stores/superAdmin';
import FilterBar from '@/components/common/FilterBar.vue';
import { USER_ACCESS_ROLE_LABEL, userAccessRoleLabel } from '@/constants/statusLabels';

import type { User, UserAccessRole } from '@/types';

const router = useRouter();
const authStore = useAuthStore();
const userStore = useUserStore();
const notificationStore = useNotificationStore();
const superAdminStore = useSuperAdminStore();

const searchQuery = ref('');
const selectedRole = ref<'all' | UserAccessRole>('all');
const platformRoleTarget = ref<User | null>(null);


const showEditDialog = ref(false);
const showStatusDialog = ref(false);
const statusDialogTarget = ref<User | null>(null);
const editForm = ref<{ id: string; displayName: string; email: string; phone: string }>({
  id: '',
  displayName: '',
  email: '',
  phone: '',
});

// T-31: the highest access from memberships, not the platform role (which is only ever admin or nothing).
const roleOptions = (Object.keys(USER_ACCESS_ROLE_LABEL) as UserAccessRole[]).map((value) => ({ title: USER_ACCESS_ROLE_LABEL[value], value }));

const accessRoleOf = (user: User): UserAccessRole => user.accessRole ?? (user.role === 'admin' ? 'platform_admin' : 'player');

const orgNames = computed(() => new Map(superAdminStore.allOrgs.map((o) => [o.id, o.name])));
const clubsOf = (user: User): string =>
  (user.orgIds ?? []).map((id) => orgNames.value.get(id)).filter((name): name is string => Boolean(name)).join(', ') || '—';

const hasActiveFilters = computed(() =>
  Boolean(searchQuery.value.trim()) ||
  selectedRole.value !== 'all'
);

const filteredUsers = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();

  return userStore.users.filter((user) => {
    const matchesSearch = !query ||
      user.displayName.toLowerCase().includes(query) ||
      user.email.toLowerCase().includes(query);

    const matchesRole = selectedRole.value === 'all' || accessRoleOf(user) === selectedRole.value;

    return matchesSearch && matchesRole;
  });
});

function clearFilters() {
  searchQuery.value = '';
  selectedRole.value = 'all';
}

onMounted(() => {
  userStore.subscribeUsers();
  void superAdminStore.fetchAllOrgs().catch((err: unknown) => console.error('Error loading clubs for the user list:', err));
});

onUnmounted(() => {
  userStore.unsubscribeAll();
});

function formatDate(value?: Date): string {
  if (!value) return 'Never';
  return value.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function requestPlatformRoleChange(user: User): void {
  if (user.id === authStore.currentUser?.id && user.role === 'admin') {
    notificationStore.showToast('error', 'You cannot remove your own admin role');
    return;
  }
  platformRoleTarget.value = user;
}

async function confirmPlatformRoleChange(): Promise<void> {
  const user = platformRoleTarget.value;
  if (!user) return;
  const makeAdmin = user.role !== 'admin';
  try {
    await userStore.updateUserRole(user.id, makeAdmin ? 'admin' : 'viewer');
    notificationStore.showToast('success', makeAdmin ? 'Platform admin added' : 'Platform admin removed');
  } catch (error) {
    // The store already surfaced the API's reason as a toast.
    console.error('Error updating user role:', error);
  } finally {
    platformRoleTarget.value = null;
  }
}

function openEditDialog(user: User): void {
  editForm.value = {
    id: user.id,
    displayName: user.displayName,
    email: user.email,
    phone: user.phone || '',
  };
  showEditDialog.value = true;
}

async function saveUserProfile(): Promise<void> {
  try {
    await userStore.updateUserProfile(editForm.value.id, {
      displayName: editForm.value.displayName.trim(),
    });
    showEditDialog.value = false;
    notificationStore.showToast('success', 'User profile updated');
  } catch (error) {
    console.error('Error updating user profile:', error);
  }
}

function requestStatusChange(user: User): void {
  if (user.id === authStore.currentUser?.id) {
    notificationStore.showToast('error', 'You cannot deactivate your own account');
    return;
  }

  statusDialogTarget.value = user;
  showStatusDialog.value = true;
}

async function confirmStatusChange(): Promise<void> {
  if (!statusDialogTarget.value || !authStore.currentUser?.id) {
    showStatusDialog.value = false;
    return;
  }

  const user = statusDialogTarget.value;
  const newStatus = user.isActive === false;

  try {
    await userStore.setUserActive(user.id, newStatus);
    notificationStore.showToast('success', newStatus ? 'User reactivated' : 'User deactivated');
  } catch (error) {
    console.error('Error updating user status:', error);
  } finally {
    showStatusDialog.value = false;
    statusDialogTarget.value = null;
  }
}
</script>

<template>
  <v-container fluid>
    <div class="d-flex align-center justify-space-between flex-wrap ga-3 mb-4">
      <div>
        <h1 class="text-h4 font-weight-bold">
          User Management
        </h1>
        <div class="text-body-2 text-medium-emphasis">
          Manage user access, roles, and account status
        </div>
      </div>
      <v-btn
        variant="text"
        prepend-icon="mdi-arrow-left"
        @click="router.push('/tournaments')"
      >
        Back to Dashboard
      </v-btn>
    </div>

    <filter-bar
      :search="searchQuery"
      :category="selectedRole"
      :enable-category="true"
      :enable-status="false"
      :enable-court="false"
      :category-options="[{ title: 'All Roles', value: 'all' }, ...roleOptions]"
      search-label="Search"
      search-placeholder="Search by name or email"
      :has-active-filters="hasActiveFilters"
      @update:search="searchQuery = $event"
      @update:category="selectedRole = ($event || 'all') as UserAccessRole | 'all'"
      @clear="clearFilters"
    />

    <v-card>
      <v-data-table
        :items="filteredUsers"
        :headers="[
          { title: 'User', key: 'user', sortable: true },
          { title: 'Role', key: 'role', sortable: false },
          { title: 'Club', key: 'club', sortable: false },
          { title: 'Actions', key: 'actions', sortable: false },
        ]"
        :loading="userStore.loading"
        class="elevation-1"
        show-expand
        item-value="id"
      >
        <template #item.user="{ item }">
          <div class="d-flex flex-column py-1">
            <span class="font-weight-medium">{{ item.displayName }}</span>
            <span class="text-caption text-medium-emphasis">{{ item.email }}</span>
          </div>
        </template>

        <template #item.role="{ item }">
          <v-chip
            size="small"
            label
          >
            {{ userAccessRoleLabel(accessRoleOf(item)) }}
          </v-chip>
        </template>

        <template #item.club="{ item }">
          {{ clubsOf(item) }}
        </template>

        <template #item.actions="{ item }">
          <div class="d-flex ga-1 justify-end">
            <v-btn
              v-tooltip:top="item.role === 'admin' ? 'Remove platform admin' : 'Make platform admin'"
              :icon="item.role === 'admin' ? 'mdi-shield-remove-outline' : 'mdi-shield-crown-outline'"
              size="small"
              variant="text"
              :aria-label="item.role === 'admin' ? `Remove platform admin from ${item.displayName}` : `Make ${item.displayName} a platform admin`"
              @click="requestPlatformRoleChange(item)"
            />
            <v-btn
              v-tooltip:top="'Edit'"
              icon="mdi-pencil"
              size="small"
              variant="text"
              color="primary"
              :aria-label="`Edit user ${item.displayName}`"
              @click="openEditDialog(item)"
            />
            <v-btn
              v-tooltip:top="item.isActive === false ? 'Reactivate' : 'Deactivate'"
              :icon="item.isActive === false ? 'mdi-account-check' : 'mdi-account-off'"
              size="small"
              :color="item.isActive === false ? 'success' : 'error'"
              variant="text"
              :aria-label="item.isActive === false ? `Reactivate user ${item.displayName}` : `Deactivate user ${item.displayName}`"
              @click="requestStatusChange(item)"
            />
          </div>
        </template>

        <template #expanded-row="{ columns, item }">
          <tr>
            <td
              :colspan="columns.length"
              class="bg-grey-lighten-5 pa-4"
            >
              <div class="d-flex flex-wrap gap-4 text-body-2">
                <div><strong>Email:</strong> {{ item.email }}</div>
                <div><strong>Created:</strong> {{ formatDate(item.createdAt) }}</div>
                <div><strong>Last Active:</strong> {{ formatDate(item.lastLoginAt) }}</div>
              </div>
            </td>
          </tr>
        </template>
      </v-data-table>
    </v-card>

    <v-dialog
      v-model="showEditDialog"
      max-width="520"
    >
      <v-card>
        <v-card-title>Edit User Profile</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="editForm.displayName"
            label="Display Name"
            class="mb-3"
          />
          <v-text-field
            v-model="editForm.email"
            label="Email"
            hint="Email is managed by the sign-in provider"
            persistent-hint
            readonly
            class="mb-3"
          />
          <v-text-field
            v-model="editForm.phone"
            label="Phone (optional)"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="showEditDialog = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            @click="saveUserProfile"
          >
            Save
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog
      :model-value="platformRoleTarget !== null"
      max-width="480"
      persistent
    >
      <v-card>
        <v-card-title>
          {{ platformRoleTarget?.role === 'admin' ? 'Remove platform admin?' : 'Make platform admin?' }}
        </v-card-title>
        <v-card-text>
          {{ platformRoleTarget?.role === 'admin'
            ? `${platformRoleTarget?.displayName} loses access to every club.`
            : `${platformRoleTarget?.displayName} gets access to every club and this page.` }}
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="platformRoleTarget = null"
          >
            Cancel
          </v-btn>
          <v-btn
            :color="platformRoleTarget?.role === 'admin' ? 'error' : 'warning'"
            variant="flat"
            @click="confirmPlatformRoleChange"
          >
            {{ platformRoleTarget?.role === 'admin' ? 'Remove admin' : 'Make admin' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog
      v-model="showStatusDialog"
      max-width="420"
    >
      <v-card>
        <v-card-title>
          {{ statusDialogTarget?.isActive === false ? 'Reactivate user?' : 'Deactivate user?' }}
        </v-card-title>
        <v-card-text>
          {{ statusDialogTarget?.displayName }} ({{ statusDialogTarget?.email }})
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="showStatusDialog = false"
          >
            Cancel
          </v-btn>
          <v-btn
            :color="statusDialogTarget?.isActive === false ? 'success' : 'error'"
            @click="confirmStatusChange"
          >
            Confirm
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

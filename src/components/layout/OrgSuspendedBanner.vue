<script setup lang="ts">
import { computed } from 'vue';
import { useAuthStore } from '@/stores/auth';

const authStore = useAuthStore();

/** The suspended org the user is working in: the active org, else their first org (as the dashboard resolves it). */
const suspendedOrg = computed(() => {
  if (authStore.isSuperAdmin) return null;
  const memberships = authStore.orgMemberships;
  const activeOrgId = authStore.currentUser?.activeOrgId ?? memberships[0]?.orgId ?? null;
  return memberships.find((org) => org.orgId === activeOrgId && org.suspended === true) ?? null;
});
</script>

<template>
  <v-alert
    v-if="suspendedOrg"
    type="warning"
    variant="tonal"
    density="compact"
    icon="mdi-lock-outline"
    rounded="0"
    class="org-suspended-banner"
    role="status"
    data-testid="org-suspended-banner"
  >
    <strong>{{ suspendedOrg.orgName ?? 'This club' }} is suspended.</strong>
    You can still view everything, but changes are turned off. Pay the outstanding balance to restore access.
  </v-alert>
</template>

<style scoped>
/* .app-main is a column flexbox: without this the alert shrinks and clips its text. */
.org-suspended-banner {
  flex: 0 0 auto;
}
</style>

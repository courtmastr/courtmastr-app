<script setup lang="ts">
// Unknown URLs (#304, T-46): a page that says so and keeps the URL, instead of a silent redirect home.
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import EmptyState from '@/components/common/EmptyState.vue';

const router = useRouter();
const authStore = useAuthStore();

const signedIn = computed(() => authStore.isAuthenticated);

const goHome = (): void => {
  void router.push('/');
};

const goToDashboard = (): void => {
  void router.push({ name: 'dashboard' });
};
</script>

<template>
  <v-container class="not-found py-12">
    <EmptyState
      icon="mdi-compass-off-outline"
      title="Page not found"
      message="The link may be old or mistyped."
      color="surface"
      :action="{ label: 'Go to home', handler: goHome }"
    >
      <v-btn
        v-if="signedIn"
        variant="text"
        color="primary"
        class="mt-2"
        min-height="44"
        data-testid="not-found-dashboard"
        @click="goToDashboard"
      >
        My dashboard
      </v-btn>
    </EmptyState>
  </v-container>
</template>

<style scoped>
.not-found {
  max-width: 640px;
}
</style>

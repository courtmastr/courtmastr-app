<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { authHeadersFor } from '@/stores/matchApiSupport';
import { api, call, isApiError } from '@/services/api';
import { mapCourt } from '@/services/apiMappers';
import { getRealtimeClient, tournamentChannel } from '@/services/realtime';
import type { Court } from '@/types';
import { logger } from '@/utils/logger';

const ScoringInterfaceView = defineAsyncComponent(
  () => import('@/features/scoring/views/ScoringInterfaceView.vue')
);

const route = useRoute();
const router = useRouter();

const tournamentId = computed(() => route.params.tournamentId as string);
const courtId = computed(() => route.params.courtId as string);

const court = ref<Court | null>(null);
const courtNotFound = ref(false);
let unsubscribeCourt: (() => void) | null = null;

const currentMatchId = computed(() => court.value?.currentMatchId ?? null);
// Match ids are opaque on the API: the scorer needs only the match id in the route, no category or level.
const scoringRouteReady = computed(() => Boolean(currentMatchId.value) && route.params.matchId === currentMatchId.value);

const loadCourt = async (): Promise<void> => {
  try {
    const fetched = await call(
      api.GET('/tournaments/{tournamentId}/courts/{courtId}', {
        params: { path: { tournamentId: tournamentId.value, courtId: courtId.value } },
        headers: authHeadersFor(tournamentId.value),
      }),
      { toast: false, quietStatuses: [404] },
    );
    court.value = mapCourt(fetched);
    courtNotFound.value = false;
  } catch (err) {
    if (isApiError(err) && (err.status === 404 || err.status === 403)) {
      courtNotFound.value = true;
      return;
    }
    logger.error('Error loading court:', err);
  }
};

// Keep the URL matchId param in sync so ScoringInterfaceView can read route.params.matchId
watch(currentMatchId, async (matchId) => {
  if (!matchId || route.params.matchId === matchId) return;
  await router.replace({
    name: 'volunteer-court-scorer',
    params: { tournamentId: tournamentId.value, courtId: courtId.value, matchId },
  });
}, { immediate: true });

onMounted(async () => {
  await loadCourt();
  if (courtNotFound.value) return;
  // Court changes (a match assigned or released) arrive on the tournament channel.
  unsubscribeCourt = getRealtimeClient().subscribe(tournamentChannel(tournamentId.value), {
    onEvents: (events) => {
      for (const event of events) {
        if (event.type === 'courtUpdated' && event.courtId === courtId.value) court.value = mapCourt(event.court);
      }
    },
    onResync: () => void loadCourt(),
    onError: (code, detail) => logger.warn('Realtime court channel refused', { code, detail }),
  });
});

onUnmounted(() => {
  unsubscribeCourt?.();
});
</script>

<template>
  <div class="court-scorer-root">
    <!-- Court not found -->
    <div
      v-if="courtNotFound"
      class="court-scorer-waiting"
    >
      <v-icon
        size="64"
        color="grey-lighten-2"
        class="mb-4"
      >
        mdi-alert-circle-outline
      </v-icon>
      <div class="text-h6 text-grey">
        Court not found
      </div>
    </div>

    <!-- No match currently assigned to this court -->
    <div
      v-else-if="!currentMatchId"
      class="court-scorer-waiting"
    >
      <v-icon
        size="64"
        color="grey-lighten-2"
        class="mb-4"
      >
        mdi-tennis-ball
      </v-icon>
      <div class="text-h6 text-grey">
        Waiting for match assignment
      </div>
      <div class="text-body-2 text-grey mt-2">
        {{ court?.name ?? 'This court' }} has no match assigned yet.
      </div>
      <div class="text-caption text-grey mt-2">
        This page will update automatically when a match is assigned.
      </div>
    </div>

    <div
      v-else-if="!scoringRouteReady"
      class="court-scorer-waiting"
    >
      <v-progress-circular
        indeterminate
        size="52"
        color="primary"
        class="mb-4"
      />
      <div class="text-h6 text-grey">
        Preparing scorer view
      </div>
      <div class="text-body-2 text-grey mt-2">
        Resolving match details for {{ court?.name ?? 'this court' }}.
      </div>
    </div>

    <!-- Match assigned: mount ScoringInterfaceView, keyed by matchId so it re-mounts on court reassignment -->
    <ScoringInterfaceView
      v-else
      :key="currentMatchId"
    />
  </div>
</template>

<style scoped>
.court-scorer-root {
  min-height: 100vh;
}

.court-scorer-waiting {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 80px 24px;
  text-align: center;
}
</style>

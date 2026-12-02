<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { PLAYER_IDENTITY_V2 } from '@/config/featureFlags';
import { useNotificationStore } from '@/stores/notifications';
import { usePlayersStore } from '@/stores/players';
import { useOrganizationsStore } from '@/stores/organizations';
import { useAuthStore } from '@/stores/auth';
import { useMergeRequestsStore } from '@/stores/mergeRequests';
import PageHeader from '@/components/common/PageHeader.vue';
import type { GlobalPlayer } from '@/types';
import { logger } from '@/utils/logger';

interface MergeOption {
  id: string;
  displayName: string;
  emailLabel: string;
  playerIdLabel: string;
}

const route = useRoute();
const router = useRouter();
const playersStore = usePlayersStore();
const orgStore = useOrganizationsStore();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();
const mergeRequestsStore = useMergeRequestsStore();

const sourcePlayerId = ref<string | null>(null);
const targetPlayerId = ref<string | null>(null);
const isConfirming = ref(false);
const isExecuting = ref(false);
const isLoadingPlayers = ref(false);

const mergeablePlayers = computed<GlobalPlayer[]>(() =>
  playersStore.players.filter((player) => player.isActive && player.identityStatus !== 'merged')
);

const sourceOptions = computed<MergeOption[]>(() =>
  mergeablePlayers.value
    .map((player) => ({
      id: player.id,
      displayName: `${player.firstName} ${player.lastName}`,
      emailLabel: player.email ?? 'No email',
      playerIdLabel: player.id,
    }))
);

const sourcePlayer = computed<GlobalPlayer | null>(() =>
  mergeablePlayers.value.find((player) => player.id === sourcePlayerId.value) ?? null
);

const targetOptions = computed<MergeOption[]>(() =>
  sourceOptions.value.filter((player) => player.id !== sourcePlayerId.value)
);

const targetPlayer = computed<MergeOption | null>(() =>
  targetOptions.value.find((player) => player.id === targetPlayerId.value) ?? null
);

const syncSourceFromRoute = (): void => {
  const routeSource = route.query.source;
  sourcePlayerId.value = typeof routeSource === 'string' && routeSource.length > 0
    ? routeSource
    : null;
};

const loadPlayers = async (): Promise<void> => {
  if (!PLAYER_IDENTITY_V2) return;

  isLoadingPlayers.value = true;
  try {
    // GET /players needs a search term, so list the org in scope (as PlayersListView does).
    const activeOrgId = orgStore.currentOrg?.id ?? authStore.currentUser?.activeOrgId ?? authStore.orgMemberships[0]?.orgId;
    if (activeOrgId) {
      await playersStore.fetchOrgPlayers(activeOrgId);
    } else {
      await playersStore.fetchPlayers();
    }
    if (playersStore.error) throw new Error(playersStore.error);
  } catch (err) {
    logger.error('Error loading players for merge:', err);
    notificationStore.showToast('error', 'Failed to load players');
  } finally {
    isLoadingPlayers.value = false;
  }
};

const executeMerge = async (): Promise<void> => {
  if (!PLAYER_IDENTITY_V2) {
    notificationStore.showToast('warning', 'Player identity v2 is disabled');
    return;
  }

  if (!sourcePlayer.value || !targetPlayerId.value) {
    notificationStore.showToast('warning', 'Select both players before merging');
    return;
  }

  isExecuting.value = true;

  try {
    // Request the merge; a platform admin approves and executes it at once, other staff wait for approval.
    const requestId = await mergeRequestsStore.requestMerge({
      sourcePlayerId: sourcePlayer.value.id,
      targetPlayerId: targetPlayerId.value,
    });

    if (authStore.isSuperAdmin) {
      await mergeRequestsStore.reviewRequest(requestId, 'approved');
      await mergeRequestsStore.executeRequest(requestId);
      notificationStore.showToast('success', 'Players merged successfully');
    } else {
      notificationStore.showToast('success', 'Merge requested. A platform admin will review it.');
    }
    await router.push({ name: 'players-list' });
  } catch (err) {
    // The store already toasted the API's reason (CP-005).
    logger.error('Error executing player merge:', err);
  } finally {
    isExecuting.value = false;
    isConfirming.value = false;
  }
};

onMounted(() => {
  syncSourceFromRoute();
  void loadPlayers();
});

watch(() => route.query.source, () => {
  syncSourceFromRoute();
});

watch(sourcePlayerId, (nextSourceId) => {
  if (nextSourceId === targetPlayerId.value) {
    targetPlayerId.value = null;
  }
});
</script>

<template>
  <v-container class="py-6">
    <PageHeader
      title="Merge players"
      subtitle="Choose the duplicate player and the surviving player, then merge them into one record."
      :back-to="{ name: 'players-list' }"
      back-label="Back to players"
    />

    <v-alert
      v-if="!PLAYER_IDENTITY_V2"
      type="info"
      variant="tonal"
      class="mb-4"
    >
      Player identity v2 is disabled. Enable the feature flag before using merge workflows.
    </v-alert>

    <div
      v-else
      class="player-merge__warning mb-4"
      role="alert"
      data-testid="player-merge-warning"
    >
      <v-icon
        icon="mdi-alert-outline"
        aria-hidden="true"
      />
      <span>
        This action marks the source player as merged, disables that record, and repoints registrations
        to the target player. This cannot be undone from the UI.
      </span>
    </div>

    <v-row>
      <v-col
        cols="12"
        md="6"
      >
        <v-card variant="outlined">
          <v-card-title>Player One</v-card-title>
          <v-card-text>
            <v-autocomplete
              v-model="sourcePlayerId"
              :items="sourceOptions"
              item-title="displayName"
              item-value="id"
              label="Select duplicate player"
              :disabled="!PLAYER_IDENTITY_V2 || isLoadingPlayers || isExecuting"
              :loading="isLoadingPlayers"
              clearable
            />

            <div
              v-if="sourcePlayer"
              class="mt-3"
            >
              <div class="text-subtitle-1 font-weight-medium">
                {{ sourcePlayer.firstName }} {{ sourcePlayer.lastName }}
              </div>
              <div class="text-body-2 text-medium-emphasis">
                {{ sourcePlayer.email ?? 'No email' }}
              </div>
              <div class="text-caption text-medium-emphasis mt-1">
                Player ID: {{ sourcePlayer.id }}
              </div>
              <div class="text-caption text-medium-emphasis mt-2">
                This profile will be tombstoned after merge.
              </div>
            </div>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col
        cols="12"
        md="6"
      >
        <v-card variant="outlined">
          <v-card-title>Player Two</v-card-title>
          <v-card-text>
            <v-autocomplete
              v-model="targetPlayerId"
              :items="targetOptions"
              item-title="displayName"
              item-value="id"
              label="Select surviving player"
              :disabled="!PLAYER_IDENTITY_V2 || !sourcePlayerId || isLoadingPlayers || isExecuting"
              :loading="isLoadingPlayers"
              clearable
            />

            <div
              v-if="targetPlayer"
              class="mt-3"
            >
              <div class="text-subtitle-1 font-weight-medium">
                {{ targetPlayer.displayName }}
              </div>
              <div class="text-body-2 text-medium-emphasis">
                {{ targetPlayer.emailLabel }}
              </div>
              <div class="text-caption text-medium-emphasis mt-1">
                Player ID: {{ targetPlayer.playerIdLabel }}
              </div>
              <div class="text-caption text-medium-emphasis mt-2">
                This profile will remain active after the merge.
              </div>
            </div>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <div class="d-flex ga-3 mt-6">
      <v-btn
        color="error"
        data-testid="player-merge-open-confirm"
        :disabled="!PLAYER_IDENTITY_V2 || !sourcePlayerId || !targetPlayerId"
        :loading="isExecuting"
        @click="isConfirming = true"
      >
        Confirm Merge
      </v-btn>
      <v-btn
        variant="text"
        @click="router.push({ name: 'players-list' })"
      >
        Back to Players
      </v-btn>
    </div>

    <v-dialog
      v-model="isConfirming"
      max-width="480"
    >
      <v-card>
        <v-card-title>Confirm Merge</v-card-title>
        <v-card-text>
          Merge
          <strong>{{ sourcePlayer?.firstName }} {{ sourcePlayer?.lastName }}</strong>
          into
          <strong>{{ targetPlayer?.displayName }}</strong>
          ?
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="isConfirming = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="error"
            data-testid="player-merge-confirm"
            :loading="isExecuting"
            @click="executeMerge"
          >
            Merge Players
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<style scoped>
.player-merge__warning {
  display: flex;
  align-items: flex-start;
  gap: var(--cm-space-3);
  padding: var(--cm-space-3) var(--cm-space-4);
  border: 1px solid var(--cm-problem);
  border-radius: var(--cm-radius-card);
  background-color: var(--cm-problem-tint);
  color: var(--cm-ink);
}

.player-merge__warning .v-icon {
  color: var(--cm-problem);
}
</style>

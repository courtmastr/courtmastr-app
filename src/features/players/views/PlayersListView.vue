<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { PLAYER_IDENTITY_V2 } from '@/config/featureFlags';
import { usePlayersStore } from '@/stores/players';
import { useOrganizationsStore } from '@/stores/organizations';
import { useAuthStore } from '@/stores/auth';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import type { GlobalPlayer } from '@/types';

const router = useRouter();
const playersStore = usePlayersStore();
const orgStore = useOrganizationsStore();
const authStore = useAuthStore();

const search = ref('');

const { execute, loading } = useAsyncOperation();

function load() {
  return execute(async () => {
    const activeOrgId = orgStore.currentOrg?.id ?? authStore.currentUser?.activeOrgId ?? authStore.orgMemberships[0]?.orgId;
    // The platform directory (GET /players) needs a search term, so browse the org in scope when there is one
    // (platform admins included: they can read any org's players).
    if (activeOrgId) {
      await playersStore.fetchOrgPlayers(activeOrgId);
    } else {
      await playersStore.fetchPlayers();
    }
  });
}

const filteredPlayers = computed((): GlobalPlayer[] => {
  const q = search.value.toLowerCase();
  if (!q) return playersStore.players;
  return playersStore.players.filter(
    (p) =>
      p.firstName.toLowerCase().includes(q) ||
      p.lastName.toLowerCase().includes(q) ||
      (p.email ?? '').toLowerCase().includes(q)
  );
});

const winRate = (p: GlobalPlayer): string => {
  const { wins, losses } = p.stats?.overall ?? { wins: 0, losses: 0 };
  const total = wins + losses;
  if (total === 0) return '—';
  return `${Math.round((wins / total) * 100)}%`;
};

const getPlayerStatusLabel = (player: GlobalPlayer): string | null => {
  if (player.identityStatus === 'merged') {
    return 'Merged';
  }

  if (player.isActive === false) {
    return 'Inactive';
  }

  return null;
};

const openProfile = (playerId: string): void => {
  void router.push({ name: 'player-profile', params: { playerId } });
};

const openMergeWorkspace = (): void => {
  void router.push({ name: 'player-merge' });
};

onMounted(load);
</script>

<template>
  <!-- Dark sports-scoreboard header -->
  <div style="background:#0F172A;padding:24px 24px 0;">
    <div class="d-flex align-center ga-3 mb-4">
      <div
        style="width:44px;height:44px;border-radius:10px;background:linear-gradient(135deg,#1D4ED8,#D97706);
               display:flex;align-items:center;justify-content:center;color:white;flex-shrink:0;"
      >
        <v-icon size="22">
          mdi-account-group
        </v-icon>
      </div>
      <div>
        <div
          data-testid="players-page-title"
          style="font-size:18px;font-weight:800;color:white;"
        >
          Players
        </div>
        <div style="font-size:12px;color:#64748b;">
          Global player registry
        </div>
      </div>
    </div>
    <div
      v-if="PLAYER_IDENTITY_V2 && authStore.isAdmin"
      class="d-flex justify-end pb-4"
    >
      <v-btn
        color="warning"
        variant="flat"
        data-testid="players-page-merge-link"
        @click="openMergeWorkspace"
      >
        Merge Players
      </v-btn>
    </div>
    <!-- Stats bar -->
    <div
      style="background:#1E293B;border-radius:10px 10px 0 0;display:grid;grid-template-columns:repeat(3,1fr);"
    >
      <div style="padding:12px;text-align:center;border-right:1px solid #334155;">
        <div style="font-size:22px;font-weight:800;color:#F59E0B;">
          {{ playersStore.players.length }}
        </div>
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#64748b;">
          Total
        </div>
      </div>
      <div style="padding:12px;text-align:center;border-right:1px solid #334155;">
        <div style="font-size:22px;font-weight:800;color:#F59E0B;">
          {{ playersStore.players.filter(p => p.isActive).length }}
        </div>
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#64748b;">
          Active
        </div>
      </div>
      <div style="padding:12px;text-align:center;">
        <div style="font-size:22px;font-weight:800;color:#F59E0B;">
          {{ playersStore.players.filter(p => p.isVerified).length }}
        </div>
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#64748b;">
          Verified
        </div>
      </div>
    </div>
  </div>

  <v-container class="pa-4">
    <v-text-field
      v-model="search"
      prepend-inner-icon="mdi-magnify"
      placeholder="Search by name or email..."
      clearable
      class="mb-4"
    />

    <v-progress-circular
      v-if="loading"
      indeterminate
      color="primary"
      class="d-block mx-auto my-8"
    />

    <div
      v-else-if="filteredPlayers.length === 0"
      class="text-center py-8 text-medium-emphasis"
    >
      No players found.
    </div>

    <template v-else>
      <div
        v-for="player in filteredPlayers"
        :key="player.id"
        data-testid="player-list-card"
        role="link"
        tabindex="0"
        :aria-label="`Open profile of ${player.firstName} ${player.lastName}`"
        style="background:white;border-left:3px solid #1D4ED8;border-radius:0 8px 8px 0;
               padding:12px 16px;margin-bottom:8px;display:flex;align-items:center;
               justify-content:space-between;box-shadow:0 1px 3px rgba(0,0,0,0.05);cursor:pointer;"
        @click="openProfile(player.id)"
        @keydown.enter="openProfile(player.id)"
      >
        <div class="d-flex align-center ga-3">
          <div
            style="width:36px;height:36px;border-radius:8px;background:linear-gradient(135deg,#1D4ED8,#D97706);
                   display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;"
          >
            {{ player.firstName.charAt(0) }}{{ player.lastName.charAt(0) }}
          </div>
          <div>
            <div style="font-size:14px;font-weight:600;color:#0F172A;">
              {{ player.firstName }} {{ player.lastName }}
              <v-icon
                v-if="player.isVerified"
                size="14"
                color="success"
                class="ml-1"
              >
                mdi-check-circle
              </v-icon>
              <v-chip
                v-if="getPlayerStatusLabel(player)"
                size="x-small"
                color="warning"
                variant="tonal"
                class="ml-2"
              >
                {{ getPlayerStatusLabel(player) }}
              </v-chip>
            </div>
            <div style="font-size:12px;color:#64748b;">
              {{ player.email }}
            </div>
            <div
              v-if="player.skillLevel"
              style="font-size:11px;color:#64748b;"
            >
              Skill level {{ player.skillLevel }}
            </div>
            <div
              v-if="player.identityStatus === 'merged' && player.mergedIntoPlayerId"
              style="font-size:11px;color:#b45309;"
            >
              Merged into: {{ player.mergedIntoPlayerId }}
            </div>
          </div>
        </div>
        <div class="d-flex align-center ga-2">
          <div
            v-if="player.stats?.overall"
            class="text-right"
          >
            <div style="font-size:13px;font-weight:700;color:#0F172A;">
              {{ winRate(player) }}
            </div>
            <div style="font-size:10px;color:#64748b;">
              win rate
            </div>
          </div>
          <v-icon
            color="grey-lighten-1"
            size="18"
          >
            mdi-chevron-right
          </v-icon>
        </div>
      </div>
    </template>
  </v-container>
</template>

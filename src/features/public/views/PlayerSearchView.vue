<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { usePlayersStore } from '@/stores/players';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import type { GlobalPlayer } from '@/types';

const playersStore = usePlayersStore();
const search = ref<string | null>('');

const { execute, loading } = useAsyncOperation();
const router = useRouter();

/** The public search needs two letters (GET /public/players). */
const MIN_QUERY_LENGTH = 2;
const query = computed(() => (search.value ?? '').trim());

// Everyone, signed in or not, searches the players of public tournaments by name (#297).
let searchTimer: ReturnType<typeof setTimeout> | null = null;
watch(search, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    void execute(() => playersStore.fetchPlayers(query.value || undefined, { publicOnly: true }));
  }, 300);
});

onUnmounted(() => {
  if (searchTimer) clearTimeout(searchTimer);
});

const goToProfile = (playerId: string): void => {
  router.push({ name: 'player-profile', params: { playerId } });
};

const filteredPlayers = computed((): GlobalPlayer[] => {
  const q = query.value.toLowerCase();
  if (!q) return playersStore.players;
  return playersStore.players.filter(
    (p) => `${p.firstName} ${p.lastName}`.toLowerCase().includes(q) || p.lastName.toLowerCase().includes(q)
  );
});

const initials = (p: GlobalPlayer) =>
  `${p.firstName.charAt(0)}${p.lastName.charAt(0)}`.toUpperCase();
</script>

<template>
  <!-- Dark header -->
  <div style="background:#0F172A;padding:24px 24px 8px;">
    <div class="d-flex align-center ga-3 mb-4">
      <div
        style="width:44px;height:44px;border-radius:10px;background:linear-gradient(135deg,#1D4ED8,#D97706);
               display:flex;align-items:center;justify-content:center;color:white;flex-shrink:0;"
      >
        <v-icon size="22">
          mdi-account-search
        </v-icon>
      </div>
      <div>
        <div style="font-size:18px;font-weight:800;color:white;">
          Find a Player
        </div>
        <div style="font-size:12px;color:#94a3b8;">
          Players of public tournaments
        </div>
      </div>
    </div>
  </div>

  <v-container class="pa-4">
    <v-text-field
      v-model="search"
      prepend-inner-icon="mdi-magnify"
      placeholder="Search by name"
      aria-label="Search for a player by name"
      clearable
      variant="outlined"
      class="mb-4"
    />

    <v-progress-circular
      v-if="loading"
      indeterminate
      color="primary"
      class="d-block mx-auto my-8"
    />

    <div
      v-else-if="filteredPlayers.length === 0 && query.length >= MIN_QUERY_LENGTH"
      class="text-center py-8 text-medium-emphasis"
      data-testid="player-search-no-match"
    >
      No player found for "{{ query }}". Check the spelling or try the surname only.
    </div>

    <div
      v-else-if="filteredPlayers.length === 0"
      class="text-center py-8 text-medium-emphasis"
      data-testid="player-search-prompt"
    >
      Search for a player by name.
    </div>

    <template v-else>
      <div
        v-for="player in filteredPlayers"
        :key="player.id"
        role="link"
        tabindex="0"
        :aria-label="`View profile of ${player.firstName} ${player.lastName}`"
        style="background:white;border:1px solid #e2e8f0;border-radius:8px;
               padding:12px 16px;margin-bottom:8px;display:flex;align-items:center;
               justify-content:space-between;box-shadow:0 1px 3px rgba(0,0,0,0.05);
               cursor:pointer;transition:box-shadow .15s;"
        @click="goToProfile(player.id)"
        @keydown.enter="goToProfile(player.id)"
        @mouseenter="($event.currentTarget as HTMLElement).style.boxShadow='0 4px 12px rgba(29,78,216,.15)'"
        @mouseleave="($event.currentTarget as HTMLElement).style.boxShadow='0 1px 3px rgba(0,0,0,.05)'"
      >
        <div class="d-flex align-center ga-3">
          <div
            style="width:36px;height:36px;border-radius:8px;background:linear-gradient(135deg,#1D4ED8,#D97706);
                   display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:white;flex-shrink:0;"
          >
            {{ initials(player) }}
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
            </div>
            <div style="font-size:12px;color:#64748b;">
              {{ player.skillLevel ? `Skill: ${player.skillLevel}` : 'Player' }}
            </div>
          </div>
        </div>
        <v-chip
          size="small"
          :color="player.isActive ? 'success' : 'default'"
          label
        >
          {{ player.isActive ? 'Active' : 'Inactive' }}
        </v-chip>
      </div>
    </template>
  </v-container>
</template>

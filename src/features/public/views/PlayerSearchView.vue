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
  <header
    class="player-search__header"
    data-cm-surface="dark"
  >
    <div class="player-search__mark">
      <v-icon size="22">
        mdi-account-search
      </v-icon>
    </div>
    <div>
      <h1 class="player-search__title">
        Find a Player
      </h1>
      <p class="player-search__sub">
        Players of public tournaments
      </p>
    </div>
  </header>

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
        class="player-search__row"
        @click="goToProfile(player.id)"
        @keydown.enter="goToProfile(player.id)"
      >
        <div class="d-flex align-center ga-3">
          <div class="player-search__initials">
            {{ initials(player) }}
          </div>
          <div>
            <div class="player-search__name">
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
            <div class="player-search__meta">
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

<style scoped>
.player-search__header {
  display: flex;
  align-items: center;
  gap: var(--cm-space-3);
  padding: var(--cm-space-5) var(--cm-space-5) var(--cm-space-4);
  background: var(--cm-bg);
  color: var(--cm-ink);
}

.player-search__mark,
.player-search__initials {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  border-radius: var(--cm-radius-control);
  background: var(--cm-primary);
  color: var(--cm-on-primary);
  font-weight: 700;
}

.player-search__mark {
  width: 44px;
  height: 44px;
}

.player-search__initials {
  width: 36px;
  height: 36px;
  font-size: var(--cm-text-meta);
}

.player-search__title {
  margin: 0;
  font-family: var(--cm-font-display);
  font-size: var(--cm-text-title);
  font-weight: 800;
  line-height: var(--cm-text-title-lh);
}

.player-search__sub {
  margin: 0;
  font-size: var(--cm-text-meta);
  color: var(--cm-muted);
}

.player-search__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--cm-space-2);
  padding: var(--cm-space-3) var(--cm-space-4);
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
  cursor: pointer;
  transition: border-color 150ms ease;
}

.player-search__row:hover,
.player-search__row:focus-visible {
  border-color: var(--cm-muted);
}

.player-search__name {
  font-size: var(--cm-text-ui);
  font-weight: 600;
  color: var(--cm-ink);
}

.player-search__meta {
  font-size: var(--cm-text-meta);
  color: var(--cm-muted);
}
</style>

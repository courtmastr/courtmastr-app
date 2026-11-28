<template>
  <!-- Phones (#303): a 44px search button that opens the field full width, never an empty outlined box. -->
  <div
    v-if="collapsed"
    class="global-search global-search--collapsed d-flex justify-end"
  >
    <v-btn
      icon="mdi-magnify"
      size="44"
      variant="text"
      aria-label="Search"
      data-testid="global-search-open"
      @click="openSearch"
    />
  </div>
  <div
    v-else
    ref="containerRef"
    class="global-search pa-4"
    :class="{ 'global-search--expanded': isPhone }"
  >
    <v-autocomplete
      v-model="selectedItem"
      v-model:search="searchTerm"
      :items="searchResults"
      item-title="title"
      item-value="path"
      placeholder="Search tournaments, pages..."
      label="Global Search"
      prepend-inner-icon="mdi-magnify"
      variant="outlined"
      density="compact"
      hide-details
      auto-select-first
      :autofocus="isPhone"
      :filter="() => true"
      :menu-props="{ maxHeight: 400 }"
      name="courtmaster-global-search"
      autocomplete="off"
      @update:model-value="navigateToItem"
      @keyup.enter="performSearch"
      @keydown.esc="closeSearch"
    >
      <template #item="{ props, item }">
        <v-list-item v-bind="props">
          <template #prepend>
            <v-icon :icon="item.raw.icon" />
          </template>
          <v-list-item-title>{{ item.raw.title }}</v-list-item-title>
          <v-list-item-subtitle>{{ item.raw.subtitle }}</v-list-item-subtitle>
        </v-list-item>
      </template>
    </v-autocomplete>
    <v-btn
      v-if="isPhone"
      icon="mdi-close"
      size="44"
      variant="text"
      aria-label="Close search"
      class="ml-1"
      @click="closeSearch"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { useDisplay } from 'vuetify';
import { TOURNAMENT_STATUS_LABELS } from '@/types';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useTournamentStore } from '@/stores/tournaments';
import { NAVIGATION_ICONS } from '@/constants/navigationIcons';

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();
const tournamentStore = useTournamentStore();

const containerRef = ref<HTMLElement | null>(null);
const selectedItem = ref<string | null>(null);
const searchTerm = ref('');

const { xs } = useDisplay();
const isPhone = computed(() => xs.value);
const expanded = ref(false);
const collapsed = computed(() => isPhone.value && !expanded.value);

// Vuetify renders role="combobox" on both the v-field wrapper div AND the inner input,
// creating nested comboboxes which is invalid ARIA. Remove the outer one so only
// the actual <input role="combobox"> remains, and label the dropdown toggle button.
const patchFieldAria = async (): Promise<void> => {
  await nextTick();
  const el = containerRef.value;
  if (!el) return;
  const vField = el.querySelector('.v-field');
  if (vField) {
    vField.removeAttribute('role');
    vField.removeAttribute('aria-expanded');
    vField.removeAttribute('aria-haspopup');
    vField.removeAttribute('aria-owns');
  }
  const toggleBtn = el.querySelector('.v-field__append-inner button');
  if (toggleBtn && !toggleBtn.getAttribute('aria-label')) {
    toggleBtn.setAttribute('aria-label', 'Show search suggestions');
  }
};

onMounted(patchFieldAria);

const openSearch = (): void => {
  expanded.value = true;
  void patchFieldAria();
};

const closeSearch = (): void => {
  expanded.value = false;
  searchTerm.value = '';
};

interface SearchResult {
  title: string;
  subtitle: string;
  path: string;
  icon: string;
}

const currentTournamentId = computed(() => {
  const routeTournamentId = route.params.tournamentId as string | undefined;
  return routeTournamentId || tournamentStore.currentTournament?.id || null;
});

const searchResults = computed((): SearchResult[] => {
  const query = searchTerm.value.trim().toLowerCase();
  const resultsMap = new Map<string, SearchResult>();

  const addResult = (item: SearchResult): void => {
    if (resultsMap.has(item.path)) return;

    if (!query) {
      resultsMap.set(item.path, item);
      return;
    }

    const titleMatch = item.title.toLowerCase().includes(query);
    const subtitleMatch = item.subtitle.toLowerCase().includes(query);
    if (titleMatch || subtitleMatch) {
      resultsMap.set(item.path, item);
    }
  };

  if (Array.isArray(tournamentStore.tournaments)) {
    tournamentStore.tournaments.forEach((tournament) => {
      if (!tournament?.id || !tournament.name) return;
      addResult({
        title: tournament.name,
        subtitle: `Tournament • ${TOURNAMENT_STATUS_LABELS[tournament.status]}`,
        path: `/tournaments/${tournament.id}`,
        icon: NAVIGATION_ICONS.dashboard,
      });
    });
  }

  addResult({
    title: 'All Tournaments',
    subtitle: 'View and manage tournaments',
    path: '/tournaments',
    icon: NAVIGATION_ICONS.tournaments,
  });

  if (authStore.isOrganizer) {
    addResult({
      title: 'Create Tournament',
      subtitle: 'Start a new tournament',
      path: '/tournaments/create',
      icon: NAVIGATION_ICONS.createTournament,
    });
  }

  if (currentTournamentId.value) {
    const tournamentId = currentTournamentId.value;

    addResult({
      title: 'Tournament Leaderboard',
      subtitle: 'View standings and tiebreakers',
      path: `/tournaments/${tournamentId}/leaderboard`,
      icon: NAVIGATION_ICONS.leaderboard,
    });

    if (authStore.isOrganizer) {
      addResult({
        title: 'Match Control',
        subtitle: 'Queue, courts, and live operations',
        path: `/tournaments/${tournamentId}/match-control`,
        icon: NAVIGATION_ICONS.matchControl,
      });

      addResult({
        title: 'Manage Registrations',
        subtitle: 'Approve and manage participants',
        path: `/tournaments/${tournamentId}/registrations`,
        icon: NAVIGATION_ICONS.registrations,
      });
    }

    if (authStore.isScorekeeper) {
      addResult({
        title: 'Score Matches',
        subtitle: 'Open active and ready matches',
        path: `/tournaments/${tournamentId}/matches`,
        icon: NAVIGATION_ICONS.scoreEntry,
      });
    }
  }

  return Array.from(resultsMap.values()).slice(0, 25);
});

function navigateToItem(path: string | null) {
  if (path) {
    router.push(path);
    selectedItem.value = null;
    searchTerm.value = '';
    expanded.value = false;
  }
}

function performSearch() {
  if (searchResults.value.length > 0) {
    navigateToItem(searchResults.value[0].path);
  }
}
</script>

<style scoped>
.global-search {
  padding: 16px;
}

.global-search--collapsed {
  padding: 0;
}

/* Phone: the open field covers the app bar, full width with 8px gutters. */
.global-search--expanded {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 1010;
  display: flex;
  align-items: center;
  margin: 0 !important;
  padding: 8px !important;
  background: rgb(var(--v-theme-surface));
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.12);
}

.global-search--expanded :deep(.v-autocomplete) {
  flex: 1 1 auto;
}
</style>

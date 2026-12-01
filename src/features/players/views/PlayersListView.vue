<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { PLAYER_IDENTITY_V2 } from '@/config/featureFlags';
import { usePlayersStore } from '@/stores/players';
import { useOrganizationsStore } from '@/stores/organizations';
import { useAuthStore } from '@/stores/auth';
import { useSuperAdminStore } from '@/stores/superAdmin';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import PageHeader from '@/components/common/PageHeader.vue';
import type { GlobalPlayer } from '@/types';

const router = useRouter();
const playersStore = usePlayersStore();
const orgStore = useOrganizationsStore();
const authStore = useAuthStore();
const superAdminStore = useSuperAdminStore();

const search = ref('');
/** Platform admins only (T-32): every club's roster, or one club. */
const ALL_CLUBS = 'all';
const clubFilter = ref<string>(ALL_CLUBS);
const clubOptions = computed(() => [
  { title: 'All clubs', value: ALL_CLUBS },
  ...superAdminStore.allOrgs.map((o) => ({ title: o.name, value: o.id })),
]);
const orgNames = computed(() => new Map(superAdminStore.allOrgs.map((o) => [o.id, o.name])));
const clubOf = (playerId: string): string =>
  (playersStore.playerOrgIds[playerId] ?? []).map((id) => orgNames.value.get(id)).filter(Boolean).join(', ');

const { execute, loading } = useAsyncOperation();

function load() {
  return execute(async () => {
    if (authStore.isSuperAdmin) {
      if (superAdminStore.allOrgs.length === 0) await superAdminStore.fetchAllOrgs();
      await playersStore.fetchPlayersOfOrgs(superAdminStore.allOrgs.map((o) => o.id));
      return;
    }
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
  const inClub = clubFilter.value === ALL_CLUBS
    ? playersStore.players
    : playersStore.players.filter((p) => (playersStore.playerOrgIds[p.id] ?? []).includes(clubFilter.value));
  if (!q) return inClub;
  return inClub.filter(
    (p) =>
      p.firstName.toLowerCase().includes(q) ||
      p.lastName.toLowerCase().includes(q) ||
      (p.email ?? '').toLowerCase().includes(q)
  );
});

const winRate = (p: GlobalPlayer): string => {
  const { wins, losses } = p.stats?.overall ?? { wins: 0, losses: 0 };
  const total = wins + losses;
  if (total === 0) return 'No matches';
  return `${Math.round((wins / total) * 100)}% win rate`;
};

const nameKey = (p: GlobalPlayer): string => `${p.firstName} ${p.lastName}`.trim().toLowerCase().replace(/\s+/g, ' ');

/** Players (not merged away) who share a full name with someone else in the list: staff need a second line to tell them apart. */
const sharedNames = computed((): Set<string> => {
  const counts = new Map<string, number>();
  for (const p of playersStore.players) {
    if (p.identityStatus === 'merged') continue;
    counts.set(nameKey(p), (counts.get(nameKey(p)) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
});
const possibleDuplicates = computed((): number =>
  playersStore.players.filter((p) => p.identityStatus !== 'merged' && sharedNames.value.has(nameKey(p))).length);
const canMerge = computed((): boolean => PLAYER_IDENTITY_V2 && authStore.isAdmin);
const isSharedName = (p: GlobalPlayer): boolean => p.identityStatus !== 'merged' && sharedNames.value.has(nameKey(p));
const tellApart = (p: GlobalPlayer): string => p.email || clubOf(p.id) || p.phone || p.id;
/** The tell-apart line, unless it only repeats the club line a platform admin already sees (#303). */
const tellApartLine = (p: GlobalPlayer): string => {
  const line = tellApart(p);
  return authStore.isSuperAdmin && line === clubOf(p.id) ? '' : line;
};

const summary = computed((): string => {
  const all = playersStore.players;
  return `${all.length} players, ${all.filter((p) => p.isActive).length} active, ${all.filter((p) => p.isVerified).length} verified`;
});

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
  <v-container class="players-directory pa-4">
    <PageHeader
      title="Players"
      :subtitle="summary"
      title-test-id="players-page-title"
    >
      <template #actions>
        <v-btn
          v-if="canMerge"
          color="primary"
          data-testid="players-page-merge-link"
          @click="openMergeWorkspace"
        >
          Merge players
        </v-btn>
      </template>
    </PageHeader>

    <div class="d-flex flex-wrap align-center ga-3 mb-4">
      <v-text-field
        v-model="search"
        prepend-inner-icon="mdi-magnify"
        label="Search players"
        placeholder="Search by name or email..."
        clearable
        hide-details
        class="players-search"
      />
      <v-select
        v-if="authStore.isSuperAdmin"
        v-model="clubFilter"
        :items="clubOptions"
        label="Club"
        hide-details
        class="players-club-filter"
        data-testid="players-club-filter"
      />
      <v-chip
        v-if="canMerge && possibleDuplicates > 0"
        color="warning"
        size="default"
        prepend-icon="mdi-account-multiple-outline"
        data-testid="players-duplicates-chip"
        @click="openMergeWorkspace"
      >
        Possible duplicates ({{ possibleDuplicates }})
      </v-chip>
    </div>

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

    <v-card v-else>
      <v-table
        density="comfortable"
        hover
        class="players-table"
      >
        <thead>
          <tr>
            <th>Name</th>
            <th class="text-right">
              Entries
            </th>
            <th class="players-col-contact">
              Contact
            </th>
            <th>Status</th>
            <th class="text-right players-col-record">
              Record
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="player in filteredPlayers"
            :key="player.id"
            data-testid="player-list-card"
            role="link"
            tabindex="0"
            class="players-row"
            :aria-label="`Open profile of ${player.firstName} ${player.lastName}`"
            @click="openProfile(player.id)"
            @keydown.enter="openProfile(player.id)"
          >
            <td>
              <div class="font-weight-medium">
                {{ player.firstName }} {{ player.lastName }}
                <v-icon
                  v-if="player.isVerified"
                  size="14"
                  color="success"
                  class="ml-1"
                  aria-label="Verified"
                >
                  mdi-check-circle
                </v-icon>
              </div>
              <div
                v-if="isSharedName(player) && tellApartLine(player)"
                class="text-caption text-medium-emphasis"
                data-testid="player-tell-apart"
              >
                {{ tellApartLine(player) }}
              </div>
              <div
                v-if="authStore.isSuperAdmin && clubOf(player.id)"
                data-testid="player-club"
                class="text-caption text-medium-emphasis"
              >
                {{ clubOf(player.id) }}
              </div>
              <div
                v-if="player.skillLevel"
                class="text-caption text-medium-emphasis"
              >
                Skill level {{ player.skillLevel }}
              </div>
            </td>
            <td class="text-right">
              {{ player.stats?.overall?.tournamentsPlayed ?? 0 }}
            </td>
            <td class="players-col-contact">
              <div>{{ player.email }}</div>
              <div
                v-if="player.phone"
                class="text-caption text-medium-emphasis"
              >
                {{ player.phone }}
              </div>
            </td>
            <td>
              <v-chip
                :color="getPlayerStatusLabel(player) ? 'warning' : 'success'"
              >
                {{ getPlayerStatusLabel(player) ?? 'Active' }}
              </v-chip>
              <div
                v-if="player.identityStatus === 'merged' && player.mergedIntoPlayerId"
                class="text-caption text-medium-emphasis"
              >
                Merged into: {{ player.mergedIntoPlayerId }}
              </div>
            </td>
            <td class="text-right players-col-record">
              {{ winRate(player) }}
            </td>
          </tr>
        </tbody>
      </v-table>
    </v-card>
  </v-container>
</template>

<style scoped>
.players-search {
  flex: 1 1 280px;
}

.players-club-filter {
  flex: 0 1 240px;
}

.players-directory {
  max-width: 1200px;
}

.players-row {
  cursor: pointer;
}

/* Phones: name and status carry the row; contact and record stay on the profile. */
@media (max-width: 599.98px) {
  .players-col-contact,
  .players-col-record {
    display: none;
  }
}
</style>

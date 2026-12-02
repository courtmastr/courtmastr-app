<script setup lang="ts">
import { onMounted, onUnmounted, computed } from 'vue';
import { useRouter } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import { useAuthStore } from '@/stores/auth';
import { useSuperAdminStore } from '@/stores/superAdmin';
import TournamentBrandMark from '@/components/common/TournamentBrandMark.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import { TOURNAMENT_STATUS_LABELS, FORMAT_LABELS } from '@/types';
import { NAVIGATION_ICONS } from '@/constants/navigationIcons';
import { sportLabel } from '@/constants/statusLabels';
import { formatShortDate } from '@/utils/dateTime';

const router = useRouter();
const tournamentStore = useTournamentStore();
const authStore = useAuthStore();
const superAdminStore = useSuperAdminStore();

const tournaments = computed(() => tournamentStore.tournaments);
const loading = computed(() => tournamentStore.loading);
const isAdmin = computed(() => authStore.isAdmin);

// T-32: a platform admin sees every club's tournaments, so each card names its club.
const orgNames = computed(() => new Map(superAdminStore.allOrgs.map((o) => [o.id, o.name])));
const clubName = (orgId: string | undefined): string | null =>
  authStore.isSuperAdmin && orgId ? orgNames.value.get(orgId) ?? null : null;

onMounted(() => {
  tournamentStore.clearCurrentTournament();
  tournamentStore.subscribeTournaments();
  if (authStore.isSuperAdmin && superAdminStore.allOrgs.length === 0) {
    void superAdminStore.fetchAllOrgs().catch((err: unknown) => console.error('Error loading clubs for the tournament list:', err));
  }
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
});

function getStatusColor(status: string): string {
  const colors: Record<string, string> = {
    draft: 'tournament-draft',
    registration: 'info',
    active: 'success',
    completed: 'tournament-completed',
    cancelled: 'error',
  };
  return colors[status] || 'tournament-draft';
}

function getStatusIcon(status: string): string {
  const icons: Record<string, string> = {
    draft: 'mdi-pencil',
    registration: 'mdi-account-plus',
    active: 'mdi-play-circle',
    completed: 'mdi-check-circle',
    cancelled: 'mdi-cancel',
  };
  return icons[status] || 'mdi-help-circle';
}

function formatDate(date: Date): string {
  return formatShortDate(date);
}

</script>

<template>
  <v-container>
    <!-- Header -->
    <v-row class="mb-4">
      <v-col>
        <div class="d-flex align-center justify-space-between flex-wrap ga-3">
          <div>
            <h1 class="text-h4 font-weight-bold d-flex align-center ga-2">
              <v-icon
                :icon="NAVIGATION_ICONS.tournaments"
                size="26"
                color="primary"
              />
              Tournaments
            </h1>
            <p class="text-body-2 text-medium-emphasis">
              Manage and view tournaments
            </p>
          </div>
          <div
            v-if="isAdmin"
            class="d-flex flex-wrap ga-2"
          >
            <v-btn
              variant="outlined"
              prepend-icon="mdi-account-group"
              data-testid="tournament-list-new-league"
              @click="router.push('/leagues/create')"
            >
              New League
            </v-btn>
            <v-btn
              color="primary"
              prepend-icon="mdi-plus"
              @click="router.push('/tournaments/create')"
            >
              Create Tournament
            </v-btn>
          </div>
        </div>
      </v-col>
    </v-row>

    <!-- Loading State -->
    <v-row v-if="loading && tournaments.length === 0">
      <v-col
        v-for="i in 3"
        :key="i"
        cols="12"
        md="6"
        lg="4"
      >
        <v-skeleton-loader type="card" />
      </v-col>
    </v-row>

    <!-- Empty State -->
    <v-row v-else-if="tournaments.length === 0">
      <v-col cols="12">
        <EmptyState
          icon="mdi-trophy-outline"
          :title="isAdmin ? 'No tournaments yet' : 'You are not running any tournaments'"
          :message="isAdmin ? 'Create your first tournament to get started.' : 'Looking for your matches? Open your player dashboard.'"
          :action="isAdmin
            ? { label: 'Create Tournament', handler: () => router.push('/tournaments/create') }
            : { label: 'My dashboard', handler: () => router.push('/dashboard') }"
        />
      </v-col>
    </v-row>

    <!-- Tournament Cards -->
    <v-row v-else>
      <v-col
        v-for="tournament in tournaments"
        :key="tournament.id"
        cols="12"
        sm="6"
        lg="4"
      >
        <v-card
          :to="`/tournaments/${tournament.id}`"
          class="tournament-card"
        >
          <v-card-item>
            <template #prepend>
              <TournamentBrandMark
                :tournament-name="tournament.name"
                :logo-url="tournament.tournamentLogo?.url ?? null"
                :width="48"
                :height="48"
              />
            </template>

            <v-card-title
              class="mb-1 tournament-card__title"
              :title="tournament.name"
            >
              {{ tournament.name }}
            </v-card-title>
            <div
              v-if="clubName(tournament.orgId)"
              class="text-body-2 text-medium-emphasis mb-1"
            >
              {{ clubName(tournament.orgId) }}
            </div>
            <v-card-subtitle style="white-space: normal; height: auto;">
              {{ formatDate(tournament.startDate) }}
              <span v-if="tournament.location"> - {{ tournament.location }}</span>
            </v-card-subtitle>

            <template #append>
              <v-chip
                :color="getStatusColor(tournament.status)"
                size="small"
              >
                <v-icon
                  start
                  size="small"
                >
                  {{ getStatusIcon(tournament.status) }}
                </v-icon>
                {{ TOURNAMENT_STATUS_LABELS[tournament.status] }}
              </v-chip>
            </template>
          </v-card-item>

          <v-card-text v-if="tournament.description">
            <p
              class="text-body-2 text-truncate"
              style="white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical;"
            >
              {{ tournament.description }}
            </p>
          </v-card-text>

          <v-divider />

          <v-card-actions>
            <v-chip
              v-if="tournament.sport"
              size="small"
              variant="outlined"
            >
              <v-icon
                start
                size="small"
              >
                mdi-badminton
              </v-icon>
              {{ sportLabel(tournament.sport) }}
            </v-chip>
            <v-chip
              v-if="tournament.format"
              size="small"
              variant="outlined"
              class="ml-2"
            >
              <v-icon
                start
                size="small"
              >
                {{ tournament.kind === 'league' ? 'mdi-account-group' : 'mdi-tournament' }}
              </v-icon>
              {{ tournament.kind === 'league' ? 'League' : FORMAT_LABELS[tournament.format] }}
            </v-chip>
            <v-spacer />
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<style scoped>
.tournament-card {
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease, border-color 0.2s ease;
}

.tournament-card__title {
  white-space: normal;
  line-height: 1.25;
  height: auto;
  min-height: 32px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.tournament-card:hover {
  transform: translateY(-4px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}
</style>

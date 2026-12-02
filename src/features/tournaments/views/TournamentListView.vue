<script setup lang="ts">
import { onMounted, onUnmounted, computed } from 'vue';
import { useRouter } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import { useAuthStore } from '@/stores/auth';
import { useSuperAdminStore } from '@/stores/superAdmin';
import TournamentBrandMark from '@/components/common/TournamentBrandMark.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import type { Tone } from '@/components/common/tones';
import { TOURNAMENT_STATUS_LABELS, FORMAT_LABELS, type Tournament, type TournamentStatus } from '@/types';
import { sportLabel } from '@/constants/statusLabels';
import { formatMatchDay } from '@/utils/dateTime';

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

const STATUS_TONE: Record<TournamentStatus, Tone> = {
  draft: 'neutral',
  registration: 'ready',
  active: 'live',
  completed: 'neutral',
  cancelled: 'problem',
};

const NEXT_STEP: Record<TournamentStatus, string> = {
  draft: 'Set up categories',
  registration: 'Review registrations',
  active: 'Open match control',
  completed: 'View results',
  cancelled: 'View details',
};

/** "Thu 3 Dec", or "Thu 3 Dec – Sat 5 Dec" when the tournament spans days. */
const dateRange = (t: Tournament): string => {
  const start = formatMatchDay(t.startDate);
  const end = t.endDate ? formatMatchDay(t.endDate) : '';
  return end && end !== start ? `${start} – ${end}` : start;
};

const kindLabel = (t: Tournament): string | null =>
  t.kind === 'league' ? 'League' : t.format ? FORMAT_LABELS[t.format] : null;

</script>

<template>
  <v-container class="tournament-list">
    <PageHeader
      title="Tournaments"
      subtitle="Every tournament and league your club runs"
      :primary-action="isAdmin ? { label: 'Create tournament', icon: 'mdi-plus', handler: () => router.push('/tournaments/create') } : undefined"
    >
      <template
        v-if="isAdmin"
        #actions
      >
        <v-btn
          variant="outlined"
          prepend-icon="mdi-account-group"
          data-testid="tournament-list-new-league"
          @click="router.push('/leagues/create')"
        >
          New league
        </v-btn>
      </template>
    </PageHeader>

    <!-- Loading State -->
    <div
      v-if="loading && tournaments.length === 0"
      class="t-rows"
    >
      <v-skeleton-loader
        v-for="i in 3"
        :key="i"
        type="list-item-two-line"
      />
    </div>

    <!-- Empty State -->
    <EmptyState
      v-else-if="tournaments.length === 0"
      icon="mdi-trophy-outline"
      :title="isAdmin ? 'No tournaments yet' : 'You are not running any tournaments'"
      :message="isAdmin ? 'Create your first tournament to get started.' : 'Looking for your matches? Open your player dashboard.'"
      :action="isAdmin
        ? { label: 'Create Tournament', handler: () => router.push('/tournaments/create') }
        : { label: 'My dashboard', handler: () => router.push('/dashboard') }"
    />

    <!-- Tournament Rows -->
    <div
      v-else
      class="t-rows"
      role="list"
      aria-label="Tournaments"
    >
      <v-card
        v-for="tournament in tournaments"
        :key="tournament.id"
        :to="`/tournaments/${tournament.id}`"
        variant="flat"
        rounded="0"
        class="tournament-card t-row"
        role="listitem"
      >
        <TournamentBrandMark
          class="t-row__mark"
          :tournament-name="tournament.name"
          :logo-url="tournament.tournamentLogo?.url ?? null"
          :width="40"
          :height="40"
        />
        <div class="t-row__main">
          <div class="t-row__name">
            {{ tournament.name }}
          </div>
          <div class="t-row__meta">
            <span>{{ dateRange(tournament) }}</span>
            <template v-if="tournament.location">
              <span aria-hidden="true">·</span><span>{{ tournament.location }}</span>
            </template>
            <template v-if="kindLabel(tournament)">
              <span aria-hidden="true">·</span><span>{{ kindLabel(tournament) }}</span>
            </template>
            <template v-if="tournament.sport">
              <span aria-hidden="true">·</span><span>{{ sportLabel(tournament.sport) }}</span>
            </template>
            <template v-if="clubName(tournament.orgId)">
              <span aria-hidden="true">·</span><span>{{ clubName(tournament.orgId) }}</span>
            </template>
          </div>
        </div>
        <StatusChip
          class="t-row__status"
          :tone="STATUS_TONE[tournament.status]"
          :label="TOURNAMENT_STATUS_LABELS[tournament.status]"
          :dot="tournament.status === 'active'"
          :pulse="tournament.status === 'active'"
        />
        <span class="t-row__next">
          {{ NEXT_STEP[tournament.status] }}
          <v-icon
            icon="mdi-chevron-right"
            size="18"
            aria-hidden="true"
          />
        </span>
      </v-card>
    </div>
  </v-container>
</template>

<style scoped>
.t-rows {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
  overflow: hidden;
}

.t-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  column-gap: var(--cm-space-4);
  padding: var(--cm-space-3) var(--cm-space-4);
  border: 0;
  background: var(--cm-surface);
  color: var(--cm-ink);
}

.t-row + .t-row {
  border-top: 1px solid var(--cm-line);
}

.t-row__main {
  min-width: 0;
}

.t-row__name {
  font-size: var(--cm-text-body);
  line-height: var(--cm-text-body-lh);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.t-row__meta {
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--cm-space-2);
  color: var(--cm-muted);
  font-size: var(--cm-text-ui);
  line-height: var(--cm-text-ui-lh);
}

.t-row__next {
  display: inline-flex;
  align-items: center;
  color: var(--cm-muted);
  font-size: var(--cm-text-ui);
  font-weight: 600;
  white-space: nowrap;
}

@media (max-width: 599px) {
  .t-row {
    grid-template-columns: auto minmax(0, 1fr) auto;
    row-gap: var(--cm-space-2);
  }

  .t-row__status {
    grid-column: 2;
    grid-row: 2;
    justify-self: start;
  }

  .t-row__next {
    grid-column: 3;
    grid-row: 1 / span 2;
  }

  .t-row__next {
    font-size: 0;
  }
}
</style>

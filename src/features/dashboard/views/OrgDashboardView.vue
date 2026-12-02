<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useDashboardStore } from '@/stores/dashboard';
import { useTournamentStore } from '@/stores/tournaments';
import { useAuthStore } from '@/stores/auth';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import { useMyRegistrations } from '@/composables/useMyRegistrations';
import { useOpenTournaments } from '@/composables/useOpenTournaments';
import { registrationStatusLabel, tournamentStatusLabel } from '@/constants/statusLabels';
import { formatMatchDay, formatMatchTime, localDayKey } from '@/utils/dateTime';
import type { Tournament } from '@/types';

const router = useRouter();
const dashboardStore = useDashboardStore();
const tournamentStore = useTournamentStore();
const authStore = useAuthStore();
const myRegistrations = useMyRegistrations();
const openTournaments = useOpenTournaments();

const { execute, loading } = useAsyncOperation();

/** No org or tournament membership: a player (#248). Players see their entries, never organizer actions. */
const isPlayerOnly = computed(() => !authStore.isSuperAdmin && !authStore.isScorekeeper);

function load() {
  return execute(async () => {
    if (isPlayerOnly.value) {
      await Promise.all([myRegistrations.load(), openTournaments.load()]);
      return;
    }
    await Promise.all([
      dashboardStore.refresh(),
      tournamentStore.fetchTournaments(),
    ]);
  });
}

/** Open tournaments the player has not entered yet (issue 261). */
const openToEnter = computed(() => {
  const entered = new Set(myRegistrations.items.value.map((t) => t.tournamentId));
  return openTournaments.items.value.filter((t) => !entered.has(t.id));
});

const formatOpenDates = (startIso: string, endIso: string): string => {
  const start = formatMatchDay(startIso);
  const end = formatMatchDay(endIso);
  return start === end ? start : `${start} – ${end}`;
};

interface ActivityDay {
  key: string;
  label: string;
  items: typeof dashboardStore.recentActivity;
}

/** Recent activity grouped by the viewer's calendar day, newest first: "Today", "Yesterday", then "Mon 30 Nov". */
const activityByDay = computed((): ActivityDay[] => {
  const now = new Date();
  const today = localDayKey(now);
  const yesterday = localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const days = new Map<string, ActivityDay>();
  const sorted = [...dashboardStore.recentActivity].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const item of sorted) {
    const key = localDayKey(item.createdAt);
    let day = days.get(key);
    if (!day) {
      const label = key === today ? 'Today' : key === yesterday ? 'Yesterday' : formatMatchDay(item.createdAt);
      day = { key, label, items: [] };
      days.set(key, day);
    }
    day.items.push(item);
  }
  return [...days.values()];
});

const activeTournaments = computed(() =>
  tournamentStore.tournaments.filter((t) => t.status === 'active')
);

const upcomingTournaments = computed(() =>
  tournamentStore.tournaments.filter((t) =>
    t.status === 'registration' || t.status === 'draft'
  )
);

interface TournamentAction {
  label: string;
  to: string;
}

/** The one action each role can use on a tournament (#248): organizers manage, volunteers go straight to their task. */
const actionFor = (t: Tournament): TournamentAction => {
  if (authStore.canManageTournament(t.id, t.orgId)) return { label: 'Manage', to: t.kind === 'league' ? `/tournaments/${t.id}/league` : `/tournaments/${t.id}` };
  const role = authStore.tournamentRole(t.id);
  if (role === 'scorekeeper') return { label: 'Score matches', to: `/tournaments/${t.id}/matches` };
  if (role === 'checkin') return { label: 'Check in players', to: `/tournaments/${t.id}/checkin` };
  return { label: 'View', to: `/tournaments/${t.id}/bracket` };
};

const greeting = computed((): string => {
  const name = authStore.currentUser?.displayName?.split(' ')[0] ?? 'there';
  const hour = new Date().getHours();
  if (hour < 12) return `Good morning, ${name}`;
  if (hour < 17) return `Good afternoon, ${name}`;
  return `Good evening, ${name}`;
});

/** A volunteer with one live tournament lands on their task (#248): the match list or check-in. */
const landVolunteer = async (): Promise<void> => {
  if (authStore.isOrganizer || authStore.isSuperAdmin || activeTournaments.value.length !== 1) return;
  const action = actionFor(activeTournaments.value[0]);
  if (action.label !== 'View') await router.replace(action.to);
};

onMounted(async () => {
  await load();
  await landVolunteer();
});
</script>

<template>
  <v-container class="org-dashboard pa-4">
    <h1 class="text-h5 font-weight-bold mb-3">
      {{ greeting }}
    </h1>

    <v-progress-circular
      v-if="loading"
      indeterminate
      color="primary"
      class="d-block mx-auto my-8"
    />

    <!-- Player: their entries -->
    <template v-else-if="isPlayerOnly">
      <div class="org-dashboard__section-title">
        My registrations
      </div>
      <v-card
        v-for="t in myRegistrations.items.value"
        :key="t.tournamentId"
        class="org-dashboard__row mb-2"
        elevation="0"
        data-testid="my-registration"
      >
        <div class="flex-grow-1 min-width-0">
          <div class="org-dashboard__row-title">
            {{ t.tournamentName }}
          </div>
          <div class="org-dashboard__row-meta">
            <span
              v-for="(e, i) in t.entries"
              :key="e.id"
            >{{ i > 0 ? ' · ' : '' }}{{ e.categoryName }} ({{ registrationStatusLabel(e.status) }})</span>
          </div>
        </div>
        <v-btn
          v-if="t.slug"
          :to="`/t/${t.slug}`"
          size="small"
          variant="tonal"
        >
          View
        </v-btn>
      </v-card>
      <div
        v-if="myRegistrations.items.value.length === 0"
        class="text-center py-8 text-medium-emphasis"
      >
        <v-icon
          size="48"
          class="mb-4"
        >
          mdi-calendar-blank-outline
        </v-icon>
        <p class="mb-0">
          You have no registrations yet. Use the registration link from your club or organizer to enter a tournament.
        </p>
      </div>

      <template v-if="openToEnter.length > 0">
        <div class="org-dashboard__section-title mt-6">
          Open for registration
        </div>
        <v-card
          v-for="t in openToEnter"
          :key="t.id"
          class="org-dashboard__row mb-2"
          elevation="0"
          data-testid="open-tournament"
        >
          <div class="flex-grow-1 min-width-0">
            <div class="org-dashboard__row-title">
              {{ t.name }}
            </div>
            <div class="org-dashboard__row-meta">
              {{ t.org.name }} · {{ formatOpenDates(t.startDate, t.endDate) }}<span v-if="t.location"> · {{ t.location }}</span>
            </div>
          </div>
          <v-btn
            :to="`/tournaments/${t.id}/register`"
            size="small"
            color="primary"
            variant="flat"
          >
            Register
          </v-btn>
        </v-card>
      </template>
    </template>

    <template v-else>
      <div class="d-flex flex-wrap ga-2 mb-5">
        <v-chip
          variant="outlined"
          size="small"
        >
          {{ activeTournaments.length }} live
        </v-chip>
        <v-chip
          variant="outlined"
          size="small"
        >
          {{ upcomingTournaments.length }} upcoming
        </v-chip>
        <v-chip
          v-if="authStore.isOrganizer"
          variant="outlined"
          size="small"
        >
          {{ dashboardStore.pendingRegistrationCount }} pending entries
        </v-chip>
        <v-chip
          v-if="authStore.isOrganizer"
          variant="outlined"
          size="small"
        >
          {{ dashboardStore.totalPlayerCount }} players
        </v-chip>
        <v-spacer />
        <v-btn
          v-if="authStore.isOrganizer"
          to="/leagues/create"
          size="small"
          variant="tonal"
          prepend-icon="mdi-account-group"
        >
          New league
        </v-btn>
      </div>

      <!-- Live tournaments -->
      <div
        v-if="activeTournaments.length > 0"
        class="mb-6"
      >
        <div class="org-dashboard__section-title">
          <span class="org-dashboard__live-dot" />
          Live now
        </div>
        <v-card
          v-for="t in activeTournaments"
          :key="t.id"
          class="org-dashboard__row mb-2"
          elevation="0"
        >
          <div class="flex-grow-1 min-width-0">
            <div class="org-dashboard__row-title">
              {{ t.name }}
            </div>
            <div class="org-dashboard__row-meta">
              {{ t.location ?? 'No location' }}
            </div>
          </div>
          <v-btn
            :to="actionFor(t).to"
            size="small"
            variant="tonal"
            color="success"
          >
            {{ actionFor(t).label }}
          </v-btn>
        </v-card>
      </div>

      <!-- Upcoming tournaments -->
      <div
        v-if="upcomingTournaments.length > 0"
        class="mb-6"
      >
        <div class="org-dashboard__section-title">
          Upcoming
        </div>
        <v-card
          v-for="t in upcomingTournaments"
          :key="t.id"
          class="org-dashboard__row mb-2"
          elevation="0"
        >
          <div class="flex-grow-1 min-width-0">
            <div class="org-dashboard__row-title">
              {{ t.name }}
            </div>
            <div class="org-dashboard__row-meta">
              {{ tournamentStatusLabel(t.status) }}
            </div>
          </div>
          <v-btn
            :to="actionFor(t).to"
            size="small"
            variant="text"
          >
            {{ actionFor(t).label }}
          </v-btn>
        </v-card>
      </div>

      <!-- Recent activity -->
      <div v-if="dashboardStore.recentActivity.length > 0">
        <div class="org-dashboard__section-title">
          Recent activity
        </div>
        <v-card
          variant="outlined"
          class="org-dashboard__activity"
          data-testid="org-dashboard-activity"
        >
          <section
            v-for="day in activityByDay"
            :key="day.key"
            class="org-dashboard__activity-day"
            :aria-label="day.label"
          >
            <h2 class="org-dashboard__activity-day-label">
              {{ day.label }}
            </h2>
            <v-list
              lines="one"
              density="compact"
              class="py-0"
            >
              <v-list-item
                v-for="item in day.items"
                :key="item.id"
                :title="item.message"
              >
                <template #append>
                  <span class="org-dashboard__activity-time">{{ formatMatchTime(item.createdAt) }}</span>
                </template>
              </v-list-item>
            </v-list>
          </section>
        </v-card>
      </div>

      <!-- Empty state -->
      <div
        v-if="activeTournaments.length === 0 && upcomingTournaments.length === 0 && dashboardStore.recentActivity.length === 0"
        class="text-center py-8 text-medium-emphasis"
      >
        <v-icon
          size="48"
          class="mb-4"
        >
          mdi-calendar-blank-outline
        </v-icon>
        <p>
          No tournaments yet.
          <v-btn
            v-if="authStore.isOrganizer"
            to="/tournaments/create"
            variant="text"
            color="primary"
            size="small"
          >
            Create one
          </v-btn>
        </p>
      </div>
    </template>
  </v-container>
</template>

<style scoped>
.org-dashboard {
  max-width: 960px;
}

.org-dashboard__section-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
  font-size: 13px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: rgba(var(--v-theme-on-surface), 0.64);
}

.org-dashboard__live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: rgb(var(--v-theme-success));
}

.org-dashboard__row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-radius: 8px;
  background: rgb(var(--v-theme-surface));
}

.org-dashboard__row-title {
  font-size: 14px;
  font-weight: 600;
}

.org-dashboard__row-meta {
  font-size: 12px;
  color: rgba(var(--v-theme-on-surface), 0.64);
}

.org-dashboard__activity {
  border-color: var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

.org-dashboard__activity-day + .org-dashboard__activity-day {
  border-top: 1px solid var(--cm-line);
}

.org-dashboard__activity-day-label {
  margin: 0;
  padding: var(--cm-space-2) var(--cm-space-4) 0;
  color: var(--cm-muted);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

/* Results are never cut: a long line wraps instead of ending in an ellipsis. */
.org-dashboard__activity :deep(.v-list-item-title) {
  white-space: normal;
}

.org-dashboard__activity-time {
  color: var(--cm-muted);
  font-size: var(--cm-text-ui);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>

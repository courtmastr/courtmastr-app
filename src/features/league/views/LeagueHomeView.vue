<script setup lang="ts">
// League home (spec 05, 5b): the league's sessions by day and the season table (closed sessions only).
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useLeagueStore } from '@/stores/league';
import { useNotificationStore } from '@/stores/notifications';
import { useTournamentStore } from '@/stores/tournaments';
import BaseDialog from '@/components/common/BaseDialog.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import type { Tone } from '@/components/common/tones';
import LeagueRoster from '@/features/league/components/LeagueRoster.vue';
import LeagueTable from '@/features/league/components/LeagueTable.vue';
import { leagueErrorMessage } from '@/features/league/leagueLogic';

const route = useRoute();
const leagueStore = useLeagueStore();
const notificationStore = useNotificationStore();
const tournamentStore = useTournamentStore();

const tournamentId = computed(() => String(route.params.tournamentId));
const tournament = computed(() => tournamentStore.currentTournament);

const STATE_LABELS: Record<string, { label: string; tone: Tone }> = {
  open: { label: 'Open', tone: 'live' },
  locked: { label: 'Lineup locked', tone: 'ready' },
  closed: { label: 'Closed', tone: 'neutral' },
};

const createOpen = ref(false);
const saving = ref(false);
const form = ref({ name: '', day: '', start: '18:00', end: '21:00' });
const formValid = computed(() => form.value.day !== '' && form.value.start < form.value.end);

const openCreate = (): void => {
  form.value = { name: '', day: new Date().toISOString().slice(0, 10), start: '18:00', end: '21:00' };
  createOpen.value = true;
};

const createSession = async (): Promise<void> => {
  if (!formValid.value) return;
  saving.value = true;
  try {
    const { name, day, start, end } = form.value;
    await leagueStore.createSession(tournamentId.value, {
      name: name.trim() || `Session ${leagueStore.sessions.length + 1}`,
      day,
      startAt: new Date(`${day}T${start}`).toISOString(),
      endAt: new Date(`${day}T${end}`).toISOString(),
    });
    createOpen.value = false;
    notificationStore.showToast('success', 'Session created');
  } catch (err) {
    console.error('Error creating league session:', err);
    notificationStore.showToast('error', leagueErrorMessage(err));
  } finally {
    saving.value = false;
  }
};

const dayLabel = (day: string): string => new Date(`${day}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const timeLabel = (iso: string): string => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

onMounted(async () => {
  try {
    await Promise.all([
      tournamentStore.currentTournament?.id === tournamentId.value ? Promise.resolve() : tournamentStore.fetchTournament(tournamentId.value),
      leagueStore.fetchSessions(tournamentId.value),
      leagueStore.fetchRoster(tournamentId.value),
    ]);
  } catch (err) {
    console.error('Error loading the league:', err);
  }
});
</script>

<template>
  <v-container class="league-home">
    <PageHeader
      :title="tournament?.name ?? 'League'"
      subtitle="Rotating doubles: each session, everyone checked in plays three games in a group of four."
      :primary-action="{ label: 'New session', icon: 'mdi-plus', handler: openCreate }"
    />

    <v-row>
      <v-col
        cols="12"
        md="6"
      >
        <v-card
          variant="outlined"
          :loading="leagueStore.loading"
        >
          <v-card-title>Sessions</v-card-title>
          <v-list
            v-if="leagueStore.sessions.length > 0"
            lines="two"
          >
            <v-list-item
              v-for="s in leagueStore.sessions"
              :key="s.id"
              :to="`/tournaments/${tournamentId}/league/sessions/${s.id}`"
              :title="s.name"
              :subtitle="`${dayLabel(s.day)}, ${timeLabel(s.startAt)} to ${timeLabel(s.endAt)}`"
            >
              <template #append>
                <StatusChip
                  :tone="STATE_LABELS[s.state]?.tone ?? 'neutral'"
                  :label="STATE_LABELS[s.state]?.label ?? s.state"
                />
              </template>
            </v-list-item>
          </v-list>
          <EmptyState
            v-else-if="!leagueStore.loading"
            icon="mdi-calendar-blank-outline"
            title="No sessions yet"
            message="Create the first one for your next club night."
          />
        </v-card>
      </v-col>
      <v-col
        cols="12"
        md="6"
      >
        <v-card variant="outlined">
          <v-card-title>Season table</v-card-title>
          <v-card-subtitle>Sums closed sessions only</v-card-subtitle>
          <v-card-text>
            <LeagueTable :rows="leagueStore.seasonTable?.rows ?? []" />
          </v-card-text>
        </v-card>
        <LeagueRoster
          class="mt-4"
          :tournament-id="tournamentId"
          :org-id="tournament?.orgId"
        />
      </v-col>
    </v-row>

    <BaseDialog
      v-model="createOpen"
      title="New session"
      :loading="saving"
      max-width="480"
      @confirm="createSession"
    >
      <v-text-field
        v-model="form.name"
        label="Name"
        :hint="`Leave empty for Session ${leagueStore.sessions.length + 1}`"
        persistent-hint
        maxlength="120"
      />
      <v-text-field
        v-model="form.day"
        label="Day"
        type="date"
      />
      <div class="d-flex ga-2">
        <v-text-field
          v-model="form.start"
          label="Starts"
          type="time"
        />
        <v-text-field
          v-model="form.end"
          label="Ends"
          type="time"
          :error-messages="form.start < form.end ? [] : ['Ends after it starts']"
        />
      </div>
    </BaseDialog>
  </v-container>
</template>

<style scoped>
.league-home {
  max-width: 1100px;
}
</style>

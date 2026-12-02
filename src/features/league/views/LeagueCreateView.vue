<script setup lang="ts">
// New league (spec 05, 5b): a tournament with kind 'league'. Sessions, rosters and courts are set up from the league home.
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useTournamentStore } from '@/stores/tournaments';
import { useNotificationStore } from '@/stores/notifications';
import { isApiError } from '@/services/api';
import PageHeader from '@/components/common/PageHeader.vue';

const router = useRouter();
const authStore = useAuthStore();
const tournamentStore = useTournamentStore();
const notificationStore = useNotificationStore();

const today = new Date().toISOString().slice(0, 10);
const inMonths = (months: number): string => {
  const d = new Date();
  d.setMonth(d.getMonth() + months);
  return d.toISOString().slice(0, 10);
};

const name = ref('');
const location = ref('');
const startDate = ref(today);
const endDate = ref(inMonths(3));
const saving = ref(false);
const valid = computed(() => name.value.trim() !== '' && startDate.value !== '' && endDate.value >= startDate.value);

const create = async (): Promise<void> => {
  if (!valid.value) return;
  saving.value = true;
  try {
    const id = await tournamentStore.createTournament({
      name: name.value.trim(),
      ...(location.value.trim() ? { location: location.value.trim() } : {}),
      kind: 'league',
      format: 'round_robin',
      status: 'draft',
      startDate: new Date(`${startDate.value}T12:00`),
      endDate: new Date(`${endDate.value}T12:00`),
      createdBy: authStore.currentUser?.id ?? '',
      // Badminton defaults: 21 points, win by two, capped at 30. A session pins its rules when the lineup locks.
      settings: {
        minRestTimeMinutes: 0,
        matchDurationMinutes: 15,
        allowSelfRegistration: false,
        requireApproval: false,
        gamesPerMatch: 1,
        pointsToWin: 21,
        mustWinBy: 2,
        maxPoints: 30,
      },
    });
    notificationStore.showToast('success', 'League created');
    await router.push(`/tournaments/${id}/league`);
  } catch (err) {
    console.error('Error creating league:', err);
    notificationStore.showToast('error', isApiError(err) ? err.userMessage : 'Failed to create the league');
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <v-container class="league-create">
    <PageHeader
      title="New league"
      subtitle="A club league of rotating doubles sessions. Add players and courts next, then a session for each club night."
      back-to="/tournaments"
      back-label="Back to tournaments"
    />
    <v-card variant="outlined">
      <v-card-text>
        <v-text-field
          v-model="name"
          label="League name"
          maxlength="120"
          autofocus
        />
        <v-text-field
          v-model="location"
          label="Venue (optional)"
        />
        <div class="d-flex ga-2">
          <v-text-field
            v-model="startDate"
            label="Season starts"
            type="date"
          />
          <v-text-field
            v-model="endDate"
            label="Season ends"
            type="date"
            :error-messages="endDate >= startDate ? [] : ['Ends after it starts']"
          />
        </div>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="router.back()"
        >
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          variant="elevated"
          :loading="saving"
          :disabled="!valid"
          @click="create"
        >
          Create league
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-container>
</template>

<style scoped>
.league-create {
  max-width: 640px;
}
</style>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { useTournamentStore } from '@/stores/tournaments';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import type { VolunteerRole } from '@/types';
import { logger } from '@/utils/logger';

const route = useRoute();
const router = useRouter();
const tournamentStore = useTournamentStore();
const volunteerAccessStore = useVolunteerAccessStore();

const pin = ref('');
const submitting = ref(false);
const error = ref<string | null>(null);

const tournamentId = computed(() => route.params.tournamentId as string);
/** The name from the public read model: a volunteer is usually signed out (#253). */
const publicName = ref<string | null>(null);
const tournamentName = computed(() => {
  const current = tournamentStore.currentTournament;
  const staffName = current?.id === tournamentId.value ? current.name?.trim() : '';
  return staffName || publicName.value || 'Tournament';
});
const volunteerRole = computed(() => route.meta.volunteerRole as VolunteerRole | undefined);

const roleTitle = computed(() => (
  volunteerRole.value === 'scorekeeper' ? 'Scorekeeper PIN' : 'Check-in PIN'
));

onMounted(async () => {
  try {
    const slug = await resolveSlugForTournamentId(tournamentId.value);
    if (!slug) return;
    const result = await fetchPublicTournament(slug);
    if (result.kind === 'fresh') publicName.value = result.data.name;
  } catch (err) {
    // The name is a label only: the PIN form works without it.
    logger.warn('Could not load the tournament name for volunteer access', err);
  }
});

usePublicPageMetadata({
  title: volunteerRole.value === 'scorekeeper' ? 'Scorekeeper Access' : 'Front Desk Access',
  description: 'Enter a volunteer PIN to access the CourtMastr event operations workspace.',
  canonicalPath: route.path,
  noIndex: true,
});

const kioskRouteName = computed(() => (
  volunteerRole.value === 'scorekeeper'
    ? 'volunteer-scoring-kiosk'
    : 'volunteer-checkin-kiosk'
));

const submitPin = async (): Promise<void> => {
  if (!pin.value.trim() || !volunteerRole.value) {
    return;
  }

  // Volunteer PINs are 6 to 8 digits (ADR section 9); say so instead of surfacing a schema error from the API.
  if (!/^\d{6,8}$/.test(pin.value.trim())) {
    error.value = 'PIN must be 6 to 8 digits';
    return;
  }

  submitting.value = true;
  error.value = null;

  try {
    await volunteerAccessStore.requestSession({
      tournamentId: tournamentId.value,
      role: volunteerRole.value,
      pin: pin.value.trim(),
    });

    const redirectPath = route.query?.redirect as string | undefined;
    const isSafeRedirect = (path: string): boolean =>
      path.startsWith('/') && !path.startsWith('//');

    if (redirectPath && isSafeRedirect(redirectPath)) {
      await router.push(redirectPath);
    } else {
      await router.push({
        name: kioskRouteName.value,
        params: { tournamentId: tournamentId.value },
      });
    }
  } catch (sessionError) {
    logger.error('Error starting volunteer session:', sessionError);
    error.value = sessionError instanceof Error
      ? sessionError.message
      : 'Failed to start volunteer session';
  } finally {
    submitting.value = false;
  }
};
</script>

<template>
  <v-container class="volunteer-access py-6">
    <v-card
      class="volunteer-access__panel mx-auto"
      elevation="0"
      max-width="440"
    >
      <v-card-text class="pa-5">
        <div class="text-overline volunteer-access__eyebrow">
          {{ roleTitle }}
        </div>
        <h1
          class="text-h5 font-weight-bold mb-4"
          data-testid="volunteer-access-title"
        >
          {{ tournamentName }}
        </h1>

        <v-alert
          v-if="error"
          type="error"
          variant="tonal"
          class="mb-4"
        >
          {{ error }}
        </v-alert>

        <v-text-field
          v-model="pin"
          label="Volunteer PIN"
          type="password"
          inputmode="numeric"
          pattern="[0-9]*"
          autocomplete="one-time-code"
          variant="outlined"
          autofocus
          :disabled="submitting"
          @keyup.enter="submitPin"
        />

        <v-btn
          block
          color="primary"
          size="large"
          class="volunteer-access__submit mt-2"
          :loading="submitting"
          :disabled="!pin.trim() || submitting"
          @click="submitPin"
        >
          Enter Volunteer Mode
        </v-btn>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<style scoped>
.volunteer-access__panel {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-radius: 12px;
  background: rgb(var(--v-theme-surface));
}

.volunteer-access__eyebrow {
  letter-spacing: 0.12em;
  color: rgba(var(--v-theme-on-surface), 0.7);
}

.volunteer-access__submit {
  min-height: 52px;
  font-weight: 700;
}
</style>

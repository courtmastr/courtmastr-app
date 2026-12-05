<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { useTournamentStore } from '@/stores/tournaments';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { isAppLinkCode } from '@/services/appLinks';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import type { VolunteerRole } from '@/types';
import { formatMatchDay } from '@/utils/dateTime';
import { logger } from '@/utils/logger';

const route = useRoute();
const router = useRouter();
const tournamentStore = useTournamentStore();
const volunteerAccessStore = useVolunteerAccessStore();
const { width } = useDisplay();

const pin = ref('');
const submitting = ref(false);
const error = ref<string | null>(null);

const tournamentId = computed(() => route.params.tournamentId as string);
/** The name from the public read model: a volunteer is usually signed out (#253). */
const publicName = ref<string | null>(null);
/** The first day, so the volunteer can see the PIN is for today's event. */
const publicStart = ref<string | null>(null);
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
    if (result.kind === 'fresh') {
      publicName.value = result.data.name;
      publicStart.value = result.data.startDate ?? null;
    }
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

const PIN_MAX = 8;
const KEYPAD_MIN_WIDTH = 768;
const KEYPAD_KEYS: readonly string[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

const tournamentDay = computed(() => (publicStart.value ? formatMatchDay(publicStart.value) : ''));
/** A desk tablet has no hardware keys in reach: show an on-screen keypad from tablet width up. */
const showKeypad = computed(() => width.value >= KEYPAD_MIN_WIDTH);

const pressKey = (key: string): void => {
  if (submitting.value || pin.value.length >= PIN_MAX) return;
  pin.value += key;
};
const backspace = (): void => {
  if (submitting.value) return;
  pin.value = pin.value.slice(0, -1);
};
const clearPin = (): void => {
  if (submitting.value) return;
  pin.value = '';
};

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
      linkCode: typeof route.query?.link === 'string' && isAppLinkCode(route.query.link) ? route.query.link : undefined,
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
  <v-container class="volunteer-access">
    <v-card
      class="volunteer-access__panel"
      elevation="0"
    >
      <v-card-text class="pa-5">
        <div class="volunteer-access__eyebrow">
          {{ roleTitle }}
        </div>
        <h1
          class="volunteer-access__title"
          data-testid="volunteer-access-title"
        >
          {{ tournamentName }}
        </h1>
        <p
          v-if="tournamentDay"
          class="volunteer-access__day"
          data-testid="volunteer-access-day"
        >
          {{ tournamentDay }}
        </p>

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
          class="volunteer-access__pin"
          hint="6 to 8 digits"
          persistent-hint
          :maxlength="PIN_MAX"
          autofocus
          :disabled="submitting"
          @keyup.enter="submitPin"
        />

        <div
          v-if="showKeypad"
          class="volunteer-access__keypad"
          role="group"
          aria-label="Number keypad"
          data-testid="volunteer-keypad"
        >
          <v-btn
            v-for="key in KEYPAD_KEYS"
            :key="key"
            variant="outlined"
            class="volunteer-access__key"
            :disabled="submitting"
            :data-testid="`volunteer-key-${key}`"
            @click="pressKey(key)"
          >
            {{ key }}
          </v-btn>
          <v-btn
            variant="text"
            class="volunteer-access__key volunteer-access__key--word"
            :disabled="submitting || !pin"
            data-testid="volunteer-key-clear"
            @click="clearPin"
          >
            Clear
          </v-btn>
          <v-btn
            variant="outlined"
            class="volunteer-access__key"
            :disabled="submitting"
            data-testid="volunteer-key-0"
            @click="pressKey('0')"
          >
            0
          </v-btn>
          <v-btn
            variant="text"
            class="volunteer-access__key volunteer-access__key--word"
            aria-label="Delete last digit"
            :disabled="submitting || !pin"
            data-testid="volunteer-key-backspace"
            @click="backspace"
          >
            <v-icon icon="mdi-backspace-outline" />
          </v-btn>
        </div>

        <v-btn
          block
          color="primary"
          size="large"
          class="volunteer-access__submit mt-4"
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
/* One card in the middle of the screen: a desk tablet shows nothing else. */
.volunteer-access {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: calc(100dvh - 96px);
  padding-block: var(--cm-space-5);
}

.volunteer-access__panel {
  width: 100%;
  max-width: 440px;
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

.volunteer-access__eyebrow {
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--cm-muted);
}

.volunteer-access__title {
  margin-top: var(--cm-space-1);
  font-family: var(--cm-font-display);
  font-size: var(--cm-text-display);
  line-height: var(--cm-text-display-lh);
  font-weight: 800;
}

.volunteer-access__day {
  margin: var(--cm-space-1) 0 0;
  font-size: var(--cm-text-ui);
  line-height: var(--cm-text-ui-lh);
  color: var(--cm-muted);
}

.volunteer-access__pin {
  margin-top: var(--cm-space-5);
}

.volunteer-access__pin :deep(input) {
  font-size: var(--cm-text-display);
  line-height: var(--cm-text-display-lh);
  letter-spacing: 0.3em;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.volunteer-access__keypad {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--cm-space-2);
  margin-top: var(--cm-space-4);
}

.volunteer-access__key {
  min-height: 56px;
  font-size: var(--cm-text-title);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.volunteer-access__key--word {
  font-size: var(--cm-text-ui);
}

.volunteer-access__submit {
  min-height: 52px;
  font-weight: 700;
}
</style>

<script setup lang="ts">
// /l/:code: where a phone camera lands after scanning a court sticker or the venue check-in poster.
// The code is resolved by the API (POST /public/app-link-resolutions). The page offers the mobile app first
// (courtmastr://l/<code>) and a web next step for people without it.
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { isAppLinkCode, openInAppUrl, resolveAppLink, type PublicAppLink } from '@/services/appLinks';
import { isApiError } from '@/services/api';

const route = useRoute();
const router = useRouter();

const code = computed(() => String(route.params.code ?? ''));
const link = ref<PublicAppLink | null>(null);
const loading = ref(true);
const failure = ref<'invalid' | 'network' | null>(null);

const heading = computed(() => {
  if (!link.value) return '';
  return link.value.kind === 'court_scorer'
    ? `Score ${link.value.courtName ?? 'this court'}`
    : `Check in to ${link.value.tournamentName}`;
});

const webStep = computed(() => {
  const value = link.value;
  if (!value) return null;
  if (value.kind === 'court_scorer' && value.courtId) {
    const target = router.resolve({ name: 'volunteer-court-scorer', params: { tournamentId: value.tournamentId, courtId: value.courtId } }).href;
    return {
      label: 'Score on the web with the PIN',
      to: { name: 'volunteer-scoring-access', params: { tournamentId: value.tournamentId }, query: { redirect: target, link: code.value } },
    };
  }
  return { label: 'Check in on the web', to: { name: 'self-check-in', params: { tournamentId: value.tournamentId } } };
});

const load = async (): Promise<void> => {
  loading.value = true;
  failure.value = null;
  if (!isAppLinkCode(code.value)) {
    failure.value = 'invalid';
    loading.value = false;
    return;
  }
  try {
    link.value = await resolveAppLink(code.value);
  } catch (err) {
    console.error('Error resolving app link:', err);
    failure.value = isApiError(err) && err.kind === 'network' ? 'network' : 'invalid';
  } finally {
    loading.value = false;
  }
};

onMounted(load);
</script>

<template>
  <v-container class="app-link py-10">
    <v-progress-circular
      v-if="loading"
      indeterminate
      color="primary"
      class="d-block mx-auto"
      aria-label="Checking the code"
    />

    <v-card
      v-else-if="failure"
      variant="outlined"
      data-testid="app-link-failure"
    >
      <v-card-title>{{ failure === 'network' ? 'No connection' : 'This code has expired' }}</v-card-title>
      <v-card-text>
        {{ failure === 'network'
          ? 'Check your signal and try again.'
          : 'Ask the tournament desk for a fresh QR code.' }}
      </v-card-text>
      <v-card-actions>
        <v-btn
          v-if="failure === 'network'"
          color="primary"
          min-height="44"
          @click="load"
        >
          Try again
        </v-btn>
        <v-btn
          v-else
          variant="text"
          min-height="44"
          to="/"
        >
          Go to home
        </v-btn>
      </v-card-actions>
    </v-card>

    <v-card
      v-else-if="link"
      variant="outlined"
      data-testid="app-link-card"
    >
      <v-card-title class="text-wrap">
        {{ heading }}
      </v-card-title>
      <v-card-subtitle>{{ link.tournamentName }}</v-card-subtitle>
      <v-card-text>
        Open the CourtMastr app to continue. No app? Use the web instead.
      </v-card-text>
      <v-card-actions class="flex-column align-stretch ga-2 pa-4">
        <v-btn
          color="primary"
          variant="flat"
          min-height="48"
          :href="openInAppUrl(code)"
          data-testid="app-link-open-app"
        >
          Open in app
        </v-btn>
        <v-btn
          v-if="webStep"
          variant="outlined"
          min-height="48"
          :to="webStep.to"
          data-testid="app-link-web"
        >
          {{ webStep.label }}
        </v-btn>
        <v-btn
          variant="text"
          min-height="44"
          :to="{ name: 'tournament-public-page', params: { slug: link.slug } }"
        >
          See live scores
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-container>
</template>

<style scoped>
.app-link {
  max-width: 480px;
}
</style>

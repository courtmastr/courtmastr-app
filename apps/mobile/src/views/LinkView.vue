<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonButton, IonContent, IonPage, IonSpinner } from '@ionic/vue';
import { useScorerStore } from '../stores/scorer';
import { useSessionStore } from '../stores/session';
import { resolveAppLink } from '../services/mobileEndpoints';
import { isApiError } from '../services/api';
import { publicWebOrigin } from '../services/config';

// Every scanned or opened CourtMastr link lands here and is resolved by the API, so printed QR codes never
// carry IDs a person could edit.
const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const scorer = useScorerStore();
const error = ref<string | null>(null);

onMounted(async () => {
  const code = String(route.params.code ?? '');
  try {
    const target = await resolveAppLink(code);
    if (target.kind === 'venue_check_in') {
      if (!session.isPlayer) {
        await router.replace({ path: '/sign-in' });
        return;
      }
      // The scanned code itself is the venue code the check-in call needs.
      await router.replace({ path: '/tabs/today', query: { checkIn: target.tournamentId, venue: code } });
      return;
    }
    // Court QR: open that court's current match, after a PIN when the device has no credential yet.
    const courtId = target.courtId;
    if (!courtId) {
      window.open(`${publicWebOrigin()}/t/${target.slug}`, '_system');
      await router.replace('/');
      return;
    }
    const headers = await session.headersFor(target.tournamentId);
    if (!headers) {
      await router.replace({ path: '/scorer/pin', query: { tournamentId: target.tournamentId, courtId, name: target.tournamentName } });
      return;
    }
    const matchId = await scorer.matchForCourt(target.tournamentId, courtId);
    await router.replace(matchId ? `/score/${target.tournamentId}/${matchId}` : `/tabs/score/${target.tournamentId}`);
  } catch (err) {
    console.error('Error opening a link:', err);
    error.value = isApiError(err) && err.status === 404 ? 'This code has expired or is not valid. Ask the desk for a new one.' : 'Could not open this code. Check your connection and try again.';
  }
});
</script>

<template>
  <ion-page>
    <ion-content class="ion-padding">
      <div class="center">
        <template v-if="error">
          <p>{{ error }}</p>
          <ion-button router-link="/">
            Back
          </ion-button>
        </template>
        <ion-spinner
          v-else
          name="crescent"
        />
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.center {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  min-height: 100%;
  text-align: center;
}
</style>

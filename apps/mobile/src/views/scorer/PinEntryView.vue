<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonList, IonPage, IonSpinner, IonToolbar } from '@ionic/vue';
import { useScorerStore } from '../../stores/scorer';
import { useSessionStore } from '../../stores/session';
import { parseScannedCode } from '../../logic/appLink';
import { canScan, scanQr } from '../../native/scanner';
import { toast } from '../../native/feedback';
import { isApiError } from '../../services/api';

const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const scorer = useScorerStore();

const tournamentId = ref(String(route.query.tournamentId ?? ''));
const courtId = computed(() => (route.query.courtId ? String(route.query.courtId) : null));
const tournamentName = computed(() => String(route.query.name ?? ''));
const pin = ref('');
const busy = ref(false);

const fromCourtQr = computed(() => Boolean(courtId.value));

const scanCourt = async (): Promise<void> => {
  try {
    const text = await scanQr();
    const code = text ? parseScannedCode(text) : null;
    if (code?.kind === 'app_link') await router.push(`/link/${encodeURIComponent(code.token)}`);
    else if (text) await toast('That is not a court code. Ask the desk for the court QR.', 'warning');
  } catch {
    await toast('The camera could not scan. Enter the tournament code instead.', 'warning');
  }
};

const submit = async (): Promise<void> => {
  const id = tournamentId.value.trim();
  if (!id || !/^\d{6,8}$/.test(pin.value)) {
    await toast('Enter the tournament code and the 6 to 8 digit scorer PIN.', 'warning');
    return;
  }
  busy.value = true;
  try {
    await session.enterPin(id, pin.value);
    pin.value = '';
    scorer.resume();
    const back = typeof route.query.return === 'string' && route.query.return.startsWith('/score/') ? route.query.return : null;
    if (back) {
      await router.replace(back);
      return;
    }
    if (courtId.value) {
      const matchId = await scorer.matchForCourt(id, courtId.value);
      if (matchId) {
        await router.replace(`/score/${id}/${matchId}`);
        return;
      }
    }
    await router.replace(`/tabs/score/${id}`);
  } catch (err) {
    console.error('PIN sign-in failed:', err);
    const message = isApiError(err)
      ? err.status === 401
        ? 'That PIN is not right for this tournament.'
        : err.status === 429
          ? 'Too many tries. Wait 15 minutes or ask the organizer.'
          : err.userMessage
      : 'Could not check the PIN.';
    await toast(message, 'danger', 4000);
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/welcome" />
        </ion-buttons>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <h1 class="cm-page-title">
        Score a match
      </h1>
      <p
        v-if="fromCourtQr"
        class="cm-muted"
      >
        Enter the scorer PIN for {{ tournamentName || 'this tournament' }}. The court's match opens next.
      </p>
      <p
        v-else
        class="cm-muted"
      >
        Scan the QR code on the court, or enter the tournament code and PIN from the organizer.
      </p>

      <ion-button
        v-if="canScan() && !fromCourtQr"
        expand="block"
        size="large"
        color="warning"
        @click="scanCourt"
      >
        Scan court QR
      </ion-button>

      <form
        class="cm-stack form"
        @submit.prevent="submit"
      >
        <ion-list
          lines="none"
          class="cm-stack"
        >
          <ion-item v-if="!fromCourtQr">
            <ion-input
              v-model="tournamentId"
              label="Tournament code"
              label-placement="stacked"
              autocapitalize="characters"
              autocomplete="off"
            />
          </ion-item>
          <ion-item>
            <ion-input
              v-model="pin"
              type="password"
              inputmode="numeric"
              :maxlength="8"
              label="Scorer PIN"
              label-placement="stacked"
              autocomplete="one-time-code"
            />
          </ion-item>
        </ion-list>
        <ion-button
          expand="block"
          size="large"
          type="submit"
          :disabled="busy"
        >
          <ion-spinner
            v-if="busy"
            name="dots"
          />
          <span v-else>Start scoring</span>
        </ion-button>
      </form>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.form {
  margin-top: 24px;
}
</style>

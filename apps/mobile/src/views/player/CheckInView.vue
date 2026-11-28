<script setup lang="ts">
// Self check-in inside the organizer's check-in window (PD-4): allowed without the venue QR while the tournament's
// "Self check-in" setting is on (default); with it off the venue QR is needed. The server checks in only the caller's
// own linked player; a doubles partner checks in separately.
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonPage, IonSpinner, IonTitle, IonToolbar } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { parseScannedCode } from '../../logic/appLink';
import { canCheckIn } from '../../logic/myMatches';
import { canScan, scanQr } from '../../native/scanner';
import { buzz } from '../../native/device';
import { toast } from '../../native/feedback';
import { isApiError, type ApiError } from '../../services/api';
import { resolveAppLink } from '../../services/mobileEndpoints';

const route = useRoute();
const router = useRouter();
const player = usePlayerStore();
const match = computed(() => player.findMatch(String(route.params.tournamentId), String(route.params.matchId)));
const venueCode = ref(typeof route.query.venue === 'string' ? route.query.venue : '');
const typedCode = ref('');
const busy = ref(false);
/** False when the organizer turned self check-in off: then only the venue QR (at the desk) checks in. */
const selfCheckInOn = ref<boolean | null>(null);

watch(
  () => match.value?.tournamentId,
  async (tournamentId) => {
    if (tournamentId) selfCheckInOn.value = await player.selfCheckInEnabled(tournamentId);
  },
  { immediate: true },
);

const useCode = async (raw: string): Promise<void> => {
  const code = parseScannedCode(raw);
  if (code?.kind !== 'app_link') {
    await toast('That is not the venue check-in code. Look for the QR at the desk or entrance.', 'warning');
    return;
  }
  try {
    const target = await resolveAppLink(code.code);
    if (target.kind !== 'venue_check_in' || target.tournamentId !== match.value?.tournamentId) {
      await toast('That code is for a different tournament or court.', 'warning');
      return;
    }
    venueCode.value = code.code;
  } catch (err) {
    console.error('Error resolving the venue code:', err);
    await toast(isApiError(err) ? err.userMessage : 'Could not read that code.', 'danger');
  }
};

const scan = async (): Promise<void> => {
  try {
    const text = await scanQr();
    if (text) await useCode(text);
  } catch {
    await toast('The camera could not scan. Type the code under the QR instead.', 'warning');
  }
};

const checkInError = (err: ApiError): string => {
  switch (err.code) {
    case 'CHECK_IN_CLOSED':
      return 'Check-in is not open for this match right now.';
    case 'VENUE_CODE_INVALID':
      venueCode.value = '';
      return 'The venue code has expired. Scan the QR again.';
    case 'WRONG_DAY':
      return 'That venue code is for a different day.';
    case 'NOT_YOUR_REGISTRATION':
      return 'This registration is not linked to your account.';
    case 'VENUE_CODE_REQUIRED':
      return 'This tournament needs the venue QR. Scan it at the desk or entrance.';
    default:
      return err.userMessage;
  }
};

const checkIn = async (): Promise<void> => {
  if (!match.value) return;
  busy.value = true;
  try {
    await player.checkIn(match.value, venueCode.value || undefined);
    void buzz('success');
    await toast('You are checked in.', 'success');
    await router.replace(`/tabs/matches/${match.value.tournamentId}/${match.value.matchId}`);
  } catch (err) {
    console.error('Self check-in failed:', err);
    await toast(isApiError(err) ? checkInError(err) : 'Could not check you in.', 'danger', 4000);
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
          <ion-back-button default-href="/tabs/today" />
        </ion-buttons>
        <ion-title>Check in</ion-title>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <div
        v-if="!match"
        class="ion-text-center"
      >
        <ion-spinner />
      </div>
      <div
        v-else
        class="cm-stack"
      >
        <MatchCard :match="match" />
        <p
          v-if="match.checkedIn"
          class="cm-card"
        >
          You are already checked in.
        </p>
        <p
          v-else-if="!canCheckIn(match)"
          class="cm-card"
        >
          This match is past check-in.
        </p>
        <template v-else>
          <section
            v-if="!venueCode"
            class="cm-card cm-stack"
          >
            <strong>At the venue?</strong>
            <p
              v-if="selfCheckInOn === false"
              data-testid="self-check-in-off"
            >
              Self check-in is off for this tournament. See the front desk.
            </p>
            <p
              v-else
              class="cm-muted"
            >
              This checks in you only. Your partner checks in separately.
            </p>
            <ion-button
              v-if="selfCheckInOn !== false"
              expand="block"
              size="large"
              color="dark"
              :disabled="busy"
              @click="checkIn"
            >
              <ion-spinner
                v-if="busy"
                name="dots"
              />
              <span v-else>I am here</span>
            </ion-button>
            <p class="cm-muted">
              If the tournament asks for it, scan the QR code at the desk or the entrance.
            </p>
            <ion-button
              v-if="canScan()"
              expand="block"
              fill="outline"
              @click="scan"
            >
              Scan venue QR
            </ion-button>
            <ion-item lines="none">
              <ion-input
                v-model="typedCode"
                label="Or type the code under the QR"
                label-placement="stacked"
                autocapitalize="off"
              />
            </ion-item>
            <ion-button
              expand="block"
              fill="clear"
              :disabled="!typedCode.trim()"
              @click="useCode(typedCode)"
            >
              Use code
            </ion-button>
          </section>
          <section
            v-else
            class="cm-accent cm-stack"
          >
            <strong>You are at the venue</strong>
            <ion-button
              expand="block"
              size="large"
              color="dark"
              :disabled="busy"
              @click="checkIn"
            >
              <ion-spinner
                v-if="busy"
                name="dots"
              />
              <span v-else>I am here</span>
            </ion-button>
          </section>
        </template>
      </div>
    </ion-content>
  </ion-page>
</template>

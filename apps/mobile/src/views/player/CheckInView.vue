<script setup lang="ts">
// Self check-in, allowed inside the organizer's check-in window with the venue QR code (owner decision
// 2026-11-27). The venue code proves the player is at the venue; one partner can confirm both are present.
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonCheckbox, IonContent, IonHeader, IonInput, IonItem, IonPage, IonSpinner, IonTitle, IonToolbar } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { parseScannedCode } from '../../logic/appLink';
import { canScan, scanQr } from '../../native/scanner';
import { buzz } from '../../native/device';
import { toast } from '../../native/feedback';
import { isApiError } from '../../services/api';
import { resolveAppLink } from '../../services/mobileEndpoints';

const route = useRoute();
const router = useRouter();
const player = usePlayerStore();
const match = computed(() => player.findMatch(String(route.params.tournamentId), String(route.params.matchId)));
const venueToken = ref(typeof route.query.venue === 'string' ? route.query.venue : '');
const typedCode = ref('');
const withPartner = ref(true);
const busy = ref(false);

const useCode = async (raw: string): Promise<void> => {
  const code = parseScannedCode(raw);
  if (code?.kind !== 'app_link') {
    await toast('That is not the venue check-in code. Look for the QR at the desk or entrance.', 'warning');
    return;
  }
  try {
    const target = await resolveAppLink(code.token);
    if (target.kind !== 'venue_check_in' || target.tournamentId !== match.value?.tournamentId) {
      await toast('That code is for a different tournament or court.', 'warning');
      return;
    }
    venueToken.value = target.venueToken;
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

const checkIn = async (): Promise<void> => {
  if (!match.value || !venueToken.value) return;
  busy.value = true;
  try {
    await player.checkIn(match.value, venueToken.value, Boolean(match.value.partnerName) && withPartner.value);
    void buzz('success');
    await toast('You are checked in.', 'success');
    await router.replace(`/tabs/matches/${match.value.tournamentId}/${match.value.matchId}`);
  } catch (err) {
    console.error('Self check-in failed:', err);
    const message = isApiError(err)
      ? err.status === 403 || err.status === 422
        ? 'Check-in is not open for this match, or the venue code has expired.'
        : err.userMessage
      : 'Could not check you in.';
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
          v-if="!match.checkInOpen && !match.checkedIn"
          class="cm-card"
        >
          Check-in is not open for this match yet. We will tell you when it opens.
        </p>
        <p
          v-else-if="match.checkedIn"
          class="cm-card"
        >
          You are already checked in.
        </p>
        <template v-else>
          <section
            v-if="!venueToken"
            class="cm-card cm-stack"
          >
            <strong>Scan the venue code</strong>
            <p class="cm-muted">
              The QR code is at the desk and the entrance. It shows you are here.
            </p>
            <ion-button
              v-if="canScan()"
              expand="block"
              size="large"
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
            <ion-item
              v-if="match.partnerName"
              lines="none"
              class="partner"
            >
              <ion-checkbox
                v-model="withPartner"
                label-placement="end"
              >
                {{ match.partnerName }} is here too
              </ion-checkbox>
            </ion-item>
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

<style scoped>
.partner {
  --background: transparent;
  --color: var(--cm-amber-ink);
}
</style>

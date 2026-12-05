<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonPage, IonSpinner, IonTitle, IonToolbar } from '@ionic/vue';
import { usePlayerStore } from '../stores/player';
import { useScorerStore } from '../stores/scorer';
import { useSessionStore } from '../stores/session';
import { formatPlayerCode, isCompletePlayerCode } from '../logic/codes';
import { toast } from '../native/feedback';
import { resolveAppLink } from '../services/mobileEndpoints';
import { isApiError } from '../services/api';
import { publicWebOrigin } from '../services/config';

// Two jobs. /link/:code: every scanned or opened CourtMastr link lands here and is resolved by the API, so printed QR
// codes never carry IDs a person could edit. /link (no code): a signed-in player types the player code from the desk
// to link the entry the organizer made with a different email (PD-2).
const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const scorer = useScorerStore();
const player = usePlayerStore();
const error = ref<string | null>(null);

const linkCode = computed(() => String(route.params.code ?? ''));
const playerCode = ref('');
const codeError = ref<string | null>(null);
const busy = ref(false);

const onCodeInput = (event: CustomEvent<{ value?: string | null }>): void => {
  playerCode.value = formatPlayerCode(String(event.detail.value ?? ''));
  codeError.value = null;
};

const submitPlayerCode = async (): Promise<void> => {
  if (!isCompletePlayerCode(playerCode.value)) {
    codeError.value = 'Enter the 8-character code, for example ABCD-EFGH.';
    return;
  }
  busy.value = true;
  try {
    const linked = await player.linkWithCode(playerCode.value);
    await toast(`Linked to ${linked.playerName}, ${linked.tournamentName}.`, 'success');
    await router.replace('/tabs/today');
  } catch (err) {
    console.error('Error linking a player code:', err);
    codeError.value = isApiError(err)
      ? err.code === 'PLAYER_CODE_NOT_FOUND'
        ? 'No player matches that code. Check it with the desk.'
        : err.code === 'PLAYER_ALREADY_LINKED'
          ? 'This player is already linked to another account. Ask the organizer.'
          : err.userMessage
      : 'Could not link the code. Check your connection and try again.';
  } finally {
    busy.value = false;
  }
};

onMounted(async () => {
  const code = linkCode.value;
  if (!code) return;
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
      await router.replace({ path: '/scorer/pin', query: { tournamentId: target.tournamentId, courtId, name: target.tournamentName, link: code } });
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
    <ion-header v-if="!linkCode">
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/tabs/today" />
        </ion-buttons>
        <ion-title>Player code</ion-title>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <form
        v-if="!linkCode"
        class="cm-stack"
        data-testid="player-code-form"
        @submit.prevent="submitPlayerCode"
      >
        <h1 class="cm-page-title">
          Enter your player code
        </h1>
        <p class="body">
          The code is on your check-in slip, or the desk can read it to you. It links the entry your club made to this account.
        </p>
        <ion-item lines="none">
          <ion-input
            :value="playerCode"
            label="Player code"
            label-placement="stacked"
            fill="outline"
            placeholder="ABCD-EFGH"
            autocapitalize="characters"
            :autocorrect="false"
            autocomplete="off"
            :maxlength="9"
            class="field"
            :error-text="codeError ?? undefined"
            :class="{ 'ion-invalid ion-touched': codeError }"
            @ion-input="onCodeInput"
          />
        </ion-item>
        <ion-button
          expand="block"
          type="submit"
          class="tall"
          :disabled="busy"
        >
          <ion-spinner
            v-if="busy"
            name="dots"
          />
          <span v-else>Link my entry</span>
        </ion-button>
      </form>
      <div
        v-else
        class="center"
      >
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
.body {
  font-size: 16px;
  line-height: 1.45;
}
.field {
  min-height: 48px;
  font-size: 18px;
  letter-spacing: 0.08em;
}
.tall {
  min-height: 48px;
}
</style>

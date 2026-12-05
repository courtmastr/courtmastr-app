<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonList, IonNote, IonPage, IonSpinner, IonToolbar } from '@ionic/vue';
import { useScorerStore } from '../../stores/scorer';
import { useSessionStore } from '../../stores/session';
import { parseScannedCode } from '../../logic/appLink';
import { formatTournamentCode, pinFormProblem, PIN_FORM_MESSAGES } from '../../logic/codes';
import { canScan, scanQr } from '../../native/scanner';
import { toast } from '../../native/feedback';
import { isApiError } from '../../services/api';

const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const scorer = useScorerStore();

const tournamentId = ref(String(route.query.tournamentId ?? ''));
const courtId = computed(() => (route.query.courtId ? String(route.query.courtId) : null));
/** The scanned court QR code: with it the server lets a scorekeeper in while the PIN is locked for everyone else. */
const linkCode = computed(() => (typeof route.query.link === 'string' && route.query.link ? route.query.link : undefined));
const tournamentName = computed(() => String(route.query.name ?? ''));
const pin = ref('');
const busy = ref(false);
const fieldError = ref<{ field: 'code' | 'pin' | 'both'; message: string } | null>(null);

/** The join code gets its hyphen as soon as six code characters are typed; a slug or an ID stays as typed. */
const onCodeInput = (event: CustomEvent<{ value?: string | null }>): void => {
  const raw = String(event.detail.value ?? '');
  const formatted = formatTournamentCode(raw);
  tournamentId.value = formatted.length === 7 && formatted[3] === '-' ? formatted : raw;
  fieldError.value = null;
};

const fromCourtQr = computed(() => Boolean(courtId.value));

const scanCourt = async (): Promise<void> => {
  try {
    const text = await scanQr();
    const code = text ? parseScannedCode(text) : null;
    if (code?.kind === 'app_link') await router.push(`/link/${encodeURIComponent(code.code)}`);
    else if (text) await toast('That is not a court code. Ask the desk for the court QR.', 'warning');
  } catch {
    await toast('The camera could not scan. Enter the tournament code instead.', 'warning');
  }
};

const submit = async (): Promise<void> => {
  const typed = tournamentId.value.trim();
  const problem = pinFormProblem(typed, pin.value, !fromCourtQr.value);
  if (problem) {
    fieldError.value = { field: problem === 'pinFormat' ? 'pin' : problem, message: PIN_FORM_MESSAGES[problem] };
    return;
  }
  fieldError.value = null;
  busy.value = true;
  try {
    const { tournamentId: id } = await session.enterPin(typed, pin.value, linkCode.value);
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
    // The server answers an unknown code and a wrong PIN alike (SEC-05), so the message names both unless the
    // tournament is known from its QR.
    const message = isApiError(err)
      ? err.status === 401
        ? fromCourtQr.value && tournamentName.value
          ? `That PIN is not right for ${tournamentName.value}.`
          : 'No tournament matches that code, or the PIN is not right for it. Check both with the organizer.'
        : err.status === 429
          ? 'Too many tries. Wait 15 minutes or ask the organizer.'
          : err.userMessage
      : 'Could not check the PIN.';
    if (isApiError(err) && err.status === 401) fieldError.value = { field: fromCourtQr.value ? 'pin' : 'both', message };
    else await toast(message, 'danger', 4000);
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
        fill="outline"
        class="tall"
        @click="scanCourt"
      >
        Scan QR code
      </ion-button>

      <form
        class="cm-stack form"
        @submit.prevent="submit"
      >
        <ion-list
          lines="none"
          class="cm-stack"
        >
          <ion-item
            v-if="!fromCourtQr"
            lines="none"
          >
            <ion-input
              :value="tournamentId"
              label="Tournament code"
              label-placement="stacked"
              fill="outline"
              placeholder="For example SGP-4K7"
              helper-text="On the organizer's volunteer sheet."
              autocapitalize="characters"
              :autocorrect="false"
              autocomplete="off"
              :spellcheck="false"
              class="field"
              :class="{ 'ion-invalid ion-touched': fieldError && fieldError.field !== 'pin' }"
              :error-text="fieldError && fieldError.field !== 'pin' ? fieldError.message : undefined"
              @ion-input="onCodeInput"
            />
          </ion-item>
          <ion-item lines="none">
            <ion-input
              v-model="pin"
              type="password"
              inputmode="numeric"
              :maxlength="8"
              label="Scorer PIN"
              label-placement="stacked"
              fill="outline"
              autocomplete="one-time-code"
              class="field"
              :class="{ 'ion-invalid ion-touched': fieldError && fieldError.field === 'pin' }"
              :error-text="fieldError && fieldError.field === 'pin' ? fieldError.message : undefined"
              @ion-input="fieldError = null"
            />
          </ion-item>
        </ion-list>
        <ion-note
          v-if="fieldError && fieldError.field === 'both'"
          color="danger"
          role="alert"
          class="both"
        >
          {{ fieldError.message }}
        </ion-note>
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
/* The stacked label of an outlined field sits on its top border; without room above, the item clips it. */
.form ion-item {
  --padding-top: 12px;
}
.field {
  min-height: 48px;
}
.tall {
  min-height: 48px;
}
.both {
  display: block;
  font-size: 15px;
}
</style>

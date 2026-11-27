<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonItem,
  IonLabel,
  IonList,
  IonNote,
  IonPage,
  IonRefresher,
  IonRefresherContent,
  IonSpinner,
  IonTitle,
  IonToolbar,
  onIonViewWillEnter,
} from '@ionic/vue';
import { PinRequiredError, useScorerStore } from '../../stores/scorer';
import { useSessionStore } from '../../stores/session';
import { toast } from '../../native/feedback';
import { isApiError } from '../../services/api';

const route = useRoute();
const router = useRouter();
const session = useSessionStore();
const scorer = useScorerStore();
const tournamentId = computed(() => String(route.params.tournamentId));
const loading = ref(false);
const opening = ref<string | null>(null);

const title = computed(() => session.scorerTournaments.find((t) => t.tournamentId === tournamentId.value)?.name ?? 'Courts');

const STATUS: Record<string, string> = { available: 'Free', in_use: 'Playing', maintenance: 'Closed' };

const needPin = async (): Promise<void> => {
  await router.replace({ path: '/scorer/pin', query: { tournamentId: tournamentId.value } });
};

const load = async (): Promise<void> => {
  loading.value = true;
  try {
    await scorer.loadCourts(tournamentId.value);
  } catch (err) {
    if (err instanceof PinRequiredError || (isApiError(err) && err.status === 401)) return needPin();
    console.error('Error loading courts:', err);
    await toast(isApiError(err) ? err.userMessage : 'Could not load the courts.', 'danger');
  } finally {
    loading.value = false;
  }
};

onIonViewWillEnter(() => void load());

const refresh = async (event: CustomEvent): Promise<void> => {
  await load();
  (event.target as unknown as { complete: () => void }).complete();
};

const openCourt = async (courtId: string): Promise<void> => {
  opening.value = courtId;
  try {
    const matchId = await scorer.matchForCourt(tournamentId.value, courtId);
    if (!matchId) {
      await toast('No match is waiting on this court yet.', 'medium');
      return;
    }
    await router.push(`/score/${tournamentId.value}/${matchId}`);
  } catch (err) {
    if (err instanceof PinRequiredError) return needPin();
    console.error('Error opening a court:', err);
    await toast(isApiError(err) ? err.userMessage : 'Could not open this court.', 'danger');
  } finally {
    opening.value = null;
  }
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/tabs/score" />
        </ion-buttons>
        <ion-title>{{ title }}</ion-title>
      </ion-toolbar>
    </ion-header>
    <ion-content>
      <ion-refresher
        slot="fixed"
        @ion-refresh="refresh"
      >
        <ion-refresher-content />
      </ion-refresher>
      <div
        v-if="loading && !scorer.courts.length"
        class="ion-padding ion-text-center"
      >
        <ion-spinner />
      </div>
      <ion-list v-else>
        <ion-item
          v-for="court in scorer.courts"
          :key="court.id"
          button
          :disabled="court.status === 'maintenance'"
          detail
          @click="openCourt(court.id)"
        >
          <ion-label>
            <h2 class="cm-display court">
              {{ court.name }}
            </h2>
            <p>{{ court.currentMatchId ? 'Match on court' : 'Waiting for a match' }}</p>
          </ion-label>
          <ion-spinner
            v-if="opening === court.id"
            slot="end"
            name="dots"
          />
          <ion-note
            v-else
            slot="end"
          >
            {{ STATUS[court.status] ?? court.status }}
          </ion-note>
        </ion-item>
      </ion-list>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.court {
  font-size: 22px;
  font-weight: 700;
}
</style>

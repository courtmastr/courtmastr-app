<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { IonContent, IonHeader, IonLabel, IonPage, IonRefresher, IonRefresherContent, IonSegment, IonSegmentButton, IonTitle, IonToolbar, onIonViewWillEnter } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { publicWebOrigin } from '../../services/config';
import type { MyMatch } from '../../services/mobileEndpoints';

const router = useRouter();
const player = usePlayerStore();
const tab = ref<'upcoming' | 'results'>('upcoming');

onIonViewWillEnter(() => void player.loadMatches());

const refresh = async (event: CustomEvent): Promise<void> => {
  await player.loadMatches();
  (event.target as unknown as { complete: () => void }).complete();
};

const openResult = (m: MyMatch): void => {
  // Results link to the bracket on the public page.
  if (m.tournamentSlug) window.open(`${publicWebOrigin()}/t/${m.tournamentSlug}`, '_system');
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-title>Matches</ion-title>
      </ion-toolbar>
      <ion-toolbar>
        <ion-segment v-model="tab">
          <ion-segment-button value="upcoming">
            <ion-label>Upcoming</ion-label>
          </ion-segment-button>
          <ion-segment-button value="results">
            <ion-label>Results</ion-label>
          </ion-segment-button>
        </ion-segment>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <ion-refresher
        slot="fixed"
        @ion-refresh="refresh"
      >
        <ion-refresher-content />
      </ion-refresher>
      <template v-if="tab === 'upcoming'">
        <p
          v-if="!player.upcomingGroups.length"
          class="cm-muted"
        >
          No matches to show. Matches appear after the draw is made.
        </p>
        <section
          v-for="group in player.upcomingGroups"
          :key="group.key"
          class="cm-stack day"
        >
          <h2 class="day-label">
            {{ group.label }}
          </h2>
          <MatchCard
            v-for="m in group.matches"
            :key="m.matchId"
            :match="m"
            @click="router.push(`/tabs/matches/${m.tournamentId}/${m.matchId}`)"
          />
        </section>
      </template>
      <template v-else>
        <p
          v-if="!player.results.length"
          class="cm-muted"
        >
          No results yet.
        </p>
        <div class="cm-stack">
          <MatchCard
            v-for="m in player.results"
            :key="m.matchId"
            :match="m"
            @click="openResult(m)"
          />
        </div>
      </template>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.day + .day {
  margin-top: 24px;
}
.day-label {
  font-size: 22px;
  margin: 0;
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonButton, IonContent, IonHeader, IonPage, IonRefresher, IonRefresherContent, IonSpinner, IonTitle, IonToolbar, onIonViewWillEnter } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { useSessionStore } from '../../stores/session';
import { routeForPush } from '../../logic/alerts';
import { confirm } from '../../native/feedback';

const route = useRoute();
const router = useRouter();
const player = usePlayerStore();
const session = useSessionStore();
const offerAlerts = ref(false);

const next = computed(() => player.next);
const later = computed(() => player.upcomingGroups.flatMap((g) => g.matches).filter((m) => m !== next.value).slice(0, 3));

const load = async (): Promise<void> => {
  await Promise.all([player.loadMatches(), player.loadNotifications()]);
  offerAlerts.value = await player.shouldOfferAlerts();
  // Opened from a venue check-in QR: go straight to check-in for the next match in that tournament.
  const venue = typeof route.query.venue === 'string' ? route.query.venue : null;
  const tournamentId = typeof route.query.checkIn === 'string' ? route.query.checkIn : null;
  if (venue && tournamentId) {
    const target = player.matches.find((m) => m.tournamentId === tournamentId && m.checkInOpen);
    if (target) await router.replace({ path: `/tabs/check-in/${target.tournamentId}/${target.matchId}`, query: { venue } });
  }
};

onIonViewWillEnter(() => void load());

const refresh = async (event: CustomEvent): Promise<void> => {
  await load();
  (event.target as unknown as { complete: () => void }).complete();
};

// Push permission is asked after the first registration, with the reason first. Never on first launch.
const askAlerts = async (): Promise<void> => {
  const ok = await confirm('Get court alerts?', 'We tell you when your court is ready, when you are next up and when check-in opens. You can mute each one in Me.', 'Turn on', 'Not now');
  offerAlerts.value = false;
  if (ok) await player.enableAlerts((data) => void router.push(routeForPush(data)));
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar><ion-title>Today</ion-title></ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <ion-refresher
        slot="fixed"
        @ion-refresh="refresh"
      >
        <ion-refresher-content />
      </ion-refresher>
      <h1 class="cm-page-title">
        Hi{{ session.displayName ? `, ${session.displayName.split(' ')[0]}` : '' }}
      </h1>

      <div
        v-if="player.loading && !player.matches.length"
        class="ion-text-center"
      >
        <ion-spinner />
      </div>
      <p
        v-else-if="player.matchesUnavailable"
        class="cm-card"
      >
        Your match list is coming soon to this server. Check the tournament page for your schedule.
      </p>
      <p
        v-else-if="player.loadError"
        class="cm-card"
      >
        {{ player.loadError }}
      </p>

      <div
        v-else
        class="cm-stack"
      >
        <MatchCard
          v-if="next"
          :match="next"
          accent
        >
          <div class="actions">
            <ion-button
              v-if="next.checkInOpen && !next.checkedIn"
              color="dark"
              :router-link="`/tabs/check-in/${next.tournamentId}/${next.matchId}`"
            >
              Check in
            </ion-button>
            <ion-button
              fill="clear"
              color="dark"
              :router-link="`/tabs/matches/${next.tournamentId}/${next.matchId}`"
            >
              Details
            </ion-button>
          </div>
        </MatchCard>
        <p
          v-else
          class="cm-card"
        >
          No matches coming up. When the organizer schedules yours, it shows here.
        </p>

        <section
          v-if="offerAlerts"
          class="cm-card cm-stack"
        >
          <strong>Know when your court is ready</strong>
          <ion-button
            expand="block"
            @click="askAlerts"
          >
            Turn on alerts
          </ion-button>
        </section>

        <template v-if="later.length">
          <h2 class="section">
            Later
          </h2>
          <MatchCard
            v-for="m in later"
            :key="m.matchId"
            :match="m"
            @click="router.push(`/tabs/matches/${m.tournamentId}/${m.matchId}`)"
          />
        </template>
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
.section {
  font-size: 20px;
  margin: 20px 0 0;
}
</style>

<script setup lang="ts">
import { computed } from 'vue';
import { IonBadge, IonIcon, IonLabel, IonPage, IonRouterOutlet, IonTabBar, IonTabButton, IonTabs } from '@ionic/vue';
import { calendarOutline, personCircleOutline, stopwatchOutline, tennisballOutline } from 'ionicons/icons';
import { usePlayerStore } from '../stores/player';
import { useSessionStore } from '../stores/session';

const session = useSessionStore();
const player = usePlayerStore();

// At most four tabs. Players get Today and Matches; scorers get Score; everyone gets Me (with alerts).
const tabs = computed(() => [
  ...(session.isPlayer
    ? [
        { tab: 'today', href: '/tabs/today', label: 'Today', icon: tennisballOutline },
        { tab: 'matches', href: '/tabs/matches', label: 'Matches', icon: calendarOutline },
      ]
    : []),
  ...(session.isScorer ? [{ tab: 'score', href: '/tabs/score', label: 'Score', icon: stopwatchOutline }] : []),
  { tab: 'me', href: '/tabs/me', label: 'Me', icon: personCircleOutline },
]);
</script>

<template>
  <ion-page>
    <ion-tabs>
      <ion-router-outlet />
      <ion-tab-bar slot="bottom">
        <ion-tab-button
          v-for="t in tabs"
          :key="t.tab"
          :tab="t.tab"
          :href="t.href"
        >
          <ion-icon
            :icon="t.icon"
            aria-hidden="true"
          />
          <ion-label>{{ t.label }}</ion-label>
          <ion-badge
            v-if="t.tab === 'me' && player.unread > 0"
            color="warning"
          >
            {{ player.unread }}
          </ion-badge>
        </ion-tab-button>
      </ion-tab-bar>
    </ion-tabs>
  </ion-page>
</template>

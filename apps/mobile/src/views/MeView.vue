<script setup lang="ts">
import { onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { IonButton, IonContent, IonHeader, IonItem, IonLabel, IonList, IonListHeader, IonNote, IonPage, IonTitle, IonToggle, IonToolbar } from '@ionic/vue';
import { usePlayerStore } from '../stores/player';
import { useSessionStore } from '../stores/session';
import { ALERTS } from '../logic/alerts';
import { confirm, toast } from '../native/feedback';
import type { AlertType } from '../services/mobileEndpoints';

const router = useRouter();
const session = useSessionStore();
const player = usePlayerStore();

onMounted(() => {
  if (session.isPlayer) void Promise.all([player.loadPreferences(), player.loadNotifications()]);
});

const toggle = async (type: AlertType, event: CustomEvent<{ checked: boolean }>): Promise<void> => {
  try {
    await player.setPreference(type, event.detail.checked);
  } catch {
    await toast('Could not save that setting. Try again.', 'danger');
  }
};

const togglePush = async (event: CustomEvent<{ checked: boolean }>): Promise<void> => {
  try {
    await player.setPush(event.detail.checked);
  } catch {
    await toast('Could not save that setting. Try again.', 'danger');
  }
};

const signOut = async (): Promise<void> => {
  if (!(await confirm('Sign out?', 'Alerts stop on this phone until you sign in again.', 'Sign out'))) return;
  await player.unregisterDevice();
  await session.signOut();
  await router.replace(session.isScorer ? '/tabs/score' : '/welcome');
};

const endPin = async (tournamentId: string): Promise<void> => {
  if (!(await confirm('Stop scoring here?', 'Points not yet synced stay on this phone and send after you enter the PIN again.', 'Stop'))) return;
  await session.forgetPin(tournamentId);
  if (session.isGuest) await router.replace('/welcome');
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar><ion-title>Me</ion-title></ion-toolbar>
    </ion-header>
    <ion-content>
      <div class="ion-padding">
        <h1 class="cm-page-title">
          {{ session.displayName || 'Scorer' }}
        </h1>
        <p
          v-if="session.user"
          class="cm-muted"
        >
          {{ session.user.email }}
        </p>
      </div>

      <template v-if="session.isPlayer">
        <ion-list>
          <ion-list-header><ion-label>Alerts</ion-label></ion-list-header>
          <ion-item
            v-for="n in player.notifications.slice(0, 10)"
            :key="n.id"
            button
            @click="player.markRead(n.id)"
          >
            <ion-label>
              <h3 :class="{ unread: !n.read }">
                {{ n.title }}
              </h3>
              <p>{{ n.message }}</p>
            </ion-label>
            <ion-note slot="end">
              {{ new Date(n.createdAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) }}
            </ion-note>
          </ion-item>
          <ion-item
            v-if="!player.notifications.length"
            lines="none"
          >
            <ion-label class="cm-muted">
              No alerts yet.
            </ion-label>
          </ion-item>
        </ion-list>

        <ion-list>
          <ion-list-header><ion-label>Tell me when</ion-label></ion-list-header>
          <ion-item>
            <ion-toggle
              :checked="player.preferences.push"
              @ion-change="togglePush($event)"
            >
              <ion-label><h3>Push alerts on this account</h3></ion-label>
            </ion-toggle>
          </ion-item>
          <ion-item
            v-for="a in ALERTS"
            :key="a.type"
          >
            <ion-toggle
              :checked="player.preferences.types[a.type]"
              :disabled="!player.preferences.push"
              @ion-change="toggle(a.type, $event)"
            >
              <ion-label>
                <h3>{{ a.label }}</h3>
                <p>{{ a.when }}</p>
              </ion-label>
            </ion-toggle>
          </ion-item>
        </ion-list>
      </template>

      <ion-list v-if="Object.keys(session.pinSessions).length">
        <ion-list-header><ion-label>Scoring on this phone</ion-label></ion-list-header>
        <ion-item
          v-for="s in Object.values(session.pinSessions)"
          :key="s.tournamentId"
        >
          <ion-label>{{ s.tournamentName ?? s.tournamentId }}</ion-label>
          <ion-button
            slot="end"
            fill="clear"
            color="danger"
            @click="endPin(s.tournamentId)"
          >
            Stop
          </ion-button>
        </ion-item>
      </ion-list>

      <div class="ion-padding cm-stack">
        <ion-button
          v-if="session.isPlayer"
          expand="block"
          fill="outline"
          color="medium"
          @click="signOut"
        >
          Sign out
        </ion-button>
        <ion-button
          v-else
          expand="block"
          router-link="/sign-in"
        >
          Sign in as a player
        </ion-button>
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.unread {
  font-weight: 700;
}
</style>

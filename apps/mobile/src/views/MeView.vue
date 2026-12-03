<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { IonButton, IonContent, IonHeader, IonItem, IonLabel, IonList, IonListHeader, IonNote, IonPage, IonTitle, IonToggle, IonToolbar } from '@ionic/vue';
import { usePlayerStore } from '../stores/player';
import { useSessionStore } from '../stores/session';
import { ALERTS, routeForPush } from '../logic/alerts';
import { confirm, confirmTyped, toast } from '../native/feedback';
import type { AlertType } from '../services/mobileEndpoints';

const router = useRouter();
const session = useSessionStore();
const player = usePlayerStore();

onMounted(() => {
  if (session.isPlayer) void Promise.all([player.loadPreferences(), player.loadNotifications(), player.loaded ? Promise.resolve() : player.loadMatches()]);
});

/** "Linked to your entry in Summit Grand Prix" or null when the account has no linked entry. */
const linkedTo = computed(() => {
  const names = [...new Set(player.entries.map((e) => e.tournamentName))];
  if (names.length === 0) return player.matches.length > 0 ? 'Linked to your player entry' : null;
  return `Linked to your ${names.length === 1 ? 'entry' : 'entries'} in ${names.join(', ')}`;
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

/** An alert opens its match card (or Today), like the push it came from, and counts as read. */
const openAlert = async (id: string, data: Record<string, unknown> | undefined): Promise<void> => {
  void player.markRead(id);
  await router.push(routeForPush(data));
};

const signOut = async (): Promise<void> => {
  if (!(await confirm('Sign out?', 'Alerts stop on this phone until you sign in again.', 'Sign out'))) return;
  await player.unregisterDevice();
  await session.signOut();
  await router.replace(session.isScorer ? '/tabs/score' : '/welcome');
};

/** Store-required account deletion. Typing DELETE confirms; a last owner or admin is told what to hand over. */
const deleteAccount = async (): Promise<void> => {
  const ok = await confirmTyped(
    'Delete your account?',
    'This deletes your sign-in, profile, alerts and staff roles. Past results keep your name. It cannot be undone.',
    'DELETE',
    'Delete',
  );
  if (!ok) return;
  const result = await player.deleteAccount();
  if (!result.deleted) {
    const names = result.blockers.map((b) => b.name).join(', ');
    await toast(names ? `Add another owner or admin to ${names} first, on the web.` : result.message, 'warning', 5000);
    return;
  }
  await session.signOut();
  await toast('Your account was deleted.', 'success');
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
        <ion-list data-testid="me-player-profile">
          <ion-list-header><ion-label>Player profile</ion-label></ion-list-header>
          <ion-item lines="none">
            <ion-label class="ion-text-wrap">
              <h3>{{ linkedTo ?? 'Not linked' }}</h3>
              <p v-if="!linkedTo">
                Your club may have entered you with a different email. Enter the player code from your check-in slip.
              </p>
            </ion-label>
          </ion-item>
          <ion-item lines="none">
            <ion-button
              expand="block"
              :fill="linkedTo ? 'outline' : 'solid'"
              class="tall"
              router-link="/link"
            >
              Enter player code
            </ion-button>
          </ion-item>
        </ion-list>

        <ion-list>
          <ion-list-header>
            <ion-label>Alerts</ion-label>
            <ion-button
              v-if="player.unread > 0"
              size="small"
              fill="clear"
              @click="player.markAllRead()"
            >
              Mark all read
            </ion-button>
          </ion-list-header>
          <ion-item
            v-for="n in player.notifications.slice(0, 10)"
            :key="n.id"
            button
            @click="openAlert(n.id, n.data)"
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
          v-if="session.isPlayer"
          expand="block"
          fill="clear"
          color="danger"
          data-testid="me-delete-account"
          @click="deleteAccount"
        >
          Delete account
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
.tall {
  min-height: 48px;
  width: 100%;
}
</style>

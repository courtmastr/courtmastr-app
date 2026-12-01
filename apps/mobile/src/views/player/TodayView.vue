<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { IonButton, IonContent, IonHeader, IonPage, IonRefresher, IonRefresherContent, IonSkeletonText, IonTitle, IonToolbar, onIonViewWillEnter } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { useSessionStore } from '../../stores/session';
import { routeForPush } from '../../logic/alerts';
import { canCheckIn } from '../../logic/myMatches';
import { greetingName } from '../../logic/codes';
import { confirm } from '../../native/feedback';

const route = useRoute();
const router = useRouter();
const player = usePlayerStore();
const session = useSessionStore();
const offerAlerts = ref(false);

const next = computed(() => player.next);
const firstName = computed(() => greetingName(session.me?.user.displayName ?? session.user?.displayName, session.user?.email));
const email = computed(() => session.user?.email ?? 'your account');
/** Linked to at least one entry (or a match) of a tournament. */
const linked = computed(() => player.entries.length > 0 || player.matches.length > 0 || player.leagueSessions.length > 0);
/** A roster-only league player has no entry card, so the league card speaks for them. */
const showEntered = computed(() => player.entries.length > 0 || player.leagueSessions.length === 0);
const dayLabel = (day: string): string => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};
/** The tournaments named in the "entered, nothing scheduled" state. */
const enteredTournaments = computed(() => [...new Set(player.entries.map((e) => e.tournamentName))].join(', '));
const later = computed(() => player.upcomingGroups.flatMap((g) => g.matches).filter((m) => m !== next.value).slice(0, 3));

const load = async (): Promise<void> => {
  await Promise.all([player.loadMatches(), player.loadNotifications()]);
  offerAlerts.value = await player.shouldOfferAlerts();
  // Opened from a venue check-in QR: go straight to check-in for the next match in that tournament.
  const venue = typeof route.query.venue === 'string' ? route.query.venue : null;
  const tournamentId = typeof route.query.checkIn === 'string' ? route.query.checkIn : null;
  if (venue && tournamentId) {
    const target = player.matches.find((m) => m.tournamentId === tournamentId && canCheckIn(m));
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
        Hi{{ firstName ? `, ${firstName}` : '' }}
      </h1>

      <div
        v-if="player.loading && !player.loaded"
        class="cm-card"
        aria-label="Loading your matches"
      >
        <ion-skeleton-text
          animated
          style="width: 70%"
        />
        <ion-skeleton-text
          animated
          style="width: 90%"
        />
        <ion-skeleton-text
          animated
          style="width: 50%"
        />
      </div>
      <p
        v-else-if="player.loadError"
        class="cm-card body"
      >
        Could not load your matches. Pull down to try again.
      </p>

      <section
        v-else-if="!linked"
        class="cm-card cm-stack"
        data-testid="today-not-linked"
      >
        <h2 class="state-title">
          No matches yet
        </h2>
        <p class="body">
          We could not find a player entry for {{ email }}. If your club entered you with a different email, ask the organizer to add this one, or enter the player code from your check-in slip.
        </p>
        <ion-button
          expand="block"
          class="tall"
          router-link="/link"
        >
          Enter player code
        </ion-button>
        <ion-button
          expand="block"
          fill="clear"
          class="tall"
          router-link="/welcome"
        >
          Find a tournament
        </ion-button>
      </section>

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
              v-if="canCheckIn(next)"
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
        <section
          v-else-if="showEntered"
          class="cm-card cm-stack"
          data-testid="today-entered"
        >
          <p
            v-if="enteredTournaments"
            class="body"
          >
            You are entered in {{ enteredTournaments }}. Your first match time shows here when the schedule is published.
          </p>
          <p
            v-else
            class="body"
          >
            No matches coming up. When the organizer schedules yours, it shows here.
          </p>
          <div
            v-for="e in player.entries"
            :key="e.registrationId"
            class="entry"
          >
            <div>
              <strong>{{ e.categoryName }}</strong>
              <div
                v-if="e.partnerName"
                class="cm-muted"
              >
                {{ e.partnerPresent ? `Your partner ${e.partnerName} is here` : `With ${e.partnerName}` }}
              </div>
            </div>
            <span
              class="chip"
              :class="{ 'chip--in': e.checkedIn }"
            >{{ e.checkedIn ? 'Checked in' : 'Entered' }}</span>
          </div>
        </section>

        <section
          v-for="card in player.leagueCards"
          :key="`${card.session.tournamentId}:${card.session.sessionId}`"
          class="cm-card cm-stack"
          data-testid="today-league-session"
        >
          <div>
            <strong>{{ card.session.sessionName }}</strong>
            <div class="cm-muted">
              {{ card.session.tournamentName }} · {{ dayLabel(card.session.day) }}
            </div>
          </div>
          <span
            class="chip"
            :class="{ 'chip--in': card.session.inLineup }"
            data-testid="today-league-status"
          >{{ card.status }}</span>
          <MatchCard
            v-for="m in card.fixtures"
            :key="m.matchId"
            :match="m"
            @click="router.push(`/tabs/matches/${m.tournamentId}/${m.matchId}`)"
          />
        </section>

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
.state-title {
  font-size: 20px;
  margin: 0;
}
.body {
  font-size: 16px;
  line-height: 1.45;
}
.tall {
  min-height: 48px;
}
.entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 16px;
}
.chip {
  align-self: flex-start;
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 14px;
  background: rgba(255, 255, 255, 0.12);
}
.chip--in {
  background: #15803d;
  color: #fff;
}
.section {
  font-size: 20px;
  margin: 20px 0 0;
}
</style>

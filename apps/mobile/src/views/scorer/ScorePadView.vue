<script setup lang="ts">
// The score pad. No chrome while a match is live: a thin status strip, two halves that are the buttons, and the
// controls in the thumb zone at the bottom. Points are saved on the phone first and synced in order; the chip
// always says whether they are saved, queued or need a new PIN.
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { actionSheetController, IonButton, IonContent, IonIcon, IonPage, IonSpinner, onIonViewDidEnter, onIonViewWillLeave } from '@ionic/vue';
import { closeOutline, ellipsisHorizontal, arrowUndoOutline, swapHorizontalOutline } from 'ionicons/icons';
import { PinRequiredError, useScorerStore } from '../../stores/scorer';
import { useSessionStore } from '../../stores/session';
import { scoreLine, type Side } from '../../logic/scorePad';
import { confirm, toast } from '../../native/feedback';
import { keepAwake } from '../../native/device';
import { isApiError } from '../../services/api';

const route = useRoute();
const router = useRouter();
const scorer = useScorerStore();
const session = useSessionStore();

const tournamentId = computed(() => String(route.params.tournamentId));
const matchId = computed(() => String(route.params.matchId));
const loading = ref(true);
const loadError = ref<string | null>(null);
const asking = ref(false);
/** The decided game we already asked about, so the prompt shows once per game. */
const askedFor = ref<string | null>(null);

const view = computed(() => scorer.view);
const match = computed(() => scorer.displayMatch);
const notStarted = computed(() => match.value !== null && (match.value.status === 'scheduled' || match.value.status === 'ready'));
const isPinScorer = computed(() => Boolean(session.pinSessions[tournamentId.value]));
const winnerName = computed(() => {
  const m = match.value;
  if (!m?.winnerId) return null;
  return m.winnerId === m.participant1Id ? m.participant1Name : m.winnerId === m.participant2Id ? m.participant2Name : null;
});

const toPin = async (): Promise<void> => {
  await router.push({ path: '/scorer/pin', query: { tournamentId: tournamentId.value, return: route.fullPath } });
};

const report = async (err: unknown, fallback: string): Promise<void> => {
  if (err instanceof PinRequiredError) return toPin();
  console.error(`${fallback}:`, err);
  await toast(isApiError(err) ? err.userMessage : fallback, 'danger', 3500);
};

const load = async (): Promise<void> => {
  loading.value = true;
  loadError.value = null;
  try {
    await scorer.open(tournamentId.value, matchId.value);
  } catch (err) {
    if (err instanceof PinRequiredError) return toPin();
    console.error('Error opening the match:', err);
    loadError.value = isApiError(err) ? err.userMessage : 'Could not open this match.';
  } finally {
    loading.value = false;
  }
};

onIonViewDidEnter(() => {
  void keepAwake(true);
  void load();
});
onIonViewWillLeave(() => {
  void keepAwake(false);
  scorer.close();
});
onBeforeUnmount(() => void keepAwake(false));

const askGame = async (): Promise<void> => {
  const v = view.value;
  if (!v?.gameDecided || asking.value) return;
  const key = `${matchId.value}:${v.gameNumber}:${v.gameDecided.score}`;
  if (askedFor.value === key) return;
  askedFor.value = key;
  asking.value = true;
  try {
    const label = v.matchPoint ? 'Match' : `Game ${v.gameNumber}`;
    const ok = await confirm(`${label} to ${v.gameDecided.winnerName}, ${v.gameDecided.score}?`, v.matchPoint ? 'This ends the match and sends the result.' : 'The next game starts at 0-0. Change ends after this game.', 'Confirm', 'Undo last point');
    if (!ok) {
      await scorer.undo();
      askedFor.value = null;
      return;
    }
    const result = await scorer.closeGame();
    if (!result.matchCompleted) {
      scorer.swapEnds();
      await toast('Change ends. Sides swapped on the pad.', 'medium');
    }
  } catch (err) {
    askedFor.value = null;
    await report(err, 'Could not close the game');
  } finally {
    asking.value = false;
  }
};

// Ask at game point as soon as the pad shows a decided game (also after a reload or another device's point).
watch(
  () => view.value?.gameDecided?.score,
  (score) => {
    if (score) void askGame();
  },
);

const tap = async (side: Side): Promise<void> => {
  if (asking.value || !view.value || view.value.gameDecided) return;
  const result = await scorer.tap(side);
  if (!result.accepted) {
    if (result.reason) await toast(result.reason, 'warning', 1500);
    return;
  }
  if (result.changeEnds) {
    const ok = await confirm('Change ends', 'The leader reached the interval in the deciding game.', 'Swap sides', 'Not now');
    if (ok) scorer.swapEnds();
  }
};

const undo = async (): Promise<void> => {
  const result = await scorer.undo();
  if (!result.accepted && result.reason) await toast(result.reason, 'medium', 1500);
};

const start = async (): Promise<void> => {
  try {
    await scorer.start();
  } catch (err) {
    await report(err, 'Could not start the match');
  }
};

const more = async (): Promise<void> => {
  const v = view.value;
  if (!v) return;
  const buttons = [
    { text: 'Swap sides', handler: (): void => scorer.swapEnds() },
    { text: `Undo a point for ${v.left.name}`, handler: (): void => void scorer.undo(v.left.side) },
    { text: `Undo a point for ${v.right.name}`, handler: (): void => void scorer.undo(v.right.side) },
    ...(!isPinScorer.value
      ? [
          { text: `Walkover to ${v.left.name}`, role: 'destructive', handler: (): void => void walkover(v.left.side, v.left.name) },
          { text: `Walkover to ${v.right.name}`, role: 'destructive', handler: (): void => void walkover(v.right.side, v.right.name) },
        ]
      : []),
    { text: 'Leave the pad', handler: (): void => void leave() },
    { text: 'Cancel', role: 'cancel' },
  ];
  const sheet = await actionSheetController.create({ header: 'More', buttons });
  await sheet.present();
};

const walkover = async (side: Side, name: string): Promise<void> => {
  if (!(await confirm(`Walkover to ${name}?`, 'The other side did not play. This ends the match.', 'Record walkover'))) return;
  try {
    await scorer.walkover(side, 'no_show');
  } catch (err) {
    await report(err, 'Could not record the walkover');
  }
};

const leave = async (): Promise<void> => {
  if (scorer.pending > 0 && !(await confirm('Points still saving', 'They stay on this phone and sync when you have signal. Leave the pad?', 'Leave'))) return;
  await router.replace(`/tabs/score/${tournamentId.value}`);
};

const nextOnCourt = async (): Promise<void> => {
  const courtId = match.value?.courtId;
  if (!courtId) return leave();
  try {
    const next = await scorer.matchForCourt(tournamentId.value, courtId);
    if (next && next !== matchId.value) await router.replace(`/score/${tournamentId.value}/${next}`);
    else await toast('No other match is waiting on this court yet.', 'medium');
  } catch (err) {
    await report(err, 'Could not load the next match');
  }
};
</script>

<template>
  <ion-page>
    <ion-content
      :scroll-y="false"
      class="pad-content"
    >
      <div
        v-if="loading && !view"
        class="center"
      >
        <ion-spinner name="crescent" />
      </div>
      <div
        v-else-if="loadError && !view"
        class="center"
      >
        <p>{{ loadError }}</p>
        <ion-button @click="load">
          Try again
        </ion-button>
        <ion-button
          fill="clear"
          @click="leave"
        >
          Back to courts
        </ion-button>
      </div>

      <div
        v-else-if="view && match"
        class="pad"
      >
        <header class="strip">
          <button
            class="icon-btn"
            aria-label="Leave the pad"
            @click="leave"
          >
            <ion-icon :icon="closeOutline" />
          </button>
          <div class="where">
            <strong>{{ view.finished ? 'Final' : `Game ${view.gameNumber}` }}</strong>
            <span class="cm-muted">{{ match.courtName ?? '' }}{{ match.categoryName ? ` · ${match.categoryName}` : '' }}</span>
          </div>
          <button
            class="chip"
            :class="`chip-${scorer.chip.tone}`"
            :aria-label="`Sync: ${scorer.chip.label}`"
            @click="scorer.chip.tone === 'auth' ? toPin() : undefined"
          >
            {{ scorer.chip.label }}
          </button>
        </header>

        <div
          v-if="scorer.notice"
          class="notice"
          role="status"
        >
          <span>{{ scorer.notice }}</span>
          <button
            class="link"
            @click="scorer.clearNotice()"
          >
            OK
          </button>
        </div>

        <!-- Before the first serve: confirm the players, one tap starts the match. -->
        <section
          v-if="notStarted"
          class="confirm cm-stack"
        >
          <h1 class="cm-page-title">
            Ready to play?
          </h1>
          <p class="names">
            <strong>{{ view.left.name }}</strong><span class="cm-muted">vs</span><strong>{{ view.right.name }}</strong>
          </p>
          <p class="cm-muted">
            Best of {{ view.config.gamesPerMatch }}, games to {{ view.config.pointsToWin }}.
          </p>
          <ion-button
            expand="block"
            size="large"
            color="warning"
            :disabled="scorer.busy"
            @click="start"
          >
            Start match
          </ion-button>
        </section>

        <!-- Match over: summary and the next match on this court. -->
        <section
          v-else-if="view.finished"
          class="confirm cm-stack"
        >
          <h1 class="cm-page-title">
            {{ winnerName ? `${winnerName} wins` : 'Match complete' }}
          </h1>
          <p class="cm-display line">
            {{ scoreLine(match.scores) || match.score }}
          </p>
          <p class="cm-muted">
            {{ scorer.pending > 0 ? 'Saving the last points…' : 'Result sent.' }}
          </p>
          <ion-button
            expand="block"
            size="large"
            color="warning"
            @click="nextOnCourt"
          >
            Next match on this court
          </ion-button>
          <ion-button
            expand="block"
            fill="clear"
            @click="leave"
          >
            Done
          </ion-button>
        </section>

        <template v-else>
          <div class="halves">
            <button
              v-for="half in [view.left, view.right]"
              :key="half.side"
              class="half"
              :class="{ leading: half.points > (half === view.left ? view.right.points : view.left.points) }"
              :aria-label="`Point to ${half.name}, now ${half.points}`"
              :disabled="asking || Boolean(view.gameDecided)"
              @click="tap(half.side)"
            >
              <span class="name">{{ half.name }}</span>
              <span
                class="games"
                :aria-label="`${half.gamesWon} games won`"
              >
                <i
                  v-for="g in Math.ceil(view.config.gamesPerMatch / 2)"
                  :key="g"
                  :class="{ won: g <= half.gamesWon }"
                />
              </span>
              <span class="points cm-display">{{ half.points }}</span>
            </button>
          </div>
          <p
            v-if="view.completedGames.length"
            class="history cm-muted"
          >
            {{ scoreLine(view.completedGames) }}
          </p>
        </template>

        <footer class="controls">
          <button
            class="ctl"
            :disabled="!scorer.canUndo || view.finished"
            @click="undo"
          >
            <ion-icon :icon="arrowUndoOutline" /><span>Undo</span>
          </button>
          <button
            class="ctl"
            :disabled="view.finished"
            @click="scorer.swapEnds()"
          >
            <ion-icon :icon="swapHorizontalOutline" /><span>Swap</span>
          </button>
          <button
            class="ctl"
            :disabled="view.finished || notStarted"
            @click="more"
          >
            <ion-icon :icon="ellipsisHorizontal" /><span>More</span>
          </button>
        </footer>
      </div>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.pad-content {
  --background: var(--cm-bg);
}
.center {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  height: 100%;
  padding: 24px;
  text-align: center;
}
.pad {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: calc(env(safe-area-inset-top) + 6px) 10px calc(env(safe-area-inset-bottom) + 8px);
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
}
.strip {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}
.where {
  flex: 1;
  display: flex;
  flex-direction: column;
  line-height: 1.15;
  min-width: 0;
}
.where span {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.icon-btn {
  width: 44px;
  height: 44px;
  border-radius: 22px;
  background: var(--cm-surface);
  color: var(--cm-text);
  font-size: 24px;
  display: grid;
  place-items: center;
}
.chip {
  min-height: 32px;
  padding: 0 12px;
  border-radius: 16px;
  font-size: 13px;
  font-weight: 700;
}
.chip-synced {
  background: #0f2a1a;
  color: var(--cm-green);
}
.chip-queued,
.chip-offline {
  background: #2a1e05;
  color: var(--cm-amber);
}
.chip-auth {
  background: #2c0e0e;
  color: #fca5a5;
}
.notice {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--cm-surface-2);
  border: 1px solid var(--cm-amber);
  font-size: 14px;
}
.notice span {
  flex: 1;
}
.link {
  background: none;
  color: var(--cm-blue-soft);
  font-weight: 700;
  min-height: 44px;
  min-width: 44px;
}
.halves {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 10px;
  min-height: 0;
}
/* The whole half is the button: about 170 x 400 px on a 360 px phone. No animation on tap. */
.half {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  padding: 16px 8px 20px;
  border-radius: 20px;
  background: var(--cm-surface);
  border: 2px solid var(--cm-line);
  color: var(--cm-text);
  min-height: 330px;
}
.half:active {
  background: var(--cm-surface-2);
}
.half.leading {
  border-color: var(--cm-blue);
}
.half:disabled {
  opacity: 0.55;
}
.name {
  font-size: 17px;
  font-weight: 700;
  text-align: center;
  line-height: 1.2;
  max-height: 3.6em;
  overflow: hidden;
}
.games {
  display: flex;
  gap: 6px;
}
.games i {
  width: 10px;
  height: 10px;
  border-radius: 5px;
  border: 2px solid var(--cm-muted);
}
.games i.won {
  background: var(--cm-amber);
  border-color: var(--cm-amber);
}
.points {
  font-size: clamp(96px, 30vw, 168px);
  font-weight: 800;
  line-height: 0.9;
  font-variant-numeric: tabular-nums;
}
.history {
  text-align: center;
  margin: 8px 0 0;
  font-size: 15px;
}
.confirm {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  padding: 8px 6px 16px;
}
.names {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 22px;
}
.line {
  font-size: 34px;
  font-weight: 700;
}
.controls {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin-top: 10px;
}
.ctl {
  min-height: 56px;
  border-radius: 16px;
  background: var(--cm-surface);
  color: var(--cm-text);
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  font-size: 16px;
  font-weight: 600;
}
.ctl ion-icon {
  font-size: 22px;
}
.ctl:disabled {
  opacity: 0.4;
}
</style>

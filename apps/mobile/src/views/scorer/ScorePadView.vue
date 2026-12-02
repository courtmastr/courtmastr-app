<script setup lang="ts">
// The score pad. No chrome while a match is live: a thin status strip, two halves that are the buttons, and the
// controls in the thumb zone at the bottom. Points are saved on the phone first and synced in order; the chip
// always says whether they are saved, queued or need a new PIN.
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { actionSheetController, alertController, IonButton, IonContent, IonIcon, IonPage, IonSpinner, onIonViewDidEnter, onIonViewWillLeave } from '@ionic/vue';
import { closeOutline, ellipsisHorizontal, arrowUndoOutline, swapHorizontalOutline } from 'ionicons/icons';
import { PinRequiredError, useScorerStore } from '../../stores/scorer';
import { useSessionStore } from '../../stores/session';
import { formatScoreLine, hasPlayStarted, type EarlyEndOutcome } from '@courtmastr/domain';
import { courtLabel, partnersOf, resultLine, scoreLine, type Side } from '../../logic/scorePad';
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

const finalLine = computed(() => {
  const m = match.value;
  if (!m) return '';
  const winner: Side | null = m.winnerId ? (m.winnerId === m.participant2Id ? 'participant2' : 'participant1') : null;
  return resultLine(m.scores, winner, m.outcome) || m.score || '';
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

// Who serves first (#280): asked on the "Ready to play?" screen; for doubles, which partner serves.
const firstSide = ref<Side | null>(null);
const firstPlayer = ref<0 | 1 | null>(null);
const sideLabel = (side: Side): string => (side === 'participant1' ? match.value?.participant1Name : match.value?.participant2Name)?.trim() || (side === 'participant1' ? 'Side A' : 'Side B');
const partners = (side: Side): [string, string] | null => partnersOf(sideLabel(side));
const isDoubles = computed(() => partners('participant1') !== null && partners('participant2') !== null);
const startReady = computed(() => firstSide.value !== null && (!isDoubles.value || firstPlayer.value !== null));
const pickFirstSide = (side: Side): void => {
  firstSide.value = side;
  firstPlayer.value = isDoubles.value ? null : 0;
};

const start = async (): Promise<void> => {
  if (!firstSide.value || !startReady.value) return;
  try {
    await scorer.start({ side: firstSide.value, player: firstPlayer.value ?? 0 });
  } catch (err) {
    await report(err, 'Could not start the match');
  }
};

/** "Serving" or "Serving: A. Lee" on the serving half; empty elsewhere. */
const servingLabel = (side: Side): string => {
  const state = scorer.serve;
  if (!state || state.servingSide !== side) return '';
  const pair = partners(side);
  return pair ? `Serving: ${pair[state.serverPlayer]}` : 'Serving';
};

const pickServerPlayer = async (side: Side): Promise<void> => {
  const pair = partners(side);
  if (!pair) {
    scorer.setServer(side, 0);
    return;
  }
  const sheet = await actionSheetController.create({
    header: 'Server',
    buttons: [
      { text: pair[0], handler: (): void => scorer.setServer(side, 0) },
      { text: pair[1], handler: (): void => scorer.setServer(side, 1) },
      { text: 'Cancel', role: 'cancel' },
    ],
  });
  await sheet.present();
};

/** The server is not known on this phone (it joined mid-game): ask once. */
const askServer = async (): Promise<void> => {
  const v = view.value;
  if (!v) return;
  const sheet = await actionSheetController.create({
    header: 'Who is serving now?',
    buttons: [
      ...[v.left, v.right].map((half) => ({ text: half.name, handler: (): void => void pickServerPlayer(half.side) })),
      { text: 'Cancel', role: 'cancel' },
    ],
  });
  await sheet.present();
};

/** An Ionic alert with radio choices; resolves the chosen value, or null on Cancel. */
const choose = async <T extends string>(header: string, inputs: { label: string; value: T; disabled?: boolean }[], okText: string, message?: string): Promise<T | null> => {
  const alert = await alertController.create({
    header,
    ...(message ? { message } : {}),
    inputs: inputs.map((input) => ({ type: 'radio' as const, label: input.label, value: input.value, disabled: input.disabled ?? false })),
    buttons: [
      { text: 'Cancel', role: 'cancel' },
      { text: okText, role: 'confirm' },
    ],
  });
  await alert.present();
  const { role, data } = await alert.onDidDismiss<{ values?: T }>();
  return role === 'confirm' && data?.values ? data.values : null;
};

/** "End match early" (#281): the same two questions and copy as the web pad. */
const endEarly = async (): Promise<void> => {
  const m = match.value;
  if (!m) return;
  const started = hasPlayStarted(m.scores);
  const outcome = await choose<EarlyEndOutcome>(
    'What happened?',
    [
      { label: 'Walkover: one side did not play', value: 'walkover', disabled: started },
      { label: 'Retired: one side stopped during the match', value: 'retired', disabled: !started },
    ],
    'Next',
    started ? 'Play has started, so this is a retirement.' : 'No points scored yet, so this is a walkover.',
  );
  if (!outcome) return;
  const winner = await choose<Side>('Who wins?', [
    { label: sideLabel('participant1'), value: 'participant1' },
    { label: sideLabel('participant2'), value: 'participant2' },
  ], 'Next');
  if (!winner) return;
  const winnerName = sideLabel(winner);
  const loserName = sideLabel(winner === 'participant1' ? 'participant2' : 'participant1');
  const summary = outcome === 'retired' ? `${winnerName} wins. ${loserName} retired at ${formatScoreLine(m.scores)}.` : `${winnerName} wins by walkover. No score is recorded.`;
  if (!(await confirm('End match early', summary, outcome === 'retired' ? 'Record retirement' : 'Record walkover'))) return;
  try {
    await scorer.walkover(winner, outcome === 'retired' ? 'withdrawal' : 'no_show', outcome);
    await toast(outcome === 'retired' ? `Retirement recorded. ${winnerName} wins.` : `Walkover recorded. ${winnerName} wins.`, 'success');
  } catch (err) {
    if (err instanceof PinRequiredError) return toPin();
    console.error('Could not record the result:', err);
    await toast(`Could not record the result. ${isApiError(err) ? err.userMessage : 'Please try again.'}`, 'danger', 3500);
  }
};

const more = async (): Promise<void> => {
  const v = view.value;
  if (!v) return;
  const buttons = [
    { text: 'Swap sides', handler: (): void => scorer.swapEnds() },
    { text: `Undo a point for ${v.left.name}`, handler: (): void => void scorer.undo(v.left.side) },
    { text: `Undo a point for ${v.right.name}`, handler: (): void => void scorer.undo(v.right.side) },
    // A shared PIN scores rally by rally only (PD-7); account scorers can end the match early.
    ...(!isPinScorer.value ? [{ text: 'End match early', role: 'destructive', handler: (): void => void endEarly() }] : []),
    { text: 'Leave the pad', handler: (): void => void leave() },
    { text: 'Cancel', role: 'cancel' },
  ];
  const sheet = await actionSheetController.create({ header: 'More', buttons });
  await sheet.present();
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
          <p class="cm-muted">
            Who serves first? Ask the players who won the toss.
          </p>
          <div
            class="choice"
            role="group"
            aria-label="Who serves first?"
          >
            <ion-button
              v-for="side in (['participant1', 'participant2'] as const)"
              :key="side"
              :fill="firstSide === side ? 'solid' : 'outline'"
              color="primary"
              :aria-pressed="firstSide === side"
              @click="pickFirstSide(side)"
            >
              {{ sideLabel(side) }}
            </ion-button>
          </div>
          <div
            v-if="isDoubles && firstSide"
            class="choice"
            role="group"
            aria-label="Server"
          >
            <ion-button
              v-for="(player, index) in partners(firstSide) ?? []"
              :key="player"
              :fill="firstPlayer === index ? 'solid' : 'outline'"
              color="primary"
              :aria-pressed="firstPlayer === index"
              @click="firstPlayer = index === 0 ? 0 : 1"
            >
              {{ player }}
            </ion-button>
          </div>
          <ion-button
            expand="block"
            size="large"
            color="warning"
            :disabled="scorer.busy || !startReady"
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
            {{ finalLine }}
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
              :class="{ serving: scorer.serve?.servingSide === half.side }"
              :aria-label="`Point to ${half.name}, now ${half.points}${servingLabel(half.side) ? `, ${servingLabel(half.side)}` : ''}`"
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
              <span
                class="serve-chip"
                :class="{ hidden: !servingLabel(half.side) }"
              >{{ servingLabel(half.side) || 'Serving' }}</span>
              <span class="points cm-display">{{ half.points }}</span>
              <span class="court cm-muted">{{ scorer.serve?.servingSide === half.side ? courtLabel(scorer.serve.court) : '' }}</span>
            </button>
          </div>
          <button
            v-if="!scorer.serve && !view.gameDecided"
            class="link ask-server"
            @click="askServer"
          >
            Who is serving? Tap to set the server.
          </button>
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
  color: var(--cm-red);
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
/* The outline marks the serving side only (#280); the leader is clear from the numbers. */
.half.serving {
  border-color: var(--cm-blue);
}
.serve-chip {
  font-size: 13px;
  font-weight: 700;
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--cm-blue);
  color: var(--cm-amber-ink);
}
.serve-chip.hidden {
  visibility: hidden;
}
.court {
  font-size: 14px;
  min-height: 18px;
}
.choice {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.choice ion-button {
  flex: 1 1 140px;
  min-height: 48px;
  text-transform: none;
}
.ask-server {
  display: block;
  margin: 8px auto 0;
  min-height: 44px;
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

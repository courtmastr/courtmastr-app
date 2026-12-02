<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import { usePublicTournament } from '@/composables/usePublicTournament';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { useTournamentBranding } from '@/composables/useTournamentBranding';
import { toDisplayMatch } from '@/features/public/utils/publicMatch';
import type { GameScore, Match } from '@/types';
import '../overlay.css';

interface TickerItem {
  key: string;
  courtName: string;
  state: 'live' | 'ready' | 'idle';
  participant1Name?: string;
  participant2Name?: string;
  score1?: number;
  score2?: number;
  gameNumber?: number;
}

const route = useRoute();
// The court board read model (5 s) carries each court's current and next match.
const { store: publicStore } = usePublicTournament(
  () => String(route.params.tournamentId ?? ''),
  ['courts'],
);

const speed = computed(() => route.query.speed as string | undefined);
const tournament = computed(() => publicStore.tournamentModel);
const tournamentName = computed(() => tournament.value?.name?.trim() || 'Tournament');
const tournamentInitials = computed(() => (
  tournamentName.value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((segment) => segment[0]?.toUpperCase() || '')
    .join('') || 'TM'
));
const { tournamentLogoUrl } = useTournamentBranding(tournament);

usePublicPageMetadata({
  title: 'Broadcast Overlay Ticker',
  description: 'CourtMastr ticker overlay for live court status and match score updates.',
  canonicalPath: route.path,
  noIndex: true,
});

const scrollDuration = computed(() => {
  if (speed.value === 'slow') return 90;
  if (speed.value === 'fast') return 30;
  return 60;
});

const getCurrentGame = (match: Match): GameScore => {
  if (match.scores.length === 0) {
    return {
      gameNumber: 1,
      score1: 0,
      score2: 0,
      isComplete: false,
    };
  }
  return match.scores[match.scores.length - 1];
};

const tickerItems = computed<TickerItem[]>(() => {
  if (publicStore.courts.length === 0) {
    return [
      {
        key: 'no-courts',
        courtName: 'No Courts Configured',
        state: 'idle',
      },
    ];
  }

  const tid = publicStore.tournamentId ?? '';
  return publicStore.courts.map((court): TickerItem => {
    const current = court.currentMatch ? toDisplayMatch(court.currentMatch, tid) : null;
    const liveMatch = current?.status === 'in_progress' ? current : null;

    if (liveMatch) {
      const currentGame = getCurrentGame(liveMatch);
      return {
        key: `live-${court.id}-${liveMatch.id}`,
        courtName: court.name,
        state: 'live',
        participant1Name: liveMatch.participant1Name ?? 'TBD',
        participant2Name: liveMatch.participant2Name ?? 'TBD',
        score1: currentGame.score1,
        score2: currentGame.score2,
        gameNumber: currentGame.gameNumber || 1,
      };
    }

    const readyMatch = current ?? (court.nextMatch ? toDisplayMatch(court.nextMatch, tid) : null);

    if (readyMatch) {
      return {
        key: `ready-${court.id}-${readyMatch.id}`,
        courtName: court.name,
        state: 'ready',
        participant1Name: readyMatch.participant1Name ?? 'TBD',
        participant2Name: readyMatch.participant2Name ?? 'TBD',
      };
    }

    return {
      key: `idle-${court.id}`,
      courtName: court.name,
      state: 'idle',
    };
  });
});

const duplicatedTickerItems = computed(() => [...tickerItems.value, ...tickerItems.value]);

onMounted(() => {
  document.documentElement.classList.add('overlay-page');
});

onUnmounted(() => {
  document.documentElement.classList.remove('overlay-page');
});
</script>

<template>
  <div
    class="overlay-ticker-canvas"
    data-cm-surface="dark"
  >
    <div class="overlay-ticker-bar">
      <div class="overlay-ticker-badge">
        <div class="overlay-ticker-badge__mark">
          <img
            v-if="tournamentLogoUrl"
            :src="tournamentLogoUrl"
            :alt="`${tournamentName} logo`"
            class="overlay-ticker-badge__logo"
          >
          <span
            v-else
            class="overlay-ticker-badge__fallback"
          >
            {{ tournamentInitials }}
          </span>
        </div>
        <div class="overlay-ticker-badge__copy">
          <span class="overlay-ticker-badge__event">{{ tournamentName }}</span>
          <span class="overlay-ticker-badge__state">Live Feed</span>
        </div>
      </div>
      <div class="overlay-ticker-track-wrap">
        <div
          class="overlay-ticker-track"
          :style="{ '--ticker-duration': `${scrollDuration}s` }"
        >
          <div
            v-for="(item, index) in duplicatedTickerItems"
            :key="`${item.key}-${index}`"
            class="overlay-ticker-item"
            :class="{ 'overlay-idle': item.state === 'idle' }"
          >
            <template v-if="item.state === 'live'">
              <span class="live-dot" />
              <span class="overlay-ticker-court">{{ item.courtName }}</span>
              <span class="overlay-ticker-player">{{ item.participant1Name }}</span>
              <span class="overlay-ticker-score overlay-score">
                {{ item.score1 }} <span class="overlay-ticker-dot">·</span> {{ item.score2 }}
              </span>
              <span class="overlay-ticker-player">{{ item.participant2Name }}</span>
              <span class="overlay-ticker-game">G{{ item.gameNumber }}</span>
              <span class="overlay-ticker-live-badge">LIVE</span>
            </template>

            <template v-else-if="item.state === 'ready'">
              <span class="overlay-ticker-court">{{ item.courtName }}</span>
              <span class="overlay-ticker-player">{{ item.participant1Name }}</span>
              <span class="overlay-ticker-vs">vs</span>
              <span class="overlay-ticker-player">{{ item.participant2Name }}</span>
              <span class="overlay-ticker-ready-badge">UP NEXT</span>
            </template>

            <template v-else>
              <span class="overlay-ticker-court">{{ item.courtName }}</span>
              <span class="overlay-ticker-idle-text">IDLE</span>
            </template>

            <span class="overlay-ticker-separator">│</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay-ticker-canvas {
  position: fixed;
  inset: 0;
  width: 1920px;
  height: 1080px;
  pointer-events: none;
  /* Scale down for browser preview - OBS ignores this */
  transform-origin: top left;
  transform: scale(calc(100vw / 1920));
}

@media screen and (max-width: 1920px) {
  .overlay-ticker-canvas {
    transform: scale(calc(100vw / 1920));
  }
}

.overlay-ticker-bar {
  position: fixed;
  bottom: 0;
  left: 0;
  width: 1920px;
  height: 72px;
  display: flex;
  align-items: center;
  background: var(--cm-bg);
  border-top: 3px solid var(--cm-live);
  overflow: hidden;
}

.overlay-ticker-badge {
  flex: 0 0 auto;
  height: 100%;
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 0 18px;
  border-right: 1px solid var(--cm-line);
  min-width: 296px;
}

.overlay-ticker-badge__mark {
  width: 42px;
  height: 42px;
  border-radius: 14px;
  background: var(--cm-neutral-tint);
  border: 1px solid var(--cm-line);
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.overlay-ticker-badge__logo {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: var(--cm-surface);
}

.overlay-ticker-badge__fallback {
  font-size: 0.82rem;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: var(--cm-ink);
  text-transform: uppercase;
}

.overlay-ticker-badge__copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.overlay-ticker-badge__event {
  color: var(--cm-ink);
  font-size: 0.92rem;
  font-weight: 800;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  white-space: nowrap;
}

.overlay-ticker-badge__state {
  color: var(--cm-live);
  font-size: 0.72rem;
  font-weight: 900;
  letter-spacing: 0.16em;
  text-transform: uppercase;
}

.overlay-ticker-track-wrap {
  flex: 1;
  overflow: hidden;
}

.overlay-ticker-track {
  width: max-content;
  min-width: 100%;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  animation: overlay-ticker-scroll var(--ticker-duration, 60s) linear infinite;
}

.overlay-ticker-item {
  display: inline-flex;
  align-items: center;
  gap: 14px;
  padding: 0 20px;
  font-size: 1.1rem;
  font-weight: 800;
  letter-spacing: 0.01em;
}

.overlay-ticker-court {
  color: var(--cm-live);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  font-weight: 800;
  font-size: 1.05rem;
}

.overlay-ticker-player {
  color: var(--cm-ink);
  font-weight: 700;
}

.overlay-ticker-score {
  color: var(--cm-ink);
  font-size: 1.2rem;
  font-weight: 900;
}

.overlay-ticker-dot {
  opacity: 0.7;
}

.overlay-ticker-game {
  color: var(--cm-muted);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}

.overlay-ticker-live-badge {
  color: var(--cm-live);
  text-transform: uppercase;
  letter-spacing: 0.09em;
  font-size: 0.75rem;
}

.overlay-ticker-ready-badge {
  color: var(--cm-ready);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  font-size: 0.75rem;
}

.overlay-ticker-vs {
  color: var(--cm-muted);
  text-transform: uppercase;
  font-size: 0.72rem;
  letter-spacing: 0.07em;
}

.overlay-ticker-idle-text {
  color: var(--cm-muted);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.overlay-ticker-separator {
  color: var(--cm-muted);
}

@keyframes overlay-ticker-scroll {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(-50%);
  }
}
</style>

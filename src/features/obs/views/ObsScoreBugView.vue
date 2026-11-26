<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { usePublicTournament } from '@/composables/usePublicTournament';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import BrandLogo from '@/components/common/BrandLogo.vue';
import { gamesWon, toDisplayMatch } from '@/features/public/utils/publicMatch';
import type { Match } from '@/types';

const route = useRoute();

const matchId = computed(() => route.params.matchId as string);
const tournamentId = computed(() => route.params.tournamentId as string);
const theme = computed(() => {
  const t = route.query.theme as string;
  return t === 'light' ? 'light' : 'dark';
});
const position = computed(() => {
  const p = route.query.position as string;
  if (p === 'bottom-left') return 'position-bottom-left';
  if (p === 'bottom-right') return 'position-bottom-right';
  if (p === 'top-left') return 'position-top-left';
  if (p === 'top-right') return 'position-top-right';
  return ''; // Centered bottom (default)
});

usePublicPageMetadata({
  title: 'OBS Match Score Bug',
  description: 'CourtMastr compact score bug overlay for OBS production scenes.',
  canonicalPath: route.path,
  noIndex: true,
});

// The public match read model (3 s) is polled anonymously; the overlay never needs a sign-in.
const { store: publicStore, initializing } = usePublicTournament(
  () => String(route.params.tournamentId ?? ''),
  [{ kind: 'match', matchId: String(route.params.matchId ?? '') }],
);

const loading = computed(() => initializing.value);
const error = computed<string | null>(() => {
  if (initializing.value) return null;
  if (publicStore.notFound) return 'Match not found';
  return publicStore.matches[matchId.value] ? null : 'Match not found';
});

const match = computed<Match | null>(() => {
  const pm = publicStore.matches[matchId.value];
  return pm ? toDisplayMatch(pm, publicStore.tournamentId ?? tournamentId.value) : null;
});

const p1Name = computed(() => match.value?.participant1Name ?? 'TBD');
const p2Name = computed(() => match.value?.participant2Name ?? 'TBD');

const currentGame = computed(() => {
  if (!match.value?.scores?.length) {
    return { score1: 0, score2: 0 };
  }
  const scores = match.value.scores;
  const incompleteGame = scores.find((s) => !s.isComplete);
  if (incompleteGame) {
    return incompleteGame;
  }
  return scores[scores.length - 1];
});

const gamesWon1 = computed(() => (match.value ? gamesWon(match.value).p1 : 0));
const gamesWon2 = computed(() => (match.value ? gamesWon(match.value).p2 : 0));

const isLive = computed(() => match.value?.status === 'in_progress');
const courtName = computed(() => match.value?.courtName);
const categoryName = computed(() => match.value?.categoryName);
</script>

<template>
  <div :class="['obs-score-bug', `obs-score-bug--${theme}`, position]">
    <template v-if="loading">
      <div class="score-bug-loading">
        Loading...
      </div>
    </template>

    <template v-else-if="error || !match">
      <div class="score-bug-loading">
        {{ error || 'No Match' }}
      </div>
    </template>

    <template v-else>
      <!-- Court badge -->
      <div
        v-if="courtName"
        class="score-bug-court"
      >
        {{ courtName }}
      </div>

      <!-- Left Team -->
      <div class="score-bug-team score-bug-team--left">
        <span class="score-bug-name">{{ p1Name }}</span>
        <span class="score-bug-games">{{ gamesWon1 }}</span>
        <span class="score-bug-points">{{ currentGame.score1 }}</span>
      </div>

      <!-- Center (VS or Live) -->
      <div class="score-bug-center">
        <template v-if="isLive">
          <div class="score-bug-live">
            <span class="score-bug-live-dot" />
            <span>LIVE</span>
          </div>
        </template>
        <template v-else>
          <span class="score-bug-vs">VS</span>
        </template>
      </div>

      <!-- Right Team -->
      <div class="score-bug-team score-bug-team--right">
        <span class="score-bug-points">{{ currentGame.score2 }}</span>
        <span class="score-bug-games">{{ gamesWon2 }}</span>
        <span class="score-bug-name">{{ p2Name }}</span>
      </div>

      <!-- Category info -->
      <div
        v-if="categoryName"
        class="score-bug-info"
      >
        {{ categoryName }}
      </div>
    </template>

    <div
      class="obs-courtmaster-watermark"
      aria-hidden="true"
    >
      <BrandLogo
        variant="mark-white"
        :width="16"
        :height="16"
        decorative
        class-name="obs-courtmaster-watermark__logo"
      />
      <span class="obs-courtmaster-watermark__text">CourtMastr</span>
    </div>
  </div>
</template>

<style scoped>
@import '../obs.css';
</style>

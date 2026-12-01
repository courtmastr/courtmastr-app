<script setup lang="ts">
import { ref, computed, onUnmounted, nextTick, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { gsap } from 'gsap';
import { useAuthStore } from '@/stores/auth';
import { usePublicTournament } from '@/composables/usePublicTournament';
import { api, call } from '@/services/api';
import PublicPageHeader from '@/features/public/components/snapshot/PublicPageHeader.vue';
import CategorySelector from '@/features/public/components/snapshot/CategorySelector.vue';
import ScheduleTab from '@/features/public/components/snapshot/ScheduleTab.vue';
import PoolsTab from '@/features/public/components/snapshot/PoolsTab.vue';
import StandingsTab from '@/features/public/components/snapshot/StandingsTab.vue';
import LeagueTableTab from '@/features/public/components/snapshot/LeagueTableTab.vue';
import BracketTab from '@/features/public/components/snapshot/BracketTab.vue';
import AddToHomeScreen from '@/features/public/components/snapshot/AddToHomeScreen.vue';
import { withWinnerSide } from '@/features/public/utils/publicMatch';
import { isKnockoutOnly, provisionalLabels } from '@/features/public/utils/standingsDisplay';
import { logger } from '@/utils/logger';
import type { RouteLocationRaw } from 'vue-router';
import type { MatchSnapshot, TournamentSnapshot } from '@/types';

const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();
// The published snapshot read model (public/t/{slug}/snapshot.json), polled with If-None-Match. The participant list
// resolves each match's winnerId (a registration id) to the side that won, since the snapshot carries names only.
const { store: publicStore, initializing } = usePublicTournament(() => String(route.params.slug ?? ''), ['snapshot', 'participants']);
const withWinner = (m: MatchSnapshot): MatchSnapshot => withWinnerSide(m, publicStore.participantName);

const snapshot = computed<TournamentSnapshot | null>(() => {
  const value = publicStore.snapshot;
  if (!value) return null;
  return {
    meta: { ...value.meta, pushedBy: value.meta.pushedBy ?? '' },
    categories: value.categories.map((c) => ({
      ...c,
      schedule: (c.schedule ?? []).map(withWinner),
      pools: (c.pools ?? []).map((pool) => ({ ...pool, matches: pool.matches.map(withWinner) })),
      standings: c.standings ?? [],
      bracket: c.bracket ? { rounds: c.bracket.rounds.map((r) => ({ ...r, matches: r.matches.map(withWinner) })) } : undefined,
    })),
  } as TournamentSnapshot;
});
const loading = computed(() => initializing.value && !snapshot.value);
// No public tournament, or the organizer has not published the snapshot yet.
const notFound = computed(() => !snapshot.value && (publicStore.notFound || publicStore.snapshotMissing));
const error = computed(() => (snapshot.value ? null : publicStore.error));

/** Tab ids in the URL (`?tab=bracket&category=<id>`), so any tab can be shared (#284). */
const TAB_KEYS = ['schedule', 'pools', 'standings', 'bracket'] as const;
type TabKey = (typeof TAB_KEYS)[number];
const queryString = (value: unknown): string => (typeof value === 'string' ? value : Array.isArray(value) && typeof value[0] === 'string' ? value[0] : '');
const tabFromQuery = (): number => Math.max(0, TAB_KEYS.indexOf(queryString(route.query?.tab) as TabKey));

const selectedCategoryId = ref<string>(queryString(route.query?.category));
const activeTab = ref(tabFromQuery());
const tabTransitionName = ref('tab-right');
const pageRef = ref<HTMLElement | null>(null);
const indicatorRef = ref<HTMLElement | null>(null);

let ctx: ReturnType<typeof gsap.context> | null = null;
let manifestBlobUrl: string | null = null;

/** Keeps the tab and division in the URL without adding history entries. */
const syncQuery = (): void => {
  const tab = TAB_KEYS[activeTab.value] ?? 'schedule';
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(route.query ?? {})) if (typeof value === 'string' && key !== 'tab' && key !== 'category') query[key] = value;
  if (tab !== 'schedule') query.tab = tab;
  if (selectedCategoryId.value) query.category = selectedCategoryId.value;
  if (queryString(route.query?.tab) === (query.tab ?? '') && queryString(route.query?.category) === (query.category ?? '')) return;
  void router.replace({ query });
};

const moveIndicator = (i: number): void => {
  // GSAP animate the sliding indicator (by position among the visible tabs)
  const position = Math.max(0, visibleTabs.value.findIndex((t) => t.index === i));
  if (indicatorRef.value) {
    gsap.to(indicatorRef.value, {
      x: position * 100 + '%',
      duration: 0.38,
      ease: 'back.out(1.4)',
    });
  }
};

/** Every tab, the Bracket too, renders inside the public page (#284). */
function switchTab(i: number) {
  tabTransitionName.value = i > activeTab.value ? 'tab-right' : 'tab-left';
  activeTab.value = i;
  moveIndicator(i);
  syncQuery();
}

const tabs = [
  { label: 'Schedule', icon: 'mdi-calendar' },
  { label: 'Pools', icon: 'mdi-account-group' },
  { label: 'Standings', icon: 'mdi-podium' },
  { label: 'Bracket', icon: 'mdi-tournament' },
];

const selectedCategory = computed(() =>
  snapshot.value?.categories.find((c) => c.id === selectedCategoryId.value)
);

const playsPools = computed(() => {
  const c = selectedCategory.value;
  return (c?.pools.length ?? 0) > 0 || c?.format === 'round_robin' || c?.format === 'pool_to_elimination';
});

/**
 * Tabs by format (#251, #285): Pools only for a division that plays pools; no league table (Standings) for a
 * knockout-only division. `index` stays the tab's fixed id.
 */
const visibleTabs = computed(() =>
  tabs
    .map((tab, index) => ({ ...tab, index }))
    .filter((tab) => tab.label !== 'Pools' || (selectedCategory.value?.pools.length ?? 0) > 0)
    .filter((tab) => tab.label !== 'Standings' || !isKnockoutOnly(selectedCategory.value?.format))
);

watch(visibleTabs, (list) => {
  if (!selectedCategory.value) return;
  if (!list.some((t) => t.index === activeTab.value)) switchTab(0);
  else moveIndicator(activeTab.value);
});

watch(selectedCategoryId, () => syncQuery());
// A shared link may open on any tab: place the indicator once the tab bar exists.
watch(indicatorRef, (el) => {
  if (el) moveIndicator(activeTab.value);
});

/** Pools (or the division) with matches left: their ranks are provisional (CP-024). */
const provisional = computed(() => (selectedCategory.value ? provisionalLabels(selectedCategory.value.pools, selectedCategory.value.schedule) : []));

// ── Registration open (#292) ──────────────────────────────────────────
const publicTournament = computed(() => publicStore.tournament);
/** A league (spec 05 5c) has no divisions on the public page: it shows its table instead of the tabs. */
const isLeague = computed(() => publicTournament.value?.kind === 'league');
const registrationOpen = computed(() => publicTournament.value?.status === 'registration');
const registerTo = computed((): RouteLocationRaw | null =>
  publicTournament.value ? { name: 'self-registration', params: { tournamentId: publicTournament.value.id } } : null,
);
/** Entries per division from the public participant list (approved and checked-in entries only). */
const entryCounts = computed((): Record<string, number> | null => {
  if (!registrationOpen.value) return null;
  const counts: Record<string, number> = {};
  for (const p of publicStore.participants ?? []) counts[p.categoryId] = (counts[p.categoryId] ?? 0) + 1;
  return counts;
});
const alreadyEntered = ref(false);
const myEntryTo = computed((): RouteLocationRaw | null => (alreadyEntered.value ? { name: 'dashboard' } : null));

watch(
  () => [publicTournament.value?.id, registrationOpen.value, authStore.isAuthenticated] as const,
  async ([tournamentId, open, signedIn]) => {
    alreadyEntered.value = false;
    if (!tournamentId || !open || !signedIn) return;
    try {
      const page = await call(api.GET('/me/registrations', { params: { query: { limit: 100 } } }), { toast: false });
      alreadyEntered.value = page.items.some((r) => r.tournamentId === tournamentId && r.status !== 'withdrawn' && r.status !== 'rejected');
    } catch (err) {
      // The Register button still works; only the "View my entry" shortcut is lost.
      logger.warn('Could not check the signed-in player\'s entries:', err);
    }
  },
  { immediate: true },
);

// Run page-load entrance timeline once snapshot arrives
watch(snapshot, async (val) => {
  if (!val) return;
  await nextTick();
  if (!pageRef.value) return;

  ctx?.revert();
  ctx = gsap.context(() => {
    const mm = gsap.matchMedia();
    mm.add(
      { reduce: '(prefers-reduced-motion: reduce)' },
      (context) => {
        const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
        if (reduce) return;

        // Shuttlecock one-shot
        gsap.fromTo('.shuttle-fly',
          { x: -60, y: 0, rotation: -42, autoAlpha: 0 },
          { x: '112vw', y: '-58vh', rotation: 8, autoAlpha: 0,
            duration: 2.2, ease: 'power1.inOut', delay: 0.6,
            keyframes: [
              { autoAlpha: 0.95, duration: 0.13 },
              { x: '48vw', y: '-32vh', rotation: -18, autoAlpha: 0.9, duration: 0.87 },
              { x: '112vw', y: '-58vh', rotation: 8, autoAlpha: 0, duration: 1.2 },
            ],
          },
        );

        // Page entrance sequence
        const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
        tl.from('.pub-header',    { y: -24, autoAlpha: 0, duration: 0.45 })
          .from('.cat-selector',  { y: 12, autoAlpha: 0, duration: 0.3 }, '-=0.1')
          .from('.pub-tabs',      { y: 10, autoAlpha: 0, duration: 0.3 }, '-=0.1')
          .from('.tab-pane',      { y: 16, autoAlpha: 0, duration: 0.35 }, '-=0.05')
          .from('.pub-footer',    { autoAlpha: 0, duration: 0.3 }, '-=0.1');
      },
    );
  }, pageRef.value);
}, { once: true });

// Inject a tournament-specific web app manifest so "Add to Home Screen" installs
// this tournament page — not the CourtMastr admin app.
watch(snapshot, (val) => {
  if (!val) return;

  const name = val.meta.name;
  const manifest = {
    name,
    short_name: name.length > 15 ? name.slice(0, 15) : name,
    description: `Live scores and schedule for ${name}`,
    start_url: window.location.pathname,
    scope: '/t/',
    display: 'standalone',
    background_color: '#0f172a',
    theme_color: '#0a1628',
    icons: [
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  };

  if (manifestBlobUrl) URL.revokeObjectURL(manifestBlobUrl);
  const blob = new Blob([JSON.stringify(manifest)], { type: 'application/json' });
  manifestBlobUrl = URL.createObjectURL(blob);

  // Replace the site-wide manifest so the install prompt uses tournament details
  document.querySelector('link[rel="manifest"]')?.remove();
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = manifestBlobUrl;
  document.head.appendChild(link);

  // iOS Safari uses document.title as the home screen app label
  document.title = name;
}, { once: true });

watch(snapshot, (val) => {
  if (!val?.categories.length) return;
  if (!val.categories.some((c) => c.id === selectedCategoryId.value)) selectedCategoryId.value = val.categories[0].id;
}, { immediate: true });

onUnmounted(() => {
  ctx?.revert();
  if (manifestBlobUrl) URL.revokeObjectURL(manifestBlobUrl);
});
</script>

<template>
  <div
    ref="pageRef"
    class="pub-page"
  >
    <!-- Loading -->
    <div
      v-if="loading"
      class="pub-page__state"
    >
      <v-progress-circular
        indeterminate
        color="primary"
        size="40"
      />
      <p class="mt-3">
        Loading tournament...
      </p>
    </div>

    <!-- Not found / not published -->
    <div
      v-else-if="notFound"
      class="pub-page__state"
    >
      <v-icon
        size="56"
        color="grey"
      >
        mdi-calendar-remove
      </v-icon>
      <h2 class="pub-page__state-title">
        {{ publicStore.notFound ? 'Tournament not found' : 'Not published yet' }}
      </h2>
      <p class="pub-page__state-sub">
        {{ publicStore.notFound
          ? 'Check the link, or ask the organizer for the tournament page.'
          : "The organizer hasn't published this tournament's schedule yet. Check back soon." }}
      </p>
    </div>

    <!-- Error -->
    <div
      v-else-if="error"
      class="pub-page__state"
    >
      <v-icon
        size="56"
        color="error"
      >
        mdi-alert-circle
      </v-icon>
      <h2 class="pub-page__state-title">
        Couldn't load tournament
      </h2>
      <p class="pub-page__state-sub">
        {{ error }}
      </p>
    </div>

    <!-- Content -->
    <template v-else-if="snapshot">
      <!-- Shuttlecock fly-through on load -->
      <div
        class="shuttle-fly"
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 24 40"
          width="30"
          height="50"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <ellipse
            cx="12"
            cy="36"
            rx="5.5"
            ry="3.8"
            fill="white"
            opacity="0.95"
          />
          <ellipse
            cx="12"
            cy="33.5"
            rx="5.5"
            ry="2.8"
            fill="white"
            opacity="0.65"
          />
          <path
            d="M6.5,32 L9.5,11 L14.5,11 L17.5,32 Z"
            fill="rgba(255,255,255,0.2)"
            stroke="rgba(255,255,255,0.5)"
            stroke-width="0.5"
          />
          <line
            x1="12"
            y1="11"
            x2="3"
            y2="1"
            stroke="white"
            stroke-width="0.9"
            opacity="0.9"
          />
          <line
            x1="12"
            y1="11"
            x2="7"
            y2="-0.5"
            stroke="white"
            stroke-width="0.9"
            opacity="0.9"
          />
          <line
            x1="12"
            y1="11"
            x2="12"
            y2="-1.5"
            stroke="white"
            stroke-width="0.9"
            opacity="0.9"
          />
          <line
            x1="12"
            y1="11"
            x2="17"
            y2="-0.5"
            stroke="white"
            stroke-width="0.9"
            opacity="0.9"
          />
          <line
            x1="12"
            y1="11"
            x2="21"
            y2="1"
            stroke="white"
            stroke-width="0.9"
            opacity="0.9"
          />
          <path
            d="M3,1 Q12,-4 21,1"
            stroke="rgba(255,255,255,0.7)"
            stroke-width="0.9"
            fill="rgba(255,255,255,0.07)"
          />
        </svg>
      </div>

      <PublicPageHeader
        :meta="snapshot.meta"
        :status="publicStore.tournament?.status"
        :registration-deadline="publicTournament?.registrationDeadline ?? null"
        :register-to="registerTo"
        :my-entry-to="myEntryTo"
      />

      <CategorySelector
        v-if="!isLeague && snapshot.categories.length > 1"
        v-model="selectedCategoryId"
        :categories="snapshot.categories"
        :entry-counts="entryCounts"
      />

      <!-- Tab bar -->
      <nav
        v-if="!isLeague"
        class="pub-tabs"
        aria-label="Tournament sections"
      >
        <button
          v-for="tab in visibleTabs"
          :key="tab.label"
          type="button"
          class="pub-tab"
          :class="{ 'pub-tab--active': activeTab === tab.index }"
          :aria-current="activeTab === tab.index ? 'page' : undefined"
          @click="switchTab(tab.index)"
        >
          <v-icon size="18">
            {{ tab.icon }}
          </v-icon>
          <span>{{ tab.label }}</span>
        </button>
        <div
          ref="indicatorRef"
          class="pub-tab__indicator"
          :style="{ width: `${100 / visibleTabs.length}%` }"
          aria-hidden="true"
        />
      </nav>

      <LeagueTableTab
        v-if="isLeague"
        :slug="String(route.params.slug ?? '')"
      />
      <!-- Tab content -->
      <template v-else-if="selectedCategory">
        <Transition
          :name="tabTransitionName"
          mode="out-in"
        >
          <div
            :key="activeTab"
            class="tab-pane"
          >
            <ScheduleTab
              v-if="activeTab === 0"
              :matches="selectedCategory.schedule"
              :registration-open="registrationOpen"
            />
            <PoolsTab
              v-else-if="activeTab === 1"
              :pools="selectedCategory.pools"
              :standings="selectedCategory.standings"
            />
            <StandingsTab
              v-else-if="activeTab === 2"
              :standings="selectedCategory.standings"
              :provisional="provisional"
            />
            <BracketTab
              v-else-if="activeTab === 3"
              :bracket="selectedCategory.bracket"
              :has-pools="playsPools"
            />
          </div>
        </Transition>
      </template>
      <div
        v-else
        class="pub-page__state"
      >
        <v-icon
          size="32"
          color="grey"
        >
          mdi-information
        </v-icon>
        <p>Select a division above</p>
      </div>

      <AddToHomeScreen />

      <!-- Footer -->
      <footer class="pub-footer">
        <v-icon
          size="13"
          class="mr-1"
          style="color:#93c5fd"
        >
          mdi-badminton
        </v-icon>
        Powered by <strong>CourtMastr</strong>
      </footer>
    </template>
  </div>
</template>

<style scoped>
/* ── Page ──────────────────────────────────────── */
.pub-page {
  background-color: #0f172a;
  min-height: 100dvh;
  color: #f8fafc;
  overflow-x: hidden;
  /* subtle court-line grid in background */
  background-image:
    repeating-linear-gradient(0deg,   transparent, transparent 79px, rgba(255,255,255,0.02) 79px, rgba(255,255,255,0.02) 80px),
    repeating-linear-gradient(90deg,  transparent, transparent 79px, rgba(255,255,255,0.02) 79px, rgba(255,255,255,0.02) 80px);
}

/* ── Empty / error states ──────────────────────── */
.pub-page__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
  padding: 24px 16px;
  text-align: center;
  color: rgba(255,255,255,0.72);
}
.pub-page__state-title {
  font-size: 18px;
  font-weight: 600;
  color: #e6edf3;
  margin: 12px 0 6px;
}
.pub-page__state-sub {
  font-size: 13px;
  color: rgba(255,255,255,0.72);
  max-width: 280px;
}

/* ── Tab bar ───────────────────────────────────── */
.pub-tabs {
  display: flex;
  background: #1e293b;
  border-bottom: 1px solid rgba(255,255,255,0.07);
  position: sticky;
  top: 0;
  z-index: 10;
}
.pub-tab {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 12px 4px;
  min-height: 56px;
  border: none;
  background: transparent;
  color: rgba(255,255,255,0.7);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: color 0.2s ease, background 0.2s ease;
  touch-action: manipulation;
  position: relative;
}
.pub-tab:active {
  background: rgba(255,255,255,0.04);
}
.pub-tab--active {
  color: #93c5fd;
}
.pub-tab:focus-visible {
  outline: 2px solid #3b82f6;
  outline-offset: -3px;
  border-radius: 4px;
}

/* Sliding indicator — child of .pub-tabs, spans 25%; position driven by GSAP */
.pub-tab__indicator {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 25%;
  height: 3px;
  background: #60a5fa;
  border-radius: 2px 2px 0 0;
  pointer-events: none;
}

/* ── Tab content transitions ───────────────────── */
.tab-pane { min-height: 200px; }

.tab-right-enter-active { transition: opacity 0.2s ease, transform 0.22s ease; }
.tab-right-leave-active { transition: opacity 0.15s ease, transform 0.15s ease; }
.tab-right-enter-from   { opacity: 0; transform: translateX(28px); }
.tab-right-leave-to     { opacity: 0; transform: translateX(-28px); }

.tab-left-enter-active  { transition: opacity 0.2s ease, transform 0.22s ease; }
.tab-left-leave-active  { transition: opacity 0.15s ease, transform 0.15s ease; }
.tab-left-enter-from    { opacity: 0; transform: translateX(-28px); }
.tab-left-leave-to      { opacity: 0; transform: translateX(28px); }

/* ── Shuttlecock fly-through — position/opacity driven by GSAP ── */
.shuttle-fly {
  position: fixed;
  bottom: 28vh;
  left: -60px;
  pointer-events: none;
  z-index: 9999;
  visibility: hidden; /* GSAP autoAlpha will unhide it */
}

/* ── Footer ────────────────────────────────────── */
.pub-footer {
  border-top: 1px solid rgba(255,255,255,0.06);
  padding: 20px 16px;
  text-align: center;
  font-size: 11px;
  color: rgba(255,255,255,0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  letter-spacing: 0.3px;
}
.pub-footer strong {
  color: #93c5fd;
  font-weight: 700;
  margin-left: 3px;
}

/* ── Reduced-motion: Vue transitions still respect this ──────── */
@media (prefers-reduced-motion: reduce) {
  .tab-right-enter-active,
  .tab-right-leave-active,
  .tab-left-enter-active,
  .tab-left-leave-active  { transition: none; }
}
</style>

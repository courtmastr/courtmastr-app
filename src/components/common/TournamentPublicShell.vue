<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useReviewStore } from '@/stores/reviews';
import BrandLogo from '@/components/common/BrandLogo.vue';
import TournamentBrandMark from '@/components/common/TournamentBrandMark.vue';
import TournamentSponsorStrip from '@/components/common/TournamentSponsorStrip.vue';
import { useTournamentBranding } from '@/composables/useTournamentBranding';
import { isFramed } from '@/router/embed';
import {
  BRAND_COMPANY_NAME,
  BRAND_NAME,
  BRAND_POWERED_BY,
} from '@/constants/branding';
import ReviewList from '@/features/reviews/components/ReviewList.vue';
import ReviewFloatingCta from '@/features/reviews/components/ReviewFloatingCta.vue';
import ReviewSubmissionDialog from '@/features/reviews/components/ReviewSubmissionDialog.vue';
import type { Tournament } from '@/types';

interface TournamentPublicShellProps {
  tournament?: Tournament | null;
  /** The name to show when the full tournament is not loaded (a signed-in player's check-in reads only its name). */
  tournamentName?: string;
  eyebrow?: string;
  pageTitle: string;
  pageSubtitle?: string;
  fallbackIcon?: string;
  maxWidth?: number;
  showSponsors?: boolean;
  showReviews?: boolean;
}

const props = withDefaults(defineProps<TournamentPublicShellProps>(), {
  tournament: null,
  tournamentName: '',
  eyebrow: 'Tournament Experience',
  pageSubtitle: '',
  fallbackIcon: 'mdi-trophy',
  maxWidth: 1280,
  showSponsors: true,
  showReviews: true,
});

const route = useRoute();
const reviewStore = useReviewStore();
const showReviewDialog = ref(false);
const showReviews = computed(() => props.showReviews);
const tournamentRef = computed(() => props.tournament);
const tournamentName = computed(() => props.tournament?.name?.trim() || props.tournamentName.trim() || 'Tournament');
const tournamentIdForReviews = computed(() => {
  if (props.tournament?.id) return props.tournament.id;
  const routeId = route.params.tournamentId;
  return typeof routeId === 'string' ? routeId : '';
});
// In a partner's iframe (schedule embed, #231) the brand link opens a new tab: the app itself refuses framing.
const poweredByTarget = isFramed() ? '_blank' : undefined;
const containerStyle = computed(() => ({
  maxWidth: `${props.maxWidth}px`,
}));
const { normalizedSponsors, tournamentLogoUrl } = useTournamentBranding(tournamentRef);

const toIsoDate = (value: unknown): string | undefined => {
  if (!value) return undefined;
  const normalizedDate = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(normalizedDate.getTime())) return undefined;
  return normalizedDate.toISOString();
};

const structuredDataJson = computed(() => {
  const organization = {
    '@type': 'Organization',
    name: BRAND_COMPANY_NAME,
    brand: BRAND_NAME,
    url: `${window.location.origin}/`,
  };

  const event: Record<string, string | Record<string, string>> = {
    '@type': 'SportsEvent',
    name: tournamentName.value,
    organizer: {
      '@type': 'Organization',
      name: BRAND_COMPANY_NAME,
    },
    url: `${window.location.origin}${route.fullPath}`,
  };

  const startDate = toIsoDate(props.tournament?.startDate);
  const endDate = toIsoDate(props.tournament?.endDate);
  if (startDate) event.startDate = startDate;
  if (endDate) event.endDate = endDate;
  if (props.tournament?.location) {
    event.location = {
      '@type': 'Place',
      name: props.tournament.location,
    };
  }

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [organization, event],
  });
});

const structuredDataScriptId = 'cm-public-shell-jsonld';

const upsertStructuredDataScript = (): void => {
  let scriptElement = document.getElementById(structuredDataScriptId) as HTMLScriptElement | null;
  if (!scriptElement) {
    scriptElement = document.createElement('script');
    scriptElement.id = structuredDataScriptId;
    scriptElement.type = 'application/ld+json';
    document.head.appendChild(scriptElement);
  }

  scriptElement.textContent = structuredDataJson.value;
};

onMounted(() => {
  upsertStructuredDataScript();

  if (showReviews.value && tournamentIdForReviews.value) {
    reviewStore.subscribeApprovedReviews({
      tournamentId: tournamentIdForReviews.value,
      limitCount: 3,
    });
  }
});

watch(structuredDataJson, () => {
  upsertStructuredDataScript();
});

watch(tournamentIdForReviews, (nextTournamentId) => {
  if (!showReviews.value) return;

  if (!nextTournamentId) {
    reviewStore.unsubscribeApprovedReviews();
    return;
  }

  reviewStore.subscribeApprovedReviews({
    tournamentId: nextTournamentId,
    limitCount: 3,
  });
});

onUnmounted(() => {
  const scriptElement = document.getElementById(structuredDataScriptId);
  if (scriptElement?.parentNode) {
    scriptElement.parentNode.removeChild(scriptElement);
  }

  if (showReviews.value) {
    reviewStore.unsubscribeApprovedReviews();
  }
});
</script>

<template>
  <!-- Public pages share the dark /t/:slug style (#256): dark theme, flat surfaces, one title line. -->
  <v-theme-provider
    theme="courtmasterDarkTheme"
    with-background
    tag="section"
    class="tournament-public-shell"
  >
    <v-container
      fluid
      class="tournament-public-shell__container px-3 px-sm-6 py-5 py-sm-6"
      :style="containerStyle"
    >
      <div class="tournament-public-shell__stack">
        <header class="tournament-public-shell__hero">
          <div class="tournament-public-shell__hero-main">
            <div class="tournament-public-shell__brand">
              <TournamentBrandMark
                :tournament-name="tournamentName"
                :logo-url="tournamentLogoUrl"
                :fallback-icon="fallbackIcon"
                :width="40"
                :height="40"
                class="tournament-public-shell__brand-mark"
              />

              <div class="tournament-public-shell__copy">
                <div class="tournament-public-shell__tournament-name">
                  {{ tournamentName }}
                </div>
                <h1 class="tournament-public-shell__page-title">
                  {{ pageTitle }}
                </h1>
              </div>
            </div>

            <div
              v-if="$slots.actions"
              class="tournament-public-shell__actions"
            >
              <slot name="actions" />
            </div>
          </div>

          <div
            v-if="$slots.metrics"
            class="tournament-public-shell__metrics"
          >
            <slot name="metrics" />
          </div>

          <TournamentSponsorStrip
            v-if="showSponsors && normalizedSponsors.length > 0"
            :sponsors="normalizedSponsors"
            dense
            class="mt-3"
          />
        </header>

        <div class="tournament-public-shell__content">
          <slot />
        </div>

        <section
          v-if="showReviews"
          class="tournament-public-shell__reviews"
        >
          <ReviewList
            :reviews="reviewStore.approvedReviews"
            title="What Players and Organizers Say"
            empty-message="No approved reviews for this tournament yet."
            :max-items="3"
            compact
          />

          <v-card
            class="tournament-public-shell__review-prompt mt-3"
            elevation="0"
          >
            <v-card-text class="d-flex align-center justify-space-between flex-wrap ga-3">
              <p class="text-body-2 text-medium-emphasis mb-0">
                Attended this tournament? Share a quick review to help other clubs.
              </p>
              <v-btn
                variant="outlined"
                size="small"
                prepend-icon="mdi-star-outline"
                @click="showReviewDialog = true"
              >
                Leave a Review
              </v-btn>
            </v-card-text>
          </v-card>
        </section>
      </div>

      <footer class="tournament-public-shell__powered-by">
        <a
          href="/"
          :target="poweredByTarget"
          rel="noopener"
          class="tournament-public-shell__powered-by-link"
          :title="`Tournament software by ${BRAND_NAME}`"
        >
          <BrandLogo
            variant="mark"
            :width="20"
            :height="20"
            :alt="BRAND_NAME"
            class-name="tournament-public-shell__powered-by-logo"
          />
          <span class="tournament-public-shell__powered-by-text">
            {{ BRAND_POWERED_BY }}
          </span>
        </a>
      </footer>
    </v-container>

    <ReviewFloatingCta
      v-if="showReviews"
      @click="showReviewDialog = true"
    />

    <ReviewSubmissionDialog
      v-if="showReviews"
      v-model="showReviewDialog"
      :tournament-id="tournamentIdForReviews"
      :tournament-name="tournamentName"
      @submitted="showReviewDialog = false"
    />
  </v-theme-provider>
</template>

<style scoped>
.tournament-public-shell {
  position: relative;
  min-height: 100vh;
  background: var(--cm-bg);
  color: var(--cm-ink);
}

.tournament-public-shell__container {
  position: relative;
  margin: 0 auto;
}

.tournament-public-shell__stack {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.tournament-public-shell__hero {
  padding-bottom: 12px;
  border-bottom: 1px solid var(--cm-line);
}

.tournament-public-shell__hero-main {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.tournament-public-shell__brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.tournament-public-shell__brand-mark {
  flex-shrink: 0;
}

.tournament-public-shell__copy {
  min-width: 0;
}

.tournament-public-shell__tournament-name {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--cm-muted);
}

.tournament-public-shell__page-title {
  margin: 2px 0 0;
  font-family: var(--cm-font-display);
  font-size: clamp(1.5rem, 3vw, 2rem);
  line-height: 1.05;
  letter-spacing: 0.01em;
}

.tournament-public-shell__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.tournament-public-shell__metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-top: 12px;
}

.tournament-public-shell__content {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.tournament-public-shell__reviews {
  margin-top: 6px;
}

.tournament-public-shell__review-prompt {
  border: 1px solid var(--cm-line);
  border-radius: 8px;
  background: var(--cm-surface);
}

.tournament-public-shell__powered-by {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 24px 0 8px;
  opacity: 0.6;
  transition: opacity 0.2s ease;
}

.tournament-public-shell__powered-by:hover {
  opacity: 1;
}

.tournament-public-shell__powered-by-link {
  display: flex;
  align-items: center;
  gap: 6px;
  text-decoration: none;
  color: inherit;
}

.tournament-public-shell__powered-by-logo {
  width: 20px;
  height: 20px;
  object-fit: contain;
}

.tournament-public-shell__powered-by-text {
  font-size: 12px;
  letter-spacing: 0.01em;
}

@media (max-width: 960px) {
  .tournament-public-shell__hero-main {
    flex-direction: column;
  }

  .tournament-public-shell__actions {
    width: 100%;
    justify-content: flex-start;
  }
}

@media (max-width: 599px) {
  .tournament-public-shell__hero {
    border-radius: 24px;
  }

  .tournament-public-shell__brand {
    align-items: flex-start;
  }

  .tournament-public-shell__brand-mark {
    width: 64px;
    height: 64px;
  }

  .tournament-public-shell__page-title {
    font-size: 2.1rem;
  }

    .tournament-public-shell__metrics {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .tournament-public-shell__powered-by {
    transition: none;
  }
}
</style>

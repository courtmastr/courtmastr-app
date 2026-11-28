<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useMatchStore } from '@/stores/matches';
import { useTournamentStore } from '@/stores/tournaments';
import { useNotificationStore } from '@/stores/notifications';
import { publicScheduleFeedUrl, toWebcalUrl } from '@/services/publicReadModels';
import type { Match } from '@/types';
import { logger } from '@/utils/logger';

interface CourtOverlayLink {
  courtId: string;
  courtName: string;
  url: string;
}

interface CourtScorerLink {
  courtId: string;
  courtName: string;
  url: string;
}

const route = useRoute();
const matchStore = useMatchStore();
const tournamentStore = useTournamentStore();
const notificationStore = useNotificationStore();

const tournamentId = computed(() => route.params.tournamentId as string);
const origin = computed(() => window.location.origin);

const boardUrl = computed(() =>
  `${origin.value}/overlay/${tournamentId.value}/board`
);

const tickerUrl = computed(() =>
  `${origin.value}/overlay/${tournamentId.value}/ticker`
);

const courtOverlayLinks = computed<CourtOverlayLink[]>(() =>
  tournamentStore.courts.map((court) => ({
    courtId: court.id,
    courtName: court.name,
    url: `${origin.value}/overlay/${tournamentId.value}/court/${court.id}`,
  }))
);

const selectedEmbedCategory = ref<string | null>(null);

watch(
  () => tournamentStore.categories,
  (cats) => {
    if (!selectedEmbedCategory.value && cats.length > 0) {
      selectedEmbedCategory.value = cats[0].id;
    }
  },
  { immediate: true }
);

const bracketEmbedUrl = computed(() => {
  const base = `${origin.value}/tournaments/${tournamentId.value}/bracket?embed=true`;
  return selectedEmbedCategory.value ? `${base}&category=${selectedEmbedCategory.value}` : base;
});

const bracketIframeSnippet = computed(() =>
  `<iframe src="${bracketEmbedUrl.value}" width="100%" height="600" frameborder="0" allowfullscreen></iframe>`
);

/** The schedule and live-score embeds for a facility's own site (#231). */
const pageEmbeds = computed(() =>
  [
    { key: 'schedule', label: 'Schedule embed code', url: `${origin.value}/tournaments/${tournamentId.value}/schedule?embed=true` },
    { key: 'live', label: 'Live scores embed code', url: `${origin.value}/tournaments/${tournamentId.value}/live?embed=true` },
  ].map((embed) => ({
    ...embed,
    snippet: `<iframe src="${embed.url}" width="100%" height="600" frameborder="0" allowfullscreen></iframe>`,
  }))
);

/**
 * The published schedule as calendar (iCal) and CSV feeds (#230): the whole tournament, then each court. The feeds
 * are public read models keyed by slug, so they exist only for a tournament with a slug.
 */
const scheduleFeeds = computed(() => {
  const slug = tournamentStore.currentTournament?.slug;
  if (!slug) return [];
  const targets: { key: string; label: string; courtId?: string }[] = [
    { key: 'all', label: 'Whole tournament' },
    ...tournamentStore.courts.map((court) => ({ key: court.id, label: court.name, courtId: court.id })),
  ];
  return targets.map((feed) => {
    const ics = publicScheduleFeedUrl(slug, 'ics', feed.courtId);
    return { key: feed.key, label: feed.label, ics, webcal: toWebcalUrl(ics), csv: publicScheduleFeedUrl(slug, 'csv', feed.courtId) };
  });
});

const courtScorerLinks = computed<CourtScorerLink[]>(() =>
  tournamentStore.courts.map((court) => ({
    courtId: court.id,
    courtName: court.name,
    url: `${origin.value}/tournaments/${tournamentId.value}/scoring-kiosk/court/${court.id}`,
  }))
);

const getLiveMatchOnCourt = (courtId: string): Match | null =>
  matchStore.matches.find(
    (match) => match.courtId === courtId && match.status === 'in_progress'
  ) ?? null;

const getReadyMatchOnCourt = (courtId: string): Match | null =>
  matchStore.matches.find(
    (match) => match.courtId === courtId && match.status === 'ready'
  ) ?? null;

const getCourtBadge = (courtId: string): { label: string; color: string } => {
  if (getLiveMatchOnCourt(courtId)) {
    return { label: '● LIVE', color: 'success' };
  }

  if (getReadyMatchOnCourt(courtId)) {
    return { label: 'UP NEXT', color: 'warning' };
  }

  return { label: 'IDLE', color: 'grey' };
};

const copyUrl = async (url: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(url);
    notificationStore.showToast('success', 'Link copied!');
  } catch (err) {
    logger.error('Error copying overlay link:', err);
    notificationStore.showToast('error', 'Failed to copy link');
  }
};

const previewUrl = (url: string): void => {
  window.open(url, '_blank');
};

onMounted(async () => {
  await tournamentStore.fetchTournament(tournamentId.value);
  tournamentStore.subscribeTournament(tournamentId.value);
  matchStore.subscribeAllMatches(tournamentId.value);
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
  matchStore.unsubscribeAll();
});
</script>

<template>
  <v-container class="py-6">
    <v-row>
      <v-col cols="12">
        <v-card>
          <v-card-title class="text-h5">
            Overlay Links
          </v-card-title>
          <v-card-subtitle>
            {{ tournamentStore.currentTournament?.name || 'Tournament' }}
          </v-card-subtitle>

          <v-card-text>
            <v-alert
              type="info"
              variant="tonal"
              class="mb-4"
            >
              Use these URLs in OBS Browser Sources for live overlays.
            </v-alert>

            <v-table density="comfortable">
              <thead>
                <tr>
                  <th class="text-left">
                    Name
                  </th>
                  <th class="text-left">
                    URL
                  </th>
                  <th class="text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Tournament Board</td>
                  <td class="overlay-url-cell">
                    {{ boardUrl }}
                  </td>
                  <td class="text-right">
                    <v-btn
                      size="small"
                      variant="text"
                      @click="copyUrl(boardUrl)"
                    >
                      Copy
                    </v-btn>
                    <v-btn
                      size="small"
                      variant="text"
                      @click="previewUrl(boardUrl)"
                    >
                      Preview
                    </v-btn>
                  </td>
                </tr>
                <tr>
                  <td>All Courts Ticker</td>
                  <td class="overlay-url-cell">
                    {{ tickerUrl }}
                  </td>
                  <td class="text-right">
                    <v-btn
                      size="small"
                      variant="text"
                      @click="copyUrl(tickerUrl)"
                    >
                      Copy
                    </v-btn>
                    <v-btn
                      size="small"
                      variant="text"
                      @click="previewUrl(tickerUrl)"
                    >
                      Preview
                    </v-btn>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card>
          <v-card-title class="text-h6">
            Per Court Overlays
          </v-card-title>
          <v-card-text>
            <v-table density="comfortable">
              <thead>
                <tr>
                  <th class="text-left">
                    Court
                  </th>
                  <th class="text-left">
                    Status
                  </th>
                  <th class="text-left">
                    URL
                  </th>
                  <th class="text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="link in courtOverlayLinks"
                  :key="link.courtId"
                >
                  <td>{{ link.courtName }}</td>
                  <td>
                    <v-chip
                      :color="getCourtBadge(link.courtId).color"
                      size="small"
                      variant="flat"
                    >
                      {{ getCourtBadge(link.courtId).label }}
                    </v-chip>
                  </td>
                  <td class="overlay-url-cell">
                    {{ link.url }}
                  </td>
                  <td class="text-right">
                    <v-btn
                      size="small"
                      variant="text"
                      @click="copyUrl(link.url)"
                    >
                      Copy
                    </v-btn>
                    <v-btn
                      size="small"
                      variant="text"
                      @click="previewUrl(link.url)"
                    >
                      Preview
                    </v-btn>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card>
          <v-card-title class="text-h6">
            Bracket Embed Code
          </v-card-title>
          <v-card-text>
            <p class="text-body-2 text-medium-emphasis mb-4">
              Paste this snippet into any website to embed the live bracket. A "Powered by CourtMastr" watermark is always shown.
            </p>
            <v-select
              v-model="selectedEmbedCategory"
              :items="tournamentStore.categories"
              item-title="name"
              item-value="id"
              label="Category"
              variant="outlined"
              density="comfortable"
              hide-details
              class="mb-4"
              style="max-width: 280px"
            />
            <v-textarea
              :model-value="bracketIframeSnippet"
              label="iframe embed code"
              variant="outlined"
              readonly
              rows="3"
              hide-details
              class="mb-3"
              style="font-family: monospace; font-size: 0.82rem"
            />
            <div class="d-flex ga-2">
              <v-btn
                size="small"
                variant="tonal"
                prepend-icon="mdi-content-copy"
                @click="copyUrl(bracketIframeSnippet)"
              >
                Copy Snippet
              </v-btn>
              <v-btn
                size="small"
                variant="text"
                prepend-icon="mdi-open-in-new"
                @click="previewUrl(bracketEmbedUrl)"
              >
                Preview
              </v-btn>
            </div>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card data-testid="schedule-feeds">
          <v-card-title class="text-h6">
            Schedule Calendar and CSV
          </v-card-title>
          <v-card-text>
            <p class="text-body-2 text-medium-emphasis mb-4">
              Subscribe a calendar app or your facility calendar to the published schedule, or download it as a spreadsheet. Only published matches are included, and the feed updates when you publish changes.
            </p>
            <v-alert
              v-if="scheduleFeeds.length === 0"
              type="info"
              variant="tonal"
            >
              The calendar feeds appear once the tournament has a public link.
            </v-alert>
            <v-table
              v-else
              density="comfortable"
            >
              <thead>
                <tr>
                  <th class="text-left">
                    Schedule
                  </th>
                  <th class="text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="feed in scheduleFeeds"
                  :key="feed.key"
                  :data-testid="`schedule-feed-${feed.key}`"
                >
                  <td>{{ feed.label }}</td>
                  <td class="text-right">
                    <v-btn
                      size="small"
                      variant="text"
                      prepend-icon="mdi-calendar-sync"
                      :href="feed.webcal"
                      :aria-label="`Subscribe to the ${feed.label} schedule in a calendar app`"
                    >
                      Subscribe (iCal)
                    </v-btn>
                    <v-btn
                      size="small"
                      variant="text"
                      prepend-icon="mdi-content-copy"
                      :aria-label="`Copy the ${feed.label} calendar link`"
                      @click="copyUrl(feed.ics)"
                    >
                      Copy Link
                    </v-btn>
                    <v-btn
                      size="small"
                      variant="text"
                      prepend-icon="mdi-download"
                      :href="feed.csv"
                      download
                      :aria-label="`Download the ${feed.label} schedule as CSV`"
                    >
                      Download CSV
                    </v-btn>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card>
          <v-card-title class="text-h6">
            Schedule and Live Score Embed Code
          </v-card-title>
          <v-card-text>
            <p class="text-body-2 text-medium-emphasis mb-4">
              Paste a snippet into your facility's website to show the public schedule or the live scores. Public data only; a "Powered by CourtMastr" link is always shown.
            </p>
            <div
              v-for="embed in pageEmbeds"
              :key="embed.key"
              class="mb-4"
            >
              <v-textarea
                :model-value="embed.snippet"
                :label="embed.label"
                variant="outlined"
                readonly
                rows="3"
                hide-details
                class="mb-3"
                style="font-family: monospace; font-size: 0.82rem"
              />
              <div class="d-flex ga-2">
                <v-btn
                  size="small"
                  variant="tonal"
                  prepend-icon="mdi-content-copy"
                  @click="copyUrl(embed.snippet)"
                >
                  Copy Snippet
                </v-btn>
                <v-btn
                  size="small"
                  variant="text"
                  prepend-icon="mdi-open-in-new"
                  @click="previewUrl(embed.url)"
                >
                  Preview
                </v-btn>
              </div>
            </div>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card>
          <v-card-title class="text-h6">
            Court Scorer Links
          </v-card-title>
          <v-card-text>
            <p class="text-body-2 text-medium-emphasis mb-4">
              Share these links with scorekeepers. Each link shows whatever match is live on that court and updates automatically when the assignment changes.
            </p>
            <v-table density="comfortable">
              <thead>
                <tr>
                  <th class="text-left">
                    Court
                  </th>
                  <th class="text-left">
                    URL
                  </th>
                  <th class="text-right">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="link in courtScorerLinks"
                  :key="link.courtId"
                >
                  <td>{{ link.courtName }}</td>
                  <td class="overlay-url-cell">
                    {{ link.url }}
                  </td>
                  <td class="text-right">
                    <v-btn
                      size="small"
                      variant="text"
                      @click="copyUrl(link.url)"
                    >
                      Copy
                    </v-btn>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12">
        <v-card variant="tonal">
          <v-card-title class="text-h6">
            OBS Setup Instructions
          </v-card-title>
          <v-card-text>
            <ol class="obs-steps">
              <li>OBS Studio → Sources → + → Browser</li>
              <li>Paste URL</li>
              <li>Width: 1920, Height: 1080</li>
              <li>"Shutdown when not visible" → OFF</li>
              <li>Court tile: drag to bottom-left of scene</li>
              <li>Ticker: auto-anchors to bottom edge</li>
            </ol>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<style scoped>
.overlay-url-cell {
  max-width: min(700px, 46vw);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: monospace;
  font-size: 0.82rem;
  display: inline-block;
}

@media (max-width: 960px) {
  .overlay-url-cell {
    max-width: 220px;
  }
}

.obs-steps {
  margin: 0;
  padding-left: 20px;
}

.obs-steps li {
  margin-bottom: 6px;
}
</style>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { useOrganizationsStore } from '@/stores/organizations';
import OrgSponsorCarousel from '@/components/common/OrgSponsorCarousel.vue';
import type { Organization, Tournament } from '@/types';

const route = useRoute();
const orgStore = useOrganizationsStore();

const org = ref<Organization | null>(null);
const tournaments = ref<Tournament[]>([]);
const loading = ref(true);
const notFound = ref(false);

const slug = computed(() => route.params.orgSlug as string);

const sportEmoji: Record<string, string> = {
  badminton: '🏸',
  tennis: '🎾',
  pickleball: '🏓',
  squash: '🟡',
  tabletennis: '🏓',
};

const getSportEmoji = (sport: string | null | undefined) =>
  sport ? (sportEmoji[sport.toLowerCase()] ?? '🏆') : '🏆';

const statusColor: Record<string, string> = {
  active: '#22C55E', // was 'live'
  registration: '#3B82F6',
  draft: '#94A3B8',
  completed: '#9CA3AF', // 4.5:1+ on the dark card (axe color-contrast); was slate-500
};
const statusLabel: Record<string, string> = {
  active: 'LIVE', // was 'live'
  registration: 'OPEN',
  draft: 'UPCOMING',
  completed: 'COMPLETED',
};

const getStatusColor = (status: string) => statusColor[status] ?? '#94A3B8';
const getStatusLabel = (status: string) => statusLabel[status] ?? status.toUpperCase();

const dateFormatter = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const formatDate = (d: Date | null | undefined) => (d && !Number.isNaN(d.getTime()) ? dateFormatter.format(d) : null);

const getTournamentDateRange = (t: Tournament) => {
  const start = formatDate(t.startDate as unknown as Date);
  const end = formatDate(t.endDate as unknown as Date);
  if (!start && !end) return 'Date TBA';
  if (start && end && start !== end) return `${start} – ${end}`;
  return start ?? end ?? 'Date TBA';
};

// Derived stats
const totalTournaments = computed(() => tournaments.value.length);
const activeTournaments = computed(() => tournaments.value.filter((t) => t.status === 'active'));
const upcomingTournaments = computed(() => tournaments.value.filter((t) => t.status === 'registration' || t.status === 'draft'));
const completedTournaments = computed(() => tournaments.value.filter((t) => t.status === 'completed'));
const sports = computed(() => {
  const set = new Set<string>();
  tournaments.value.forEach((t) => { if (t.sport) set.add(t.sport); });
  return Array.from(set);
});

// Org initials for avatar fallback
const orgInitials = computed(() => {
  if (!org.value?.name) return '?';
  return org.value.name.split(' ').slice(0, 2).map((w) => w[0]).join('').toUpperCase();
});

// Stats bar
const upcomingCount = computed(() => upcomingTournaments.value.length);
const yearsActive = computed(() => {
  if (!org.value?.foundedYear) return null;
  return new Date().getFullYear() - org.value.foundedYear;
});

// Sponsors
const orgSponsors = computed(() => org.value?.sponsors ?? []);

// Social links
const socialLinks = computed(() => org.value?.socialLinks ?? {});
const hasSocialLinks = computed(() =>
  !!(socialLinks.value.instagram || socialLinks.value.facebook || socialLinks.value.youtube || socialLinks.value.twitter)
);

onMounted(async () => {
  try {
    const result = await orgStore.fetchOrgBySlug(slug.value);
    if (!result) {
      notFound.value = true;
      return;
    }
    org.value = result;
    await orgStore.fetchPublicOrgTournaments(result.slug);
    tournaments.value = orgStore.orgTournaments;
  } catch {
    notFound.value = true;
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <!-- Loading -->
  <div
    v-if="loading"
    data-cm-surface="dark"
    class="org-public-loading"
  >
    <v-progress-circular
      indeterminate
      color="var(--cm-primary)"
      size="48"
    />
  </div>

  <!-- Not Found -->
  <div
    v-else-if="notFound"
    data-cm-surface="dark"
    class="org-not-found"
  >
    <v-icon
      size="72"
      color="var(--cm-muted)"
    >
      mdi-office-building-remove
    </v-icon>
    <h2 class="org-not-found__title">
      Organization not found
    </h2>
    <p class="org-not-found__sub">
      The page <strong>{{ slug }}</strong> doesn't exist or may have moved.
    </p>
    <v-btn
      variant="outlined"
      color="var(--cm-primary)"
      to="/"
      class="mt-4"
    >
      Go Home
    </v-btn>
  </div>

  <!-- Org Page -->
  <div
    v-else-if="org"
    data-cm-surface="dark"
    class="org-public"
  >
    <!-- ── Hero ─────────────────────────────────────────────────────────── -->
    <div class="org-hero">
      <div 
        class="org-hero__banner" 
        :style="org.bannerUrl ? `background-image: url('${org.bannerUrl}')` : ''"
      >
        <div class="org-hero__banner-overlay" />
      </div>

      <v-container class="org-hero__container">
        <div class="org-hero__identity">
          <div class="org-hero__logo-wrap">
            <img
              v-if="org.logoUrl"
              :src="org.logoUrl"
              :alt="org.name"
              class="org-hero__logo-img"
            >
            <div
              v-else
              class="org-hero__logo-initials"
            >
              {{ orgInitials }}
            </div>
          </div>

          <div class="org-hero__meta">
            <h1 class="org-hero__name">
              {{ org.name }}
            </h1>
            
            <div class="org-hero__chips mt-3">
              <span
                v-if="org.city"
                class="org-hero__chip org-hero__chip--timezone"
              >
                <v-icon
                  size="14"
                  class="mr-1"
                >mdi-map-marker</v-icon> {{ org.city }}
              </span>
              <span
                v-if="org.timezone"
                class="org-hero__chip org-hero__chip--timezone"
              >
                <v-icon
                  size="14"
                  class="mr-1"
                >mdi-earth</v-icon> {{ org.timezone.replace('_', ' ') }}
              </span>
              <span
                v-if="org.foundedYear"
                class="org-hero__chip org-hero__chip--timezone"
              >
                <v-icon
                  size="14"
                  class="mr-1"
                >mdi-calendar-star</v-icon> Est. {{ org.foundedYear }}
              </span>
              <span
                v-for="sport in sports"
                :key="sport"
                class="org-hero__chip org-hero__chip--sport"
              >
                {{ getSportEmoji(sport) }} {{ sport }}
              </span>
            </div>

            <!-- Social links -->
            <div
              v-if="hasSocialLinks"
              class="org-hero__social mt-4"
            >
              <a
                v-if="socialLinks.instagram"
                :href="socialLinks.instagram.startsWith('http') ? socialLinks.instagram : `https://instagram.com/${socialLinks.instagram.replace('@','')}`"
                target="_blank"
                rel="noopener noreferrer"
                class="org-hero__social-btn"
                aria-label="Instagram"
              >
                <v-icon size="22">mdi-instagram</v-icon>
              </a>
              <a
                v-if="socialLinks.facebook"
                :href="socialLinks.facebook.startsWith('http') ? socialLinks.facebook : `https://facebook.com/${socialLinks.facebook}`"
                target="_blank"
                rel="noopener noreferrer"
                class="org-hero__social-btn"
                aria-label="Facebook"
              >
                <v-icon size="22">mdi-facebook</v-icon>
              </a>
              <a
                v-if="socialLinks.youtube"
                :href="socialLinks.youtube.startsWith('http') ? socialLinks.youtube : `https://youtube.com/@${socialLinks.youtube.replace('@','')}`"
                target="_blank"
                rel="noopener noreferrer"
                class="org-hero__social-btn"
                aria-label="YouTube"
              >
                <v-icon size="22">mdi-youtube</v-icon>
              </a>
              <a
                v-if="socialLinks.twitter"
                :href="socialLinks.twitter.startsWith('http') ? socialLinks.twitter : `https://x.com/${socialLinks.twitter.replace('@','')}`"
                target="_blank"
                rel="noopener noreferrer"
                class="org-hero__social-btn"
                aria-label="X / Twitter"
              >
                <v-icon size="22">mdi-twitter</v-icon>
              </a>
            </div>
          </div>
        </div>
      </v-container>
    </div>

    <!-- ── Stats Bar ────────────────────────────────────────────────────── -->
    <div class="org-stats-bar">
      <v-container class="org-stats-bar__inner">
        <div class="org-stats-bar__tile">
          <span class="org-stats-bar__value">{{ totalTournaments }}</span>
          <span class="org-stats-bar__label">Events</span>
        </div>
        <div class="org-stats-bar__divider" />
        <div class="org-stats-bar__tile">
          <span class="org-stats-bar__value org-stats-bar__value--live">{{ activeTournaments.length }}</span>
          <span class="org-stats-bar__label">Live</span>
        </div>
        <div class="org-stats-bar__divider" />
        <div class="org-stats-bar__tile">
          <span class="org-stats-bar__value org-stats-bar__value--blue">{{ upcomingCount }}</span>
          <span class="org-stats-bar__label">Upcoming</span>
        </div>
        <div class="org-stats-bar__divider" />
        <div class="org-stats-bar__tile">
          <span class="org-stats-bar__value org-stats-bar__value--muted">{{ completedTournaments.length }}</span>
          <span class="org-stats-bar__label">Completed</span>
        </div>
        <div class="org-stats-bar__divider" />
        <div class="org-stats-bar__tile">
          <span class="org-stats-bar__value">{{ sports.length || '—' }}</span>
          <span class="org-stats-bar__label">{{ sports.length === 1 ? 'Sport' : 'Sports' }}</span>
        </div>
        <template v-if="yearsActive !== null">
          <div class="org-stats-bar__divider" />
          <div class="org-stats-bar__tile">
            <span class="org-stats-bar__value org-stats-bar__value--gold">{{ yearsActive }}+</span>
            <span class="org-stats-bar__label">Years Active</span>
          </div>
        </template>
      </v-container>
    </div>

    <!-- ── Main Layout ──────────────────────────────────────────────────── -->
    <v-container class="org-main-layout pb-12 pt-8">
      <v-row>
        <!-- ── Left Column: About & Info ─────────────────────────────────── -->
        <v-col
          cols="12"
          md="4"
          lg="4"
          class="org-sidebar"
        >
          <v-card
            class="org-card mb-6"
            elevation="0"
          >
            <v-card-text class="pa-6">
              <h3 class="org-sidebar__heading mb-3">
                About Us
              </h3>
              <p class="org-about-text">
                {{ org.about || 'Welcome to our organization!' }}
              </p>

              <div class="org-contact-links mt-6">
                <a
                  v-if="org.website"
                  :href="org.website.startsWith('http') ? org.website : `https://${org.website}`"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="org-link-item"
                >
                  <v-icon
                    size="20"
                    color="var(--cm-muted)"
                    class="mr-3"
                  >mdi-web</v-icon>
                  <span class="text-truncate">{{ org.website.replace(/^https?:\/\//, '').replace(/\/$/, '') }}</span>
                </a>
                
                <a
                  v-if="org.contactEmail"
                  :href="`mailto:${org.contactEmail}`"
                  class="org-link-item mt-3"
                >
                  <v-icon
                    size="20"
                    color="var(--cm-muted)"
                    class="mr-3"
                  >mdi-email-outline</v-icon>
                  <span class="text-truncate">{{ org.contactEmail }}</span>
                </a>
              </div>
            </v-card-text>
          </v-card>

          <v-card
            class="org-card mb-6"
            elevation="0"
          >
            <v-card-text class="pa-6">
              <h3 class="org-sidebar__heading mb-5">
                Quick Stats
              </h3>
              <div class="org-stats-grid">
                <div class="org-stat-box">
                  <span class="org-stat-value">{{ totalTournaments }}</span>
                  <span class="org-stat-label">Events</span>
                </div>
                <div class="org-stat-box">
                  <span class="org-stat-value org-tone--live">{{ activeTournaments.length }}</span>
                  <span class="org-stat-label">Live</span>
                </div>
                <div class="org-stat-box">
                  <span class="org-stat-value text-grey-lighten-1">{{ completedTournaments.length }}</span>
                  <span class="org-stat-label">Past</span>
                </div>
              </div>
            </v-card-text>
          </v-card>

          <!-- ── Find Players CTA ──────────────────────────────────────────── -->
          <v-btn
            to="/find"
            prepend-icon="mdi-account-search"
            block
            size="large"
            class="org-cta-btn mb-6"
            variant="flat"
          >
            Search All Players
          </v-btn>
        </v-col>

        <!-- ── Right Column: Tournaments ──────────────────────────────────── -->
        <v-col
          cols="12"
          md="8"
          lg="8"
          class="org-content-area"
        >
          <!-- Live Section -->
          <section
            v-if="activeTournaments.length"
            class="org-section mb-10"
          >
            <h2 class="org-section__heading org-tone--live">
              <span class="org-section__dot org-section__dot--live" />
              Live Now
            </h2>
            <div class="org-tournaments-grid">
              <router-link
                v-for="t in activeTournaments"
                :key="t.id"
                :to="t.slug ? `/t/${t.slug}` : `/tournaments/${t.id}/landing`"
                class="org-tournament-card org-tournament-card--live"
              >
                <div class="org-tournament-card__sport">
                  {{ getSportEmoji(t.sport) }}
                </div>
                <div class="org-tournament-card__body">
                  <div class="org-tournament-card__header">
                    <span class="org-tournament-card__name">{{ t.name }}</span>
                    <span
                      class="org-tournament-card__badge"
                      :style="`background: ${getStatusColor(t.status)}22; color: ${getStatusColor(t.status)}`"
                    >{{ getStatusLabel(t.status) }}</span>
                  </div>
                  <div class="org-tournament-card__date">
                    {{ getTournamentDateRange(t) }}
                  </div>
                  <div
                    v-if="t.location"
                    class="org-tournament-card__location"
                  >
                    <v-icon
                      size="14"
                      class="mr-1"
                    >
                      mdi-map-marker
                    </v-icon> {{ t.location }}
                  </div>
                </div>
                <v-icon
                  class="org-tournament-card__chevron"
                  size="24"
                >
                  mdi-chevron-right
                </v-icon>
              </router-link>
            </div>
          </section>

          <!-- Upcoming Section -->
          <section
            v-if="upcomingTournaments.length"
            class="org-section mb-10"
          >
            <h2 class="org-section__heading">
              <span class="org-section__dot org-section__dot--upcoming" />
              Upcoming &amp; Open
            </h2>
            <div class="org-tournaments-grid">
              <router-link
                v-for="t in upcomingTournaments"
                :key="t.id"
                :to="t.slug ? `/t/${t.slug}` : `/tournaments/${t.id}/landing`"
                class="org-tournament-card org-tournament-card--upcoming"
              >
                <div class="org-tournament-card__sport">
                  {{ getSportEmoji(t.sport) }}
                </div>
                <div class="org-tournament-card__body">
                  <div class="org-tournament-card__header">
                    <span class="org-tournament-card__name">{{ t.name }}</span>
                    <span
                      class="org-tournament-card__badge"
                      :style="`background: ${getStatusColor(t.status)}22; color: ${getStatusColor(t.status)}`"
                    >{{ getStatusLabel(t.status) }}</span>
                  </div>
                  <div class="org-tournament-card__date">
                    {{ getTournamentDateRange(t) }}
                  </div>
                  <div
                    v-if="t.location"
                    class="org-tournament-card__location"
                  >
                    <v-icon
                      size="14"
                      class="mr-1"
                    >
                      mdi-map-marker
                    </v-icon> {{ t.location }}
                  </div>
                </div>
                <v-icon
                  class="org-tournament-card__chevron"
                  size="24"
                >
                  mdi-chevron-right
                </v-icon>
              </router-link>
            </div>
          </section>

          <!-- Completed Section -->
          <section
            v-if="completedTournaments.length"
            class="org-section"
          >
            <h2 class="org-section__heading text-grey-lighten-1">
              Past Tournaments
            </h2>
            <div class="org-tournaments-grid">
              <router-link
                v-for="t in completedTournaments"
                :key="t.id"
                :to="t.slug ? `/t/${t.slug}` : `/tournaments/${t.id}/landing`"
                class="org-tournament-card org-tournament-card--completed"
              >
                <div class="org-tournament-card__sport">
                  {{ getSportEmoji(t.sport) }}
                </div>
                <div class="org-tournament-card__body">
                  <div class="org-tournament-card__header">
                    <span class="org-tournament-card__name">{{ t.name }}</span>
                    <span
                      class="org-tournament-card__badge"
                      :style="`background: ${getStatusColor(t.status)}22; color: ${getStatusColor(t.status)}`"
                    >{{ getStatusLabel(t.status) }}</span>
                  </div>
                  <div class="org-tournament-card__date">
                    {{ getTournamentDateRange(t) }}
                  </div>
                  <div
                    v-if="t.location"
                    class="org-tournament-card__location"
                  >
                    <v-icon
                      size="14"
                      class="mr-1"
                    >
                      mdi-map-marker
                    </v-icon> {{ t.location }}
                  </div>
                </div>
                <v-icon
                  class="org-tournament-card__chevron"
                  size="24"
                >
                  mdi-chevron-right
                </v-icon>
              </router-link>
            </div>
          </section>

          <section
            v-if="!totalTournaments"
            class="org-empty"
          >
            <v-icon
              size="56"
              color="var(--cm-muted)"
            >
              mdi-calendar-blank
            </v-icon>
            <p class="org-empty__text">
              No tournaments yet. Check back soon.
            </p>
          </section>
        </v-col>
      </v-row>
    </v-container>

    <!-- ── Sponsor Carousel ───────────────────────────────────────────── -->
    <OrgSponsorCarousel
      v-if="orgSponsors.length"
      :sponsors="orgSponsors"
    />

    <!-- ── Footer Attribution ─────────────────────────────────────────── -->
    <div class="org-footer">
      Powered by <strong>CourtMastr</strong>
    </div>
  </div><!-- /org-public -->
</template>

<style scoped>
/* ── Layout ──────────────────────────────────────────────────────────────── */
.org-public-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
  background: var(--cm-bg);
}

.org-not-found {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
  background: var(--cm-bg);
  color: var(--cm-ink);
  gap: 12px;
  padding: 32px;
  text-align: center;
}
.org-not-found__title {
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--cm-ink);
}
.org-not-found__sub {
  color: var(--cm-muted);
  font-size: 0.95rem;
}

.org-public {
  min-height: 100vh;
  background: var(--cm-bg);
  color: var(--cm-ink);
  font-family: var(--cm-font-body);
}

/* State colour from the dark tokens; Vuetify's text-* classes carry the light theme here. */
.org-tone--live {
  color: var(--cm-live);
}

/* ── Hero ─────────────────────────────────────────────────────────────────── */
.org-hero {
  position: relative;
  border-bottom: 1px solid var(--cm-line);
}

.org-hero__banner {
  height: 280px;
  background: var(--cm-surface);
  background-size: cover;
  background-position: center;
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 0;
}

.org-hero__banner-overlay {
  position: absolute;
  inset: 0;
  background: linear-gradient(to bottom, transparent 0%, var(--cm-bg) 100%);
}

.org-hero__container {
  position: relative;
  z-index: 1;
  padding-top: 200px;
  padding-bottom: 32px;
}

.org-hero__identity {
  display: flex;
  align-items: flex-end;
  gap: 32px;
}

.org-hero__logo-wrap {
  flex-shrink: 0;
  width: 140px;
  height: 140px;
  border-radius: 24px;
  border: 4px solid var(--cm-line);
  overflow: hidden;
  background: var(--cm-bg);
  box-shadow: var(--cm-shadow-overlay);
}

.org-hero__logo-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: var(--cm-ink); /* In case of transparent logos */
}

.org-hero__logo-initials {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--cm-primary);
  font-size: 3.5rem;
  font-weight: 800;
  color: var(--cm-on-primary);
  letter-spacing: -2px;
}

.org-hero__meta {
  flex: 1;
  min-width: 0;
  padding-bottom: 12px;
}

.org-hero__name {
  font-family: var(--cm-font-display);
  font-size: 3.5rem;
  font-weight: 800;
  color: var(--cm-ink);
  line-height: 1.1;
  margin: 0;
  white-space: normal;
  text-shadow: none;
}

.org-hero__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}

.org-hero__chip {
  background: var(--cm-bg);
  border: 1px solid var(--cm-line);
  border-radius: 20px;
  padding: 6px 14px;
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--cm-ink);
  display: inline-flex;
  align-items: center;
  box-shadow: none;
}

.org-hero__chip--timezone {
  color: var(--cm-muted);
}
.org-hero__chip--sport {
  text-transform: capitalize;
}

/* ── Social Links ─────────────────────────────────────────────────────────── */
.org-hero__social {
  display: flex;
  gap: 8px;
  align-items: center;
}

.org-hero__social-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 12px;
  background: var(--cm-bg);
  border: 1px solid var(--cm-line);
  color: var(--cm-muted);
  text-decoration: none;
  transition: color 200ms ease, border-color 200ms ease, background 200ms ease;
}
.org-hero__social-btn:hover,
.org-hero__social-btn:focus-visible {
  color: var(--cm-ink);
  border-color: var(--cm-line);
  background: var(--cm-bg);
  outline: none;
}
.org-hero__social-btn:focus-visible {
  box-shadow: 0 0 0 2px var(--cm-primary);
}

/* ── Stats Bar ────────────────────────────────────────────────────────────── */
.org-stats-bar {
  background: var(--cm-surface);
  border-top: 1px solid var(--cm-line);
  border-bottom: 1px solid var(--cm-line);
  overflow-x: auto;
  scrollbar-width: none;
}
.org-stats-bar::-webkit-scrollbar { display: none; }

.org-stats-bar__inner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0;
  padding-top: 0 !important;
  padding-bottom: 0 !important;
  min-height: 96px;
}

.org-stats-bar__tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 20px 32px;
  flex: 1;
  min-width: 100px;
  text-align: center;
}

.org-stats-bar__divider {
  width: 1px;
  height: 40px;
  background: var(--cm-bg);
  flex-shrink: 0;
}

.org-stats-bar__value {
  font-family: var(--cm-font-display);
  font-size: 2.75rem;
  font-weight: 800;
  line-height: 1;
  color: var(--cm-ink);
  letter-spacing: -0.02em;
}
.org-stats-bar__value--live   { color: var(--cm-live); }
.org-stats-bar__value--blue   { color: var(--cm-muted); }
.org-stats-bar__value--muted  { color: var(--cm-muted); }
.org-stats-bar__value--gold   { color: var(--cm-ready); }

.org-stats-bar__label {
  font-size: 0.68rem;
  color: var(--cm-muted);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  font-weight: 700;
}

/* ── Left Sidebar (Cards) ────────────────────────────────────────────────── */
.org-card {
  background: var(--cm-bg) !important;
  border: 1px solid var(--cm-line);
  border-radius: 20px !important;
  color: var(--cm-ink) !important;
}

.org-sidebar__heading {
  font-size: 1.15rem;
  font-weight: 800;
  color: var(--cm-ink);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.org-about-text {
  font-size: 1rem;
  line-height: 1.6;
  color: var(--cm-ink);
  white-space: pre-wrap;
}

.org-contact-links {
  display: flex;
  flex-direction: column;
}

.org-link-item {
  display: flex;
  align-items: center;
  color: var(--cm-ink);
  text-decoration: none;
  font-size: 0.95rem;
  font-weight: 600;
  transition: color 150ms ease;
  overflow: hidden;
}
.org-link-item:hover, .org-link-item:focus-visible {
  color: var(--cm-muted);
  outline: none;
}
.org-link-item:focus-visible {
  text-decoration: underline;
}

/* ── Stats ───────────────────────────────────────────────────────────────── */
.org-stats-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  text-align: center;
}

.org-stat-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  background: var(--cm-bg);
  padding: 16px 8px;
  border-radius: 12px;
  border: 1px solid var(--cm-line);
}

.org-stat-value {
  font-family: var(--cm-font-display);
  font-size: 2rem;
  font-weight: 800;
  line-height: 1;
}

.org-stat-label {
  font-size: 0.7rem;
  color: var(--cm-muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-weight: 700;
}

/* ── Content Area (Tournaments) ──────────────────────────────────────────── */
.org-section__heading {
  font-family: var(--cm-font-display);
  font-size: 1.75rem;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.02em;
  margin-bottom: 24px;
  display: flex;
  align-items: center;
  gap: 12px;
}

.org-section__dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
}

.org-section__dot--live {
  background: var(--cm-live);
  box-shadow: 0 0 0 4px var(--cm-live-tint);
  animation: livePulse 2s ease-in-out infinite;
}

.org-section__dot--upcoming {
  background: var(--cm-neutral-tint);
  box-shadow: 0 0 0 4px var(--cm-primary-tint);
}

@keyframes livePulse {
  0%, 100% { box-shadow: 0 0 0 4px var(--cm-live-tint); }
  50%       { box-shadow: 0 0 0 8px var(--cm-live-tint); }
}

.org-tournaments-grid {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.org-tournament-card {
  display: flex;
  align-items: center;
  gap: 24px;
  background: var(--cm-bg);
  border-radius: 20px;
  padding: 24px;
  text-decoration: none;
  color: inherit;
  border: 1px solid var(--cm-line);
  transition: background-color 200ms cubic-bezier(0.4, 0, 0.2, 1), transform 200ms cubic-bezier(0.4, 0, 0.2, 1), box-shadow 200ms cubic-bezier(0.4, 0, 0.2, 1), border-color 200ms cubic-bezier(0.4, 0, 0.2, 1);
  min-height: 112px;
}

.org-tournament-card--completed {
  opacity: 0.85;
}

.org-tournament-card:hover, .org-tournament-card:focus-visible {
  background: var(--cm-bg);
  transform: translateY(-4px);
  box-shadow: none;
  border-color: var(--cm-line);
  outline: none;
}
.org-tournament-card:focus-visible {
  box-shadow: 0 0 0 3px var(--cm-primary);
}

.org-tournament-card__sport {
  font-size: 2.5rem;
  flex-shrink: 0;
  line-height: 1;
  background: var(--cm-bg);
  width: 72px;
  height: 72px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  box-shadow: none;
}

.org-tournament-card__body {
  flex: 1;
  min-width: 0;
}

.org-tournament-card__header {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.org-tournament-card__name {
  font-size: 1.4rem;
  font-weight: 800;
  color: var(--cm-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  letter-spacing: -0.01em;
}

.org-tournament-card__badge {
  font-size: 0.8rem;
  font-weight: 800;
  padding: 4px 12px;
  border-radius: 12px;
  letter-spacing: 0.05em;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
}

.org-tournament-card__date {
  font-size: 1rem;
  color: var(--cm-muted);
  font-weight: 500;
}

.org-tournament-card__location {
  display: flex;
  align-items: center;
  font-size: 0.95rem;
  color: var(--cm-muted);
  margin-top: 8px;
  font-weight: 500;
}

.org-tournament-card__chevron {
  color: var(--cm-muted);
  flex-shrink: 0;
  transition: transform 200ms cubic-bezier(0.4, 0, 0.2, 1), color 200ms ease;
}

.org-tournament-card:hover .org-tournament-card__chevron,
.org-tournament-card:focus-visible .org-tournament-card__chevron {
  color: var(--cm-ready);
  transform: translateX(6px);
}

/* ── CTA Button ──────────────────────────────────────────────────────────── */
.org-cta-btn {
  font-weight: 800 !important;
  letter-spacing: 0.05em !important;
  min-height: 56px !important;
  border-radius: 16px !important;
  text-transform: uppercase !important;
  font-size: 1.05rem !important;
  background: var(--cm-primary);
  color: var(--cm-on-primary);
}

/* ── Empty & Footer ──────────────────────────────────────────────────────── */
.org-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 64px 24px;
  text-align: center;
  background: var(--cm-bg);
  border-radius: 20px;
  border: 2px dashed var(--cm-line);
}
.org-empty__text {
  color: var(--cm-muted);
  font-size: 1.1rem;
  max-width: 300px;
  line-height: 1.5;
  font-weight: 500;
}

.org-footer {
  text-align: center;
  padding: 40px 24px;
  color: var(--cm-muted);
  font-size: 0.95rem;
  font-weight: 600;
}

/* ── Responsive ──────────────────────────────────────────────────────────── */
@media (max-width: 959px) {
  .org-hero__container {
    padding-top: 220px;
  }
  .org-hero__identity {
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 20px;
  }
  .org-hero__logo-wrap {
    width: 120px;
    height: 120px;
  }
  .org-hero__name {
    font-size: 2.75rem;
  }
  .org-hero__chips {
    justify-content: center;
  }
  .org-hero__social {
    justify-content: center;
  }
  .org-stats-bar__tile {
    padding: 16px 20px;
    min-width: 80px;
  }
  .org-stats-bar__value {
    font-size: 2rem;
  }
  .org-sidebar {
    order: 2; /* Sidebar moves under tournaments on mobile */
  }
  .org-content-area {
    order: 1;
    margin-bottom: 24px;
  }
  .org-tournament-card {
    flex-direction: column;
    align-items: flex-start;
    gap: 20px;
    padding: 20px;
  }
  .org-tournament-card__chevron {
    display: none;
  }
}

@media (max-width: 599px) {
  .org-stats-bar__inner {
    flex-wrap: wrap;
    row-gap: 4px;
    padding-block: 12px !important;
  }
  .org-stats-bar__tile {
    flex: 0 0 33.33%;
    min-width: 0;
  }
  .org-stats-bar__divider {
    display: none;
  }

  .org-hero__banner {
    height: 240px;
  }
  .org-hero__container {
    padding-top: 180px;
  }
  .org-hero__name {
    font-size: 2.25rem;
  }
  .org-hero__logo-wrap {
    width: 100px;
    height: 100px;
  }
  .org-section__heading {
    font-size: 1.5rem;
  }
}
</style>

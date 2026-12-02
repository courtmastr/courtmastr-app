<template>
  <v-navigation-drawer
    v-model="drawer"
    :rail="isRail"
    aria-label="Main navigation"
  >
    <!-- Branding Section -->
    <v-list-item
      class="branding-section cursor-pointer"
      nav
      :ripple="false"
      @click="router.push('/dashboard')"
    >
      <template #prepend>
        <div class="brand-logo-container">
          <BrandLogo
            v-if="!isRail"
            variant="lockup"
            :width="140"
            :height="28"
            alt="CourtMastr"
            class-name="app-logo-expanded"
          />
          <BrandLogo
            v-else
            variant="mark"
            :width="28"
            :height="28"
            alt="CourtMastr"
            class-name="app-logo-collapsed"
          />
        </div>
      </template>
      <template #append>
        <!-- Collapse button: only when expanded -->
        <v-btn
          v-if="!isRail"
          icon="mdi-chevron-left"
          variant="text"
          aria-label="Collapse sidebar"
          @click.stop="collapseToRail"
        />
        <!-- Expand button: only in rail (icon-only) mode, and not when the width forces the rail -->
        <v-btn
          v-else-if="!forcedRail"
          icon="mdi-chevron-right"
          variant="text"
          size="small"
          aria-label="Expand sidebar"
          @click.stop="expandFromRail"
        />
      </template>
    </v-list-item>

    <!-- Super Admin Identity Badge -->
    <div
      v-if="isWebAdmin && !isRail"
      class="super-admin-badge"
    >
      <v-icon
        size="13"
      >
        mdi-shield-crown
      </v-icon>
      <span class="super-admin-badge__label">Platform Admin</span>
    </div>
    <div
      v-else-if="isWebAdmin && isRail"
      class="super-admin-badge super-admin-badge--rail"
      title="Platform Admin"
    >
      <v-icon
        size="16"
      >
        mdi-shield-crown
      </v-icon>
    </div>

    <v-divider />

    <v-list
      nav
      density="compact"
    >
      <!-- Always visible -->
      <v-list-item
        to="/dashboard"
        :prepend-icon="NAVIGATION_ICONS.orgDashboard"
        title="Overview"
        class="nav-item nav-item--org-dashboard"
        rounded="lg"
        :ripple="false"
      />
      <!-- Super Admin primary nav (no org context) -->
      <template v-if="isSuperAdminMode">
        <v-divider class="my-2" />
        <v-list-item
          to="/super/dashboard"
          prepend-icon="mdi-view-dashboard-outline"
          title="Platform Dashboard"
          class="nav-item nav-item--super-admin"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          to="/super/orgs"
          prepend-icon="mdi-domain"
          title="All Organizations"
          class="nav-item nav-item--super-orgs"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          to="/super/users"
          prepend-icon="mdi-account-cog-outline"
          title="Platform Users"
          class="nav-item nav-item--super-users"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          to="/admin/reviews"
          :prepend-icon="NAVIGATION_ICONS.reviewModeration"
          title="Review Moderation"
          class="nav-item nav-item--reviews"
          rounded="lg"
          :ripple="false"
        />
      </template>

      <template v-if="showOrgNav">
        <div
          v-if="!isRail"
          class="nav-group-label"
        >
          Organization
        </div>
        <v-list-item
          to="/tournaments"
          :prepend-icon="NAVIGATION_ICONS.tournaments"
          title="Tournaments"
          class="nav-item nav-item--tournaments"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          v-if="isOrganizer"
          to="/org/profile"
          :prepend-icon="NAVIGATION_ICONS.organization"
          title="Organization"
          class="nav-item nav-item--organization"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          v-if="isOrganizer"
          to="/players"
          :prepend-icon="NAVIGATION_ICONS.players"
          title="Players"
          class="nav-item nav-item--players"
          rounded="lg"
          :ripple="false"
        />
      </template>
      <!-- While impersonating an org: show review moderation + escape back to super dashboard -->
      <template v-if="isWebAdmin && superAdminStore.isImpersonating">
        <v-list-item
          to="/admin/reviews"
          :prepend-icon="NAVIGATION_ICONS.reviewModeration"
          title="Review Moderation"
          class="nav-item nav-item--reviews"
          rounded="lg"
          :ripple="false"
        />
        <v-divider class="my-2" />
        <v-list-item
          to="/super/dashboard"
          prepend-icon="mdi-shield-crown"
          title="Platform Admin"
          class="nav-item nav-item--super-admin"
          rounded="lg"
          :ripple="false"
        />
      </template>

      <!-- Tournament-specific sections: staff of this tournament only (a player sees Overview, Tournaments, Help). -->
      <template v-if="currentTournamentId && isTournamentStaff">
        <!-- Event Center (standalone anchor — always visible) -->
        <v-divider class="my-2" />
        <div
          v-if="!isRail"
          class="nav-group-label nav-group-label--tournament"
          data-testid="nav-tournament-label"
        >
          {{ currentTournamentName || 'This tournament' }}
        </div>
        <v-list-item
          :to="`/tournaments/${currentTournamentId}`"
          :prepend-icon="NAVIGATION_ICONS.dashboard"
          title="Event Center"
          class="nav-item nav-item--dashboard"
          rounded="lg"
          :ripple="false"
        />

        <!-- ── DAY OF ─────────────────────────────────── -->
        <template v-if="showDayOf">
          <v-divider class="my-2" />
          <div
            v-if="!isRail"
            class="nav-section-header"
            role="button"
            tabindex="0"
            :aria-expanded="sections.dayOf"
            @click="toggleSection('dayOf')"
            @keydown.enter.prevent="toggleSection('dayOf')"
            @keydown.space.prevent="toggleSection('dayOf')"
          >
            <span class="nav-section-label">Day Of</span>
            <v-icon
              icon="mdi-chevron-down"
              size="14"
              class="nav-section-arrow"
              :class="{ 'nav-section-arrow--collapsed': !sections.dayOf }"
            />
          </div>
          <template v-if="isRail || sections.dayOf">
            <v-list-item
              v-if="isLeague"
              :to="`/tournaments/${currentTournamentId}/league`"
              prepend-icon="mdi-account-group"
              title="League"
              class="nav-item nav-item--league"
              rounded="lg"
              :ripple="false"
            />
            <v-list-item
              v-if="isOrganizer"
              :to="`/tournaments/${currentTournamentId}/match-control`"
              :prepend-icon="NAVIGATION_ICONS.matchControl"
              title="Match Control"
              class="nav-item nav-item--match-control"
              rounded="lg"
              :ripple="false"
            />
            <v-list-item
              v-if="isOrganizer || isCheckinHere"
              :to="`/tournaments/${currentTournamentId}/checkin`"
              :prepend-icon="NAVIGATION_ICONS.checkIn"
              title="Check-in"
              class="nav-item nav-item--check-in"
              rounded="lg"
              :ripple="false"
            />
            <v-list-item
              v-if="isOrganizer && isTournamentLive"
              :to="`/tournaments/${currentTournamentId}/live-view`"
              :prepend-icon="NAVIGATION_ICONS.liveView"
              title="Live View"
              class="nav-item nav-item--live-view"
              rounded="lg"
              :ripple="false"
            />
          </template>
        </template>

        <!-- ── RESULTS ────────────────────────────────── -->
        <v-divider class="my-2" />
        <div
          v-if="!isRail"
          class="nav-section-header"
          role="button"
          tabindex="0"
          :aria-expanded="sections.results"
          @click="toggleSection('results')"
          @keydown.enter.prevent="toggleSection('results')"
          @keydown.space.prevent="toggleSection('results')"
        >
          <span class="nav-section-label">Results</span>
          <v-icon
            icon="mdi-chevron-down"
            size="14"
            class="nav-section-arrow"
            :class="{ 'nav-section-arrow--collapsed': !sections.results }"
          />
        </div>
        <template v-if="isRail || sections.results">
          <v-list-item
            v-if="!isLeague"
            :to="`/tournaments/${currentTournamentId}/brackets`"
            :prepend-icon="NAVIGATION_ICONS.brackets"
            title="Brackets"
            class="nav-item nav-item--brackets"
            rounded="lg"
            :ripple="false"
          />
          <v-list-item
            :to="`/tournaments/${currentTournamentId}/leaderboard`"
            :prepend-icon="NAVIGATION_ICONS.leaderboard"
            title="Leaderboard"
            class="nav-item nav-item--leaderboard"
            rounded="lg"
            :ripple="false"
          />
        </template>

        <!-- ── PREPARE (organizers only: every item is) ── -->
        <template v-if="isOrganizer">
          <v-divider class="my-2" />
          <div
            v-if="!isRail"
            class="nav-section-header"
            role="button"
            tabindex="0"
            :aria-expanded="sections.prepare"
            @click="toggleSection('prepare')"
            @keydown.enter.prevent="toggleSection('prepare')"
            @keydown.space.prevent="toggleSection('prepare')"
          >
            <span class="nav-section-label">Prepare</span>
            <v-icon
              icon="mdi-chevron-down"
              size="14"
              class="nav-section-arrow"
              :class="{ 'nav-section-arrow--collapsed': !sections.prepare }"
            />
          </div>
          <template v-if="isRail || sections.prepare">
            <v-list-item
              v-if="isOrganizer && !isLeague"
              :to="`/tournaments/${currentTournamentId}/categories`"
              :prepend-icon="NAVIGATION_ICONS.categories"
              title="Categories"
              class="nav-item nav-item--categories"
              rounded="lg"
              :ripple="false"
            />
            <v-list-item
              v-if="isOrganizer"
              :to="`/tournaments/${currentTournamentId}/courts`"
              :prepend-icon="NAVIGATION_ICONS.courts"
              title="Courts"
              class="nav-item nav-item--courts"
              rounded="lg"
              :ripple="false"
            />
            <v-list-item
              v-if="isOrganizer && !isLeague"
              :to="`/tournaments/${currentTournamentId}/registrations`"
              :prepend-icon="NAVIGATION_ICONS.registrations"
              title="Registrations"
              class="nav-item nav-item--registrations"
              rounded="lg"
              :ripple="false"
            />
          </template>
        </template>

        <!-- ── SHARE & STREAM ──────────────────────────── -->
        <v-divider class="my-2" />
        <div
          v-if="!isRail"
          class="nav-section-header"
          role="button"
          tabindex="0"
          :aria-expanded="sections.shareStream"
          @click="toggleSection('shareStream')"
          @keydown.enter.prevent="toggleSection('shareStream')"
          @keydown.space.prevent="toggleSection('shareStream')"
        >
          <span class="nav-section-label">Share & Stream</span>
          <v-icon
            icon="mdi-chevron-down"
            size="14"
            class="nav-section-arrow"
            :class="{ 'nav-section-arrow--collapsed': !sections.shareStream }"
          />
        </div>
        <template v-if="isRail || sections.shareStream">
          <v-list-item
            :to="`/tournaments/${currentTournamentId}/bracket`"
            :prepend-icon="NAVIGATION_ICONS.publicBracket"
            title="Public Bracket"
            class="nav-item nav-item--public-bracket"
            rounded="lg"
            :ripple="false"
          />
          <v-list-item
            :to="`/tournaments/${currentTournamentId}/schedule`"
            :prepend-icon="NAVIGATION_ICONS.publicSchedule"
            title="Public Schedule"
            class="nav-item nav-item--public-schedule"
            rounded="lg"
            :ripple="false"
          />
          <v-list-item
            :to="`/tournaments/${currentTournamentId}/score`"
            :prepend-icon="NAVIGATION_ICONS.scoreEntry"
            title="Score Entry"
            class="nav-item nav-item--score-entry"
            rounded="lg"
            :ripple="false"
          />
          <v-list-item
            v-if="isOrganizer"
            :to="`/tournaments/${currentTournamentId}/overlays`"
            :prepend-icon="NAVIGATION_ICONS.overlayLinks"
            title="Overlay Links"
            class="nav-item nav-item--overlay-links"
            rounded="lg"
            :ripple="false"
          />
        </template>
      </template>
    </v-list>

    <!-- Bottom: Settings + Logout -->
    <template #append>
      <v-list
        nav
        density="compact"
      >
        <v-divider class="mb-2" />
        <v-list-item
          v-if="currentTournamentId && isOrganizer"
          :to="`/tournaments/${currentTournamentId}/settings`"
          :prepend-icon="NAVIGATION_ICONS.settings"
          title="Tournament Settings"
          class="nav-item nav-item--settings"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          to="/help"
          :prepend-icon="NAVIGATION_ICONS.help"
          title="Help Center"
          class="nav-item nav-item--help"
          rounded="lg"
          :ripple="false"
        />
        <v-list-item
          href="/logout"
          :prepend-icon="NAVIGATION_ICONS.logout"
          title="Logout"
          class="nav-item nav-item--logout"
          rounded="lg"
          :ripple="false"
          @click.prevent="handleLogout"
        />
      </v-list>
    </template>
  </v-navigation-drawer>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useAuthStore } from '@/stores/auth';
import { useTournamentStore } from '@/stores/tournaments';
import { useSuperAdminStore } from '@/stores/superAdmin';
import { useNavigationState } from '@/composables/useNavigationState';
import BrandLogo from '@/components/common/BrandLogo.vue';
import { NAVIGATION_ICONS } from '@/constants/navigationIcons';

const drawer = defineModel<boolean>('drawer');

const { rail, sections, collapseToRail, expandFromRail, toggleSection } = useNavigationState();
const display = useDisplay();
/** 960 to 1279 px wide: the drawer is a collapsed rail with the same links (redesign PR 3). Under 960 it is temporary. */
const forcedRail = computed(() => display.md.value);
const isRail = computed(() => rail.value || forcedRail.value);

const authStore = useAuthStore();
const tournamentStore = useTournamentStore();
const superAdminStore = useSuperAdminStore();
const route = useRoute();
const router = useRouter();

const isOrganizer = computed(() => authStore.isOrganizer);
const isWebAdmin = computed(() => authStore.isSuperAdmin);

// Pure super-admin mode: web admin who is NOT currently impersonating an org
const isSuperAdminMode = computed(() => isWebAdmin.value && !superAdminStore.isImpersonating);

// Hide org-level nav items when super admin hasn't entered an org context
const showOrgNav = computed(() =>
  !route.path.startsWith('/super') && (!isWebAdmin.value || superAdminStore.isImpersonating)
);
const currentTournamentId = computed(() => {
  const routeParams = route.params;
  return routeParams.tournamentId as string || tournamentStore.currentTournament?.id || '';
});

const currentTournamentName = computed(() =>
  tournamentStore.currentTournament?.id === currentTournamentId.value ? tournamentStore.currentTournament?.name ?? '' : ''
);

/** Staff of the current tournament: organizer rights somewhere, or a membership of this tournament. */
const isTournamentStaff = computed(() =>
  isOrganizer.value || (currentTournamentId.value !== '' && authStore.tournamentRole(currentTournamentId.value) !== null)
);
const isCheckinHere = computed(() =>
  currentTournamentId.value !== '' && authStore.tournamentRole(currentTournamentId.value) === 'checkin'
);
/** A group header is shown only when it has an item for this role (no empty "Day Of" for scorers). */
const showDayOf = computed(() => isOrganizer.value || isCheckinHere.value);

/** A league (spec 05) opens on the league home and has no categories, brackets or registrations. */
const isLeague = computed(() => currentTournamentId.value !== '' && tournamentStore.currentTournament?.id === currentTournamentId.value && tournamentStore.currentTournament?.kind === 'league');

const isTournamentLive = computed(() =>
  tournamentStore.currentTournament?.state === 'LIVE'
);

async function handleLogout(): Promise<void> {
  await authStore.signOut();
  await router.push('/');
}
</script>

<style lang="scss" scoped>
// Redesign PR 3 (finding 5): one icon colour, the selected item on --cm-primary-tint (with the 1px outline from
// style.scss), organization and tournament lists under their own labels. All values are tokens.

.v-list-item--nav {
  margin-bottom: var(--cm-space-1);
}

:deep(.nav-item .v-list-item__prepend) {
  margin-inline-end: var(--cm-space-3);
}

:deep(.nav-item .v-list-item__prepend .v-icon) {
  color: var(--cm-muted);
  opacity: 1;
}

:deep(.nav-item .v-list-item-title) {
  color: var(--cm-ink);
}

:deep(.nav-item.v-list-item--active) {
  background-color: var(--cm-primary-tint);
}

:deep(.nav-item.v-list-item--active .v-list-item__overlay) {
  opacity: 0;
}

:deep(.nav-item.v-list-item--active .v-list-item__prepend .v-icon),
:deep(.nav-item.v-list-item--active .v-list-item-title) {
  color: var(--cm-ink);
  font-weight: 700;
}

// Branding Section
.branding-section {
  min-height: 64px;
  display: flex;
  align-items: center;
  margin-top: var(--cm-space-2);
  margin-bottom: var(--cm-space-2);
}

.brand-logo-container {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
}

.app-logo-expanded {
  height: 32px;
  width: auto;
}

.brand-logo-container .app-logo-collapsed {
  // The rail squeezes the prepend slot; pin the mark to its square size.
  height: 28px;
  width: 28px;
  min-width: 28px;
  max-width: none;
  flex-shrink: 0;
  margin-left: 2px;
}

// Organization / tournament group labels
.nav-group-label {
  padding: var(--cm-space-2) var(--cm-space-4) var(--cm-space-1);
  color: var(--cm-muted);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  &--tournament {
    color: var(--cm-ink);
  }
}

// Super Admin identity badge
.super-admin-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 16px 6px;
  background-color: var(--cm-neutral-tint);
  border-bottom: 1px solid var(--cm-line);

  &__label {
    font-size: var(--cm-text-meta);
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--cm-ink);
  }

  &--rail {
    justify-content: center;
    padding: 6px 0;
  }
}

// Collapsible section headers
.nav-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 12px 2px 16px;
  cursor: pointer;
  user-select: none;
  border-radius: var(--cm-radius-control);
  transition: background-color 120ms ease;

  &:hover {
    background-color: var(--cm-neutral-tint);
  }
}

.nav-section-label {
  font-size: var(--cm-text-meta);
  font-weight: 700;
  letter-spacing: 0.6px;
  text-transform: uppercase;
  color: var(--cm-muted);
}

.nav-section-arrow {
  color: var(--cm-muted);
  transition: transform 160ms ease-out;

  &--collapsed {
    transform: rotate(-90deg);
  }
}
</style>

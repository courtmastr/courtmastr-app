<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import TournamentBrandMark from '@/components/common/TournamentBrandMark.vue';
import { useTournamentBranding } from '@/composables/useTournamentBranding';
import { useTournamentStore } from '@/stores/tournaments';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { useAuthStore } from '@/stores/auth';
import { setRealtimeTokenOverride } from '@/services/realtime';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import type { VolunteerRole } from '@/types';
import { logger } from '@/utils/logger';

const route = useRoute();
const router = useRouter();
const tournamentStore = useTournamentStore();
const volunteerAccessStore = useVolunteerAccessStore();
const authStore = useAuthStore();
// A PIN device has no staff token: its realtime connection authenticates with the volunteer session token.
setRealtimeTokenOverride(() => (authStore.isAuthenticated ? null : volunteerAccessStore.currentSession?.sessionToken ?? null));
const tournament = computed(() => tournamentStore.currentTournament);
const { tournamentLogoUrl } = useTournamentBranding(tournament);

/** Before sign-in there is no staff or volunteer token: the name comes from the public read model, if any. */
const publicName = ref<{ tournamentId: string; name: string } | null>(null);

const tournamentName = computed(() => {
  const routeTournamentId = route.params.tournamentId as string | undefined;
  const currentTournament = tournamentStore.currentTournament;

  if (currentTournament && currentTournament.id === routeTournamentId) {
    return currentTournament.name;
  }
  if (publicName.value && publicName.value.tournamentId === routeTournamentId) {
    return publicName.value.name;
  }

  // Never the raw tournament id: it means nothing to a volunteer.
  return route.meta.volunteerAccessPage ? 'Volunteer sign-in' : 'Tournament';
});

const loadPublicName = async (routeTournamentId: string): Promise<void> => {
  const slug = await resolveSlugForTournamentId(routeTournamentId);
  if (!slug) return;
  const result = await fetchPublicTournament(slug);
  if (result.kind === 'fresh') publicName.value = { tournamentId: routeTournamentId, name: result.data.name };
};

watch(
  () => [route.params.tournamentId as string | undefined, volunteerAccessStore.currentSession?.sessionToken] as const,
  async ([routeTournamentId]) => {
    if (!routeTournamentId) return;
    if (tournamentStore.currentTournament?.id === routeTournamentId) return;

    try {
      const volunteerSession = volunteerAccessStore.currentSession;
      if (authStore.isAuthenticated) {
        await tournamentStore.fetchTournament(routeTournamentId);
      } else if (volunteerSession && volunteerSession.tournamentId === routeTournamentId) {
        await tournamentStore.loadVolunteerTournament(routeTournamentId, volunteerSession);
      } else if (publicName.value?.tournamentId !== routeTournamentId) {
        await loadPublicName(routeTournamentId);
      }
    } catch (error) {
      logger.error('Error loading tournament branding for volunteer layout:', error);
    }
  },
  { immediate: true }
);

const volunteerRole = computed(() => route.meta.volunteerRole as VolunteerRole | undefined);

const volunteerRoleLabel = computed(() => {
  if (volunteerRole.value === 'scorekeeper') {
    return 'Scorekeeper';
  }

  return 'Check-in';
});

const accessRouteName = computed(() => (
  volunteerRole.value === 'scorekeeper'
    ? 'volunteer-scoring-access'
    : 'volunteer-checkin-access'
));

const exitVolunteerMode = async (): Promise<void> => {
  volunteerAccessStore.clearSession();
  await router.push({
    name: accessRouteName.value,
    params: { tournamentId: route.params.tournamentId as string },
  });
};
</script>

<template>
  <v-layout class="volunteer-layout">
    <v-app-bar
      flat
      class="volunteer-app-bar"
    >
      <div
        class="volunteer-app-bar__glow"
        aria-hidden="true"
      />

      <!-- One row with 16px side padding at 390px (#303): the chip keeps its full text and wraps below if needed. -->
      <div class="volunteer-app-bar__row">
        <div class="volunteer-app-bar__brand">
          <TournamentBrandMark
            :tournament-name="tournamentName"
            :logo-url="tournamentLogoUrl"
            :fallback-icon="volunteerRole === 'scorekeeper' ? 'mdi-scoreboard' : 'mdi-account-check'"
            :width="44"
            :height="44"
            class="volunteer-app-bar__mark"
          />
          <div class="volunteer-app-bar__titles">
            <span class="text-overline volunteer-app-bar__eyebrow">Volunteer mode</span>
            <span class="text-subtitle-1 font-weight-bold volunteer-app-bar__name">{{ tournamentName }}</span>
          </div>
        </div>

        <div class="volunteer-app-bar__actions">
          <v-chip
            size="small"
            color="primary"
            variant="tonal"
            class="volunteer-app-bar__role"
          >
            {{ volunteerRoleLabel }}
          </v-chip>

          <template v-if="volunteerAccessStore.currentSession">
            <v-btn
              variant="text"
              class="d-none d-sm-flex"
              @click="exitVolunteerMode"
            >
              Exit volunteer mode
            </v-btn>
            <v-btn
              icon="mdi-logout"
              size="44"
              variant="text"
              class="d-sm-none"
              aria-label="Exit volunteer mode"
              @click="exitVolunteerMode"
            />
          </template>
        </div>
      </div>
    </v-app-bar>

    <v-main>
      <router-view />
    </v-main>
  </v-layout>
</template>

<style scoped>
.volunteer-layout {
  min-height: 100vh;
  background: rgb(var(--v-theme-background));
}

.volunteer-app-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  overflow: hidden;
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  background: rgb(var(--v-theme-surface));
}

.volunteer-app-bar__glow {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: none;
}

.volunteer-app-bar :deep(.v-toolbar__content) {
  height: auto !important;
  min-height: 64px;
}

.volunteer-app-bar__row {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  width: 100%;
  padding: 8px 16px;
}

.volunteer-app-bar__brand {
  display: flex;
  flex: 1 1 160px;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.volunteer-app-bar__titles {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.volunteer-app-bar__actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.volunteer-app-bar__role {
  flex-shrink: 0;
  white-space: nowrap;
}

.volunteer-app-bar__mark {
  flex-shrink: 0;
}

.volunteer-app-bar__eyebrow {
  line-height: 1.4;
  letter-spacing: 0.14em;
  color: rgba(var(--v-theme-primary), 0.88);
}

.volunteer-app-bar__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 599px) {
  .volunteer-app-bar__mark {
    display: none;
  }
}
</style>

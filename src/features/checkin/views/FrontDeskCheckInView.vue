<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { useRegistrationStore } from '@/stores/registrations';
import { useAuthStore } from '@/stores/auth';
import { useTournamentStore } from '@/stores/tournaments';
import { useParticipantResolver } from '@/composables/useParticipantResolver';
import BrandLogo from '@/components/common/BrandLogo.vue';
import BulkCheckInPanel from '@/features/checkin/components/BulkCheckInPanel.vue';
import CheckInHistoryPanel from '@/features/checkin/components/CheckInHistoryPanel.vue';
import RapidCheckInPanel from '@/features/checkin/components/RapidCheckInPanel.vue';
import { computeFrontDeskStats, useFrontDeskCheckInWorkflow } from '@/features/checkin/composables/useFrontDeskCheckInWorkflow';

type FrontDeskMode = 'rapid' | 'bulk';
type FrontDeskTab = 'checkin' | 'history';

const route = useRoute();
const router = useRouter();
const matchStore = useMatchStore();
const notificationStore = useNotificationStore();
const registrationStore = useRegistrationStore();
const authStore = useAuthStore();
const tournamentStore = useTournamentStore();
const { getParticipantName } = useParticipantResolver();

const getPlayerName = (playerId: string): string => {
  const player = registrationStore.players.find((p) => p.id === playerId);
  if (player) return `${player.firstName} ${player.lastName}`;
  // Volunteer desk rows are keyed by registration and carry the kiosk display name.
  return registrationStore.registrations.find((r) => r.playerId === playerId)?.teamName ?? 'Unknown';
};

const tournamentId = computed(() => route.params.tournamentId as string);
/** A check-in volunteer session (no staff sign-in): the desk searches the server instead of listing everyone. */
const isVolunteerDesk = computed(() => !authStore.isAuthenticated);
const tournament = computed(() => tournamentStore.currentTournament);
const categories = computed(() => tournamentStore.categories);
const mode = ref<FrontDeskMode>('rapid');
const activeTab = ref<FrontDeskTab>('checkin');
const scanLoading = ref(false);
const bulkLoading = ref(false);
const selectedIds = ref<string[]>([]);
const pendingQuickCheckInIds = ref<string[]>([]);
const bibStartFrom = ref(101);

/** After one player of a pair checks in: offer the partner (item 26). Stays until the next check-in or a dismiss. */
const partnerPrompt = ref<{ playerName: string; partnerId: string; partnerName: string } | null>(null);

const scanOverlay = ref<{
  type: 'success' | 'error';
  title: string;
  subtitle?: string;
} | null>(null);
let overlayTimer: ReturnType<typeof setTimeout> | null = null;

const getCategoryName = (categoryId: string): string => {
  const category = categories.value.find((item) => item.id === categoryId);
  return category?.name ?? 'Unknown Category';
};

const workflow = useFrontDeskCheckInWorkflow({
  registrations: computed(() => registrationStore.registrations),
  matches: computed(() => matchStore.matches),
  getParticipantName,
  getPlayerName,
  getCategoryName,
  checkInRegistration: async (registrationId: string, participantId?: string) => {
    await registrationStore.checkInRegistration(tournamentId.value, registrationId, participantId);
  },
  undoCheckInRegistration: async (registrationId: string) => {
    await registrationStore.undoCheckInRegistration(
      tournamentId.value,
      registrationId
    );
  },
  claimBib: async (playerId: string, from: number) => {
    return registrationStore.claimPlayerBib(tournamentId.value, playerId, from);
  },
  canAssignBib: () => !isVolunteerDesk.value,
});

let searchTimer: ReturnType<typeof setTimeout> | null = null;
const handleQueryChange = (query: string): void => {
  if (!isVolunteerDesk.value) return;
  if (searchTimer) clearTimeout(searchTimer);
  if (query.length < 2) return;
  searchTimer = setTimeout(() => {
    registrationStore
      .searchCheckInCandidates(tournamentId.value, query, categories.value)
      .catch((error: unknown) => {
        console.error('Error searching check-in candidates:', error);
      });
  }, 250);
};

const urgentItems = workflow.urgentItems;
const recentItems = workflow.recentItems;
const bulkRows = workflow.bulkRows;
const stats = workflow.stats;
const throughput = workflow.throughput;
const bulkUndoToken = workflow.bulkUndoToken;

/**
 * The header counter (item 26). A volunteer desk may not list the roster (SEC-08), so its numbers come from the
 * server's counts-only summary, run through the same maths as the staff desk. Null until the summary loads.
 */
const headerStats = computed(() => {
  if (!isVolunteerDesk.value) return stats.value;
  const summary = registrationStore.checkInSummary;
  if (!summary) return null;
  return computeFrontDeskStats({
    approved: summary.totalPlayers - summary.checkedInPlayers,
    checkedIn: summary.checkedInPlayers,
    noShow: 0,
  });
});

const statsTone = computed(() => {
  const rate = headerStats.value?.ratePercent ?? 0;
  if (rate > 80) return 'success';
  if (rate >= 50) return 'warning';
  return 'error';
});

/** After a check-in or undo at a volunteer desk, reload the counts (staff desks count their own list). */
const refreshDeskCounter = (): void => {
  if (!isVolunteerDesk.value) return;
  registrationStore.fetchCheckInSummary(tournamentId.value).catch((error: unknown) => {
    console.error('Error refreshing the check-in counter:', error);
  });
};

const showScanOverlay = (payload: { type: 'success' | 'error'; title: string; subtitle?: string }): void => {
  scanOverlay.value = payload;
  if (overlayTimer) clearTimeout(overlayTimer);
  overlayTimer = setTimeout(() => {
    scanOverlay.value = null;
  }, 1500);
};

const toggleSelectRow = (registrationId: string): void => {
  if (selectedIds.value.includes(registrationId)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== registrationId);
  } else {
    selectedIds.value = [...selectedIds.value, registrationId];
  }
};

// Only players who still need check-in can be selected (a checked-in row has no checkbox).
const toggleSelectAll = (): void => {
  const selectable = bulkRows.value.filter((row) => row.status === 'approved').map((row) => row.id);
  if (selectable.length > 0 && selectable.every((id) => selectedIds.value.includes(id))) {
    selectedIds.value = [];
  } else {
    selectedIds.value = selectable;
  }
};

/** The toast after a check-in; for one player of a pair it names the partner who is not here yet. */
const announceCheckIn = (result: { name: string; bibNumber?: number | null; partnerNotHere?: { playerId: string; name: string } | null }): void => {
  const bib = result.bibNumber ? ` (Bib ${result.bibNumber})` : '';
  if (result.partnerNotHere) {
    partnerPrompt.value = { playerName: result.name, partnerId: result.partnerNotHere.playerId, partnerName: result.partnerNotHere.name };
    notificationStore.showToast('success', `${result.name} checked in${bib}. Partner ${result.partnerNotHere.name} is not here yet.`);
    return;
  }
  partnerPrompt.value = null;
  notificationStore.showToast('success', `${result.name} checked in${bib}`);
};

const handleScanSubmit = async (raw: string): Promise<void> => {
  scanLoading.value = true;
  try {
    const result = await workflow.processScan(raw, { bibStartFrom: bibStartFrom.value });
    showScanOverlay({
      type: 'success',
      title: `✓ ${result.name} Checked In`,
      subtitle: result.bibNumber ? `Bib #${result.bibNumber} assigned` : undefined,
    });
    announceCheckIn(result);
    refreshDeskCounter();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to process scan';
    showScanOverlay({
      type: 'error',
      title: '⚠ Check-in failed',
      subtitle: message,
    });
    notificationStore.showToast('error', message);
  } finally {
    scanLoading.value = false;
  }
};

const handleQuickCheckIn = async (registrationId: string): Promise<void> => {
  if (pendingQuickCheckInIds.value.includes(registrationId)) return;

  pendingQuickCheckInIds.value = [...pendingQuickCheckInIds.value, registrationId];
  try {
    const result = await workflow.checkInOne(registrationId, bibStartFrom.value);
    announceCheckIn(result);
    refreshDeskCounter();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to check in participant';
    notificationStore.showToast('error', message);
  } finally {
    pendingQuickCheckInIds.value = pendingQuickCheckInIds.value.filter((id) => id !== registrationId);
  }
};

const checkInPartnerToo = async (): Promise<void> => {
  const prompt = partnerPrompt.value;
  if (!prompt) return;
  partnerPrompt.value = null;
  await handleQuickCheckIn(prompt.partnerId);
};

const handleUndoItem = async (registrationId: string): Promise<void> => {
  try {
    await workflow.undoItem(registrationId);
    notificationStore.showToast('success', 'Check-in removed');
    refreshDeskCounter();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to undo check-in';
    notificationStore.showToast('error', message);
  }
};

const handleBulkCheckIn = async (): Promise<void> => {
  if (selectedIds.value.length === 0) {
    notificationStore.showToast('warning', 'No participants selected');
    return;
  }

  bulkLoading.value = true;
  try {
    const result = await workflow.bulkCheckIn(selectedIds.value, bibStartFrom.value);
    const successCount = result.successIds.length;
    const failedCount = result.failed.length;
    if (successCount > 0) refreshDeskCounter();

    if (failedCount > 0) {
      notificationStore.showToast(
        'warning',
        `${successCount} checked in, ${failedCount} failed. Retry failed participants.`
      );
      selectedIds.value = result.failed.map((failure) => failure.id);
    } else {
      notificationStore.showToast('success', `${successCount} participants checked in`);
      selectedIds.value = [];
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Bulk check-in failed';
    notificationStore.showToast('error', message);
  } finally {
    bulkLoading.value = false;
  }
};

const handleBulkUndo = async (): Promise<void> => {
  try {
    const result = await workflow.undoBulk();
    refreshDeskCounter();
    notificationStore.showToast(
      'success',
      `Bulk undo complete (${result.successIds.length} restored)`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Bulk undo failed';
    notificationStore.showToast('error', message);
  }
};

const handleUndoLatestShortcut = async (): Promise<void> => {
  try {
    await workflow.undoLatest();
    notificationStore.showToast('success', 'Last check-in undone: the player is absent in all their events today');
    refreshDeskCounter();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to undo last check-in';
    notificationStore.showToast('warning', message);
  }
};

onMounted(async () => {
  // In volunteer mode the layout loads the tournament from the volunteer session (no staff token).
  if (authStore.isAuthenticated) {
    await tournamentStore.fetchTournament(tournamentId.value);
  }
  registrationStore.subscribeRegistrations(tournamentId.value);
  registrationStore.subscribePlayers(tournamentId.value);
  // A check-in volunteer may not list matches (SEC-08): the "Now Playing" list stays empty instead of a 403 toast.
  if (!isVolunteerDesk.value) matchStore.subscribeAllMatches(tournamentId.value);
  refreshDeskCounter();
});

onUnmounted(() => {
  tournamentStore.unsubscribeAll();
  registrationStore.unsubscribeAll();
  matchStore.unsubscribeAll();
  if (overlayTimer) clearTimeout(overlayTimer);
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<template>
  <v-container
    fluid
    class="frontdesk-checkin pa-0"
  >

    <v-toolbar
      class="frontdesk-checkin__topbar px-3 px-sm-6"
      color="transparent"
      density="comfortable"
      elevation="0"
    >
      <!-- A front-desk PIN session has no tournament dashboard to go back to (item 26). -->
      <v-btn
        v-if="!isVolunteerDesk"
        icon="mdi-arrow-left"
        variant="text"
        class="frontdesk-checkin__back-btn"
        aria-label="Back to tournament dashboard"
        @click="router.push(`/tournaments/${tournamentId}`)"
      />
      <!-- No logo on a phone, so the title is never truncated. -->
      <div class="d-none d-sm-flex">
        <BrandLogo
          variant="mark"
          :width="28"
          :height="28"
          alt="CourtMastr"
          class-name="frontdesk-checkin__app-logo"
        />
      </div>
      <v-toolbar-title class="frontdesk-checkin__toolbar-title">
        <h1 class="frontdesk-checkin__toolbar-heading">
          Check-in
        </h1>
        <span class="frontdesk-checkin__toolbar-subheading">
          {{ tournament?.name }}
        </span>
      </v-toolbar-title>
      <v-spacer />
      <v-btn-toggle
        v-show="activeTab === 'checkin'"
        v-model="mode"
        mandatory
        density="comfortable"
        color="primary"
        variant="flat"
        class="frontdesk-checkin__mode-toggle"
      >
        <v-btn value="rapid">
          Rapid
        </v-btn>
        <v-btn value="bulk">
          Bulk
        </v-btn>
      </v-btn-toggle>
    </v-toolbar>

    <div class="frontdesk-checkin__body px-3 px-sm-6 py-5">
      <!-- One row of stats (#254, #256): the check-in input comes right after it, not under a hero card. -->
      <div
        class="frontdesk-checkin__stats d-flex flex-wrap align-center ga-2 mb-3"
        data-testid="checkin-stats"
      >
        <!-- A volunteer desk may not list the roster (SEC-08): its counter comes from the server's counts. -->
        <v-chip
          v-if="headerStats"
          size="small"
          :color="statsTone"
          variant="tonal"
          data-testid="checkin-rate"
        >
          {{ headerStats.checkedIn }} of {{ headerStats.approvedTotal }} players checked in · {{ headerStats.ratePercent }}%
        </v-chip>
        <v-chip
          v-if="!isVolunteerDesk"
          size="small"
          variant="outlined"
        >
          {{ stats.noShow }} no-show
        </v-chip>
        <v-chip
          size="small"
          variant="outlined"
        >
          {{ throughput.checkInsLastFiveMinutes }} in last 5 min<template v-if="throughput.avgSecondsPerCheckIn > 0">
            · {{ throughput.avgSecondsPerCheckIn }}s each
          </template>
        </v-chip>
        <v-menu :close-on-content-click="false">
          <template #activator="{ props: menuProps }">
            <v-chip
              v-bind="menuProps"
              size="small"
              variant="outlined"
              prepend-icon="mdi-numeric"
            >
              Bib start {{ bibStartFrom }}
            </v-chip>
          </template>
          <v-card class="pa-3">
            <v-text-field
              v-model.number="bibStartFrom"
              label="Bib start"
              type="number"
              min="1"
              density="compact"
              variant="outlined"
              hide-details
              class="frontdesk-checkin__bib-input"
            />
          </v-card>
        </v-menu>
      </div>

      <!-- Tab bar -->
      <v-tabs
        v-model="activeTab"
        color="primary"
        class="mb-4"
      >
        <v-tab value="checkin">
          Check In
        </v-tab>
        <v-tab value="history">
          History
        </v-tab>
      </v-tabs>

      <template v-if="activeTab === 'checkin'">
        <v-alert
          v-if="bulkUndoToken"
          type="info"
          variant="tonal"
          class="mb-4 frontdesk-checkin__undo-alert"
        >
          <div class="d-flex align-center ga-2">
            <span>Bulk undo available for 10 seconds.</span>
            <v-spacer />
            <v-btn
              size="small"
              variant="text"
              @click="handleBulkUndo"
            >
              Undo Bulk
            </v-btn>
          </div>
        </v-alert>

        <v-alert
          v-if="partnerPrompt"
          type="info"
          variant="tonal"
          class="mb-4 frontdesk-checkin__undo-alert"
          data-testid="partner-prompt"
        >
          <div class="d-flex flex-wrap align-center ga-2">
            <span>{{ partnerPrompt.playerName }} checked in. Partner {{ partnerPrompt.partnerName }} is not here yet.</span>
            <v-spacer />
            <v-btn
              variant="tonal"
              color="primary"
              class="frontdesk-checkin__touch"
              data-testid="partner-check-in-btn"
              @click="checkInPartnerToo"
            >
              Check in partner too
            </v-btn>
            <v-btn
              variant="text"
              class="frontdesk-checkin__touch"
              @click="partnerPrompt = null"
            >
              Dismiss
            </v-btn>
          </div>
        </v-alert>

        <div class="frontdesk-checkin__panel-wrap">
          <rapid-check-in-panel
            v-if="mode === 'rapid'"
            class="frontdesk-checkin__panel"
            :urgent-items="urgentItems"
            :recent-items="recentItems"
            :search-rows="bulkRows"
            :loading="scanLoading"
            :pending-ids="pendingQuickCheckInIds"
            @scan-submit="handleScanSubmit"
            @query-change="handleQueryChange"
            @quick-check-in="handleQuickCheckIn"
            @undo-item="handleUndoItem"
            @undo-latest-shortcut="handleUndoLatestShortcut"
          />

          <bulk-check-in-panel
            v-else
            class="frontdesk-checkin__panel"
            :rows="bulkRows"
            :selected-ids="selectedIds"
            :loading="bulkLoading"
            @toggle-row="toggleSelectRow"
            @toggle-all="toggleSelectAll"
            @bulk-check-in="handleBulkCheckIn"
          />
        </div>
      </template>

      <check-in-history-panel v-else />
    </div>

    <div
      v-if="scanOverlay"
      class="frontdesk-checkin__overlay"
      :class="scanOverlay.type === 'success' ? 'frontdesk-checkin__overlay--success' : 'frontdesk-checkin__overlay--error'"
    >
      <div class="text-h5 font-weight-bold">
        {{ scanOverlay.title }}
      </div>
      <div
        v-if="scanOverlay.subtitle"
        class="text-subtitle-1 mt-1"
      >
        {{ scanOverlay.subtitle }}
      </div>
    </div>
  </v-container>
</template>

<style scoped>
.frontdesk-checkin {
  position: relative;
  min-height: 100vh;
  overflow: hidden;
  background: rgb(var(--v-theme-background));
}


.frontdesk-checkin__topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  background: rgba(var(--v-theme-surface), 0.78);
  backdrop-filter: blur(12px);
}

.frontdesk-checkin__back-btn {
  background: rgba(var(--v-theme-primary), 0.08);
}

.frontdesk-checkin__app-logo {
  margin-left: 8px;
  margin-right: 10px;
  border-radius: 10px;
  box-shadow: 0 8px 16px rgba(var(--v-theme-primary), 0.16);
}

.frontdesk-checkin__toolbar-title {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.frontdesk-checkin__toolbar-heading {
  margin: 0;
  white-space: nowrap;
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: 1.05rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.frontdesk-checkin__toolbar-subheading {
  font-size: 0.78rem;
  color: rgba(var(--v-theme-on-surface), 0.64);
}


.frontdesk-checkin__mode-toggle {
  border: 1px solid rgba(var(--v-theme-primary), 0.14);
  background: rgba(var(--v-theme-surface), 0.92);
}

.frontdesk-checkin__body {
  position: relative;
  z-index: 1;
  max-width: 1460px;
  margin: 0 auto;
}











.frontdesk-checkin__bib-input {
  width: 136px;
}

.frontdesk-checkin__touch {
  min-height: 44px;
}










.frontdesk-checkin__undo-alert {
  border-radius: 14px;
  border: 1px solid rgba(var(--v-theme-info), 0.2);
}

.frontdesk-checkin__panel-wrap {
  animation: frontdeskFadeIn 580ms ease-out both;
}

.frontdesk-checkin__panel {
  border-radius: 18px;
}

.frontdesk-checkin__overlay {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: white;
  text-align: center;
  backdrop-filter: blur(3px);
}

.frontdesk-checkin__overlay--success {
  background: rgba(16, 185, 129, 0.56);
}

.frontdesk-checkin__overlay--error {
  background: rgba(239, 68, 68, 0.56);
}

@keyframes frontdeskFadeIn {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (max-width: 599px) {
  /* The title shared the free width with the spacer and was cut to "CHECK-" at 360px (#303). */
  .frontdesk-checkin__toolbar-title {
    gap: 0;
    flex: 0 0 auto;
    margin-inline-start: 8px;
  }

  .frontdesk-checkin__toolbar-subheading {
    display: none;
  }





}
</style>

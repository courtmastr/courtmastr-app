<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useTournamentStore } from '@/stores/tournaments';
import { useRegistrationStore } from '@/stores/registrations';
import { useNotificationStore } from '@/stores/notifications';
import { PLAYER_IDENTITY_V2 } from '@/config/featureFlags';
import { usePlayerCandidatePicker } from '@/composables/usePlayerCandidatePicker';
import FilterBar from '@/components/common/FilterBar.vue';
import PlayerCandidateSuggestions from '@/components/players/PlayerCandidateSuggestions.vue';

import PageHeader, { type PageAction } from '@/components/common/PageHeader.vue';
import CountChipStrip, { type CountChip } from '@/components/common/CountChipStrip.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import { getTournamentStateLabel, normalizeTournamentState } from '@/guards/tournamentState';

const route = useRoute();
const { xs } = useDisplay();
const tournamentStore = useTournamentStore();
const registrationStore = useRegistrationStore();
const notificationStore = useNotificationStore();

const tournamentId = computed(() => route.params.tournamentId as string);
const tournament = computed(() => tournamentStore.currentTournament);
const categories = computed(() => tournamentStore.categories);
const players = computed(() => registrationStore.players);
const registrations = computed(() => registrationStore.registrations);
const loading = computed(() => registrationStore.loading);
const lifecycleState = computed(() => normalizeTournamentState(tournament.value));

// Filter state
const filterCategory = ref<string | null>(null);
const filterStatus = ref<string | null>(null);
const filterSort = ref<string | null>('default');
const searchQuery = ref('');

// Dialog states
const showEditPlayerDialog = ref(false);
const showDeletePlayerDialog = ref(false);
const showAddPlayerDialog = ref(false);

// Edit/Delete state
const editingPlayer = ref<{
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  skillLevel: number;
} | null>(null);
const playerToDeleteId = ref<string | null>(null);

// New player form
const newPlayer = ref({
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  skillLevel: 5,
});
const {
  candidates,
  selectedCandidate,
  isLoading: candidatesLoading,
  search: searchCandidates,
  selectExisting,
  selectCreateNew,
  reset: resetCandidates,
} = usePlayerCandidatePicker();

// Get approved/checked_in registrations (active participants)
const activeRegistrations = computed(() => {
  return registrations.value.filter(r => 
    r.status === 'approved' || r.status === 'checked_in'
  );
});

// Get player IDs from active registrations
const activePlayerIds = computed(() => {
  const ids = new Set<string>();
  activeRegistrations.value.forEach(reg => {
    if (reg.playerId) ids.add(reg.playerId);
    if (reg.partnerPlayerId) ids.add(reg.partnerPlayerId);
  });
  return ids;
});

const checkedInPlayerIds = computed(() => {
  const ids = new Set<string>();
  activeRegistrations.value.forEach((registration) => {
    if (registration.status !== 'checked_in') return;
    if (registration.playerId) ids.add(registration.playerId);
    if (registration.partnerPlayerId) ids.add(registration.partnerPlayerId);
  });
  return ids;
});

const categoryFilterOptions = computed(() => [
  { title: 'All Categories', value: null },
  ...categories.value.map((category) => ({ title: category.name, value: category.id })),
]);

const statusOptions = [
  { title: 'All Statuses', value: null },
  { title: 'Approved', value: 'approved' },
  { title: 'Checked In', value: 'checked_in' },
];

const sortOptions = [
  { title: 'Default', value: 'default' },
  { title: 'Name (A-Z)', value: 'name_asc' },
  { title: 'Name (Z-A)', value: 'name_desc' },
  { title: 'Category (A-Z)', value: 'category_asc' },
  { title: 'Status (A-Z)', value: 'status_asc' },
];

const hasActiveParticipantFilters = computed(() => (
  Boolean(searchQuery.value.trim()) ||
  Boolean(filterCategory.value) ||
  Boolean(filterStatus.value) ||
  (filterSort.value !== null && filterSort.value !== 'default')
));

// Filtered participants (players who are registered)
const filteredParticipants = computed(() => {
  let result = players.value.filter(p => activePlayerIds.value.has(p.id));

  // Filter by search query
  if (searchQuery.value) {
    const query = searchQuery.value.toLowerCase();
    result = result.filter((p) => {
      const fullName = `${p.firstName} ${p.lastName}`.toLowerCase();
      const email = (p.email || '').toLowerCase();
      return fullName.includes(query) || email.includes(query);
    });
  }

  if (filterCategory.value) {
    result = result.filter((player) => hasParticipantInCategory(player.id, filterCategory.value!));
  }

  if (filterStatus.value) {
    result = result.filter((player) => getParticipantStatus(player.id) === filterStatus.value);
  }

  const sorted = [...result];
  switch (filterSort.value) {
    case 'name_asc':
      sorted.sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
      return sorted;
    case 'name_desc':
      sorted.sort((a, b) => `${b.firstName} ${b.lastName}`.localeCompare(`${a.firstName} ${a.lastName}`));
      return sorted;
    case 'category_asc':
      sorted.sort((a, b) => getParticipantCategory(a.id).localeCompare(getParticipantCategory(b.id)));
      return sorted;
    case 'status_asc':
      sorted.sort((a, b) => getParticipantStatus(a.id).localeCompare(getParticipantStatus(b.id)));
      return sorted;
    default:
      return result;
  }
});

// Stats
const participantStats = computed(() => {
  return {
    total: activePlayerIds.value.size,
    checkedIn: checkedInPlayerIds.value.size,
    singles: activeRegistrations.value.filter(r => !r.partnerPlayerId).length,
    doubles: activeRegistrations.value.filter(r => r.partnerPlayerId).length,
  };
});

// Phones fold category and status into the participant's second line.
const tableHeaders = computed(() => (xs.value
  ? [
    { title: 'Participant', key: 'name', sortable: true, width: '100%' },
    { title: '', key: 'actions', sortable: false },
  ]
  : [
    { title: 'Participant', key: 'name', sortable: true },
    { title: 'Category', key: 'category', sortable: true },
    { title: 'Status', key: 'status', sortable: true },
    { title: 'Actions', key: 'actions', sortable: false },
  ]));

// The "All" chip stands for no status filter.
const statusChip = computed<string | null>({
  get: () => filterStatus.value ?? 'all',
  set: (value) => { filterStatus.value = value === null || value === 'all' ? null : value; },
});

const statusChips = computed<CountChip[]>(() => [
  { value: 'all', label: 'All', count: participantStats.value.total },
  { value: 'checked_in', label: 'Checked in', count: participantStats.value.checkedIn, tone: 'live' },
  { value: 'approved', label: 'Approved', count: participantStats.value.total - participantStats.value.checkedIn, tone: 'neutral' },
]);

const headerPrimary = computed<PageAction>(() => ({
  label: 'Manage Registrations',
  icon: 'mdi-format-list-bulleted',
  to: `/tournaments/${tournamentId.value}/registrations`,
}));

const headerOverflow: readonly PageAction[] = [
  { label: 'Add Player', icon: 'mdi-account-plus', handler: () => { showAddPlayerDialog.value = true; } },
];

onMounted(async () => {
  await tournamentStore.fetchTournament(tournamentId.value);
  registrationStore.subscribeRegistrations(tournamentId.value);
  registrationStore.subscribePlayers(tournamentId.value);
});

function getParticipantRegistrations(playerId: string) {
  return activeRegistrations.value.filter((registration) =>
    registration.playerId === playerId || registration.partnerPlayerId === playerId
  );
}

function hasParticipantInCategory(playerId: string, categoryId: string): boolean {
  return getParticipantRegistrations(playerId).some((registration) => registration.categoryId === categoryId);
}

function getParticipantCategories(playerId: string): string[] {
  const categoryIds = Array.from(new Set(
    getParticipantRegistrations(playerId).map((registration) => registration.categoryId)
  ));

  return categoryIds
    .map((categoryId) => categories.value.find((category) => category.id === categoryId)?.name || 'Unknown')
    .sort((a, b) => a.localeCompare(b));
}

function getParticipantCategory(playerId: string): string {
  const categoryNames = getParticipantCategories(playerId);
  return categoryNames.length > 0 ? categoryNames.join(', ') : '-';
}

function getParticipantStatus(playerId: string): string {
  const participantRegistrations = getParticipantRegistrations(playerId);
  if (participantRegistrations.length === 0) return 'unknown';
  if (participantRegistrations.some((registration) => registration.status === 'checked_in')) {
    return 'checked_in';
  }
  if (participantRegistrations.some((registration) => registration.status === 'approved')) {
    return 'approved';
  }
  return participantRegistrations[0].status;
}

function openEditPlayerDialog(player: any) {
  editingPlayer.value = {
    id: player.id,
    firstName: player.firstName,
    lastName: player.lastName,
    email: player.email || '',
    phone: player.phone || '',
    skillLevel: player.skillLevel || 5,
  };
  showEditPlayerDialog.value = true;
}

async function savePlayer() {
  if (!editingPlayer.value) return;

  try {
    await registrationStore.updatePlayer(tournamentId.value, editingPlayer.value.id, {
      firstName: editingPlayer.value.firstName,
      lastName: editingPlayer.value.lastName,
      email: editingPlayer.value.email,
      phone: editingPlayer.value.phone,
      skillLevel: editingPlayer.value.skillLevel,
    });
    notificationStore.showToast('success', 'Player updated successfully');
    showEditPlayerDialog.value = false;
    editingPlayer.value = null;
  } catch (error) {
    notificationStore.showToast('error', 'Failed to update player');
  }
}

function requestDeletePlayer(playerId: string) {
  playerToDeleteId.value = playerId;
  showDeletePlayerDialog.value = true;
}

async function confirmDeletePlayer() {
  if (!playerToDeleteId.value) return;
  showDeletePlayerDialog.value = false;
  try {
    await registrationStore.deletePlayer(playerToDeleteId.value);
    notificationStore.showToast('success', 'Player deleted');
  } catch (error) {
    notificationStore.showToast('error', 'Failed to delete player');
  }
}

async function addPlayer() {
  try {
    await registrationStore.addPlayer(tournamentId.value, {
      firstName: newPlayer.value.firstName,
      lastName: newPlayer.value.lastName,
      email: newPlayer.value.email,
      phone: newPlayer.value.phone,
      skillLevel: newPlayer.value.skillLevel,
    }, PLAYER_IDENTITY_V2 ? selectedCandidate.value : undefined);
    notificationStore.showToast('success', 'Player added successfully');
    showAddPlayerDialog.value = false;
    resetPlayerForm();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to add player';
    notificationStore.showToast('error', message);
  }
}

async function searchNewPlayerCandidates(): Promise<void> {
  if (!PLAYER_IDENTITY_V2) return;

  const firstName = newPlayer.value.firstName.trim();
  const lastName = newPlayer.value.lastName.trim();
  const email = newPlayer.value.email.trim();
  const phone = newPlayer.value.phone.trim();

  if (!firstName || !lastName || (!email && !phone)) {
    resetCandidates();
    return;
  }

  await searchCandidates({
    firstName,
    lastName,
    email: email || null,
    phone: phone || null,
  });
}

function resetPlayerForm() {
  newPlayer.value = {
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    skillLevel: 5,
  };
  resetCandidates();
}

watch(showAddPlayerDialog, (isOpen) => {
  if (!isOpen) {
    resetCandidates();
  }
});

function clearFilters() {
  searchQuery.value = '';
  filterCategory.value = null;
  filterStatus.value = null;
  filterSort.value = 'default';
}
</script>

<template>
  <v-container fluid>
    <PageHeader
      title="Participants"
      :context="tournament?.name"
      :subtitle="`${participantStats.singles} singles entries, ${participantStats.doubles} doubles teams`"
      :back-to="`/tournaments/${tournamentId}`"
      back-label="Back to the tournament"
      :primary-action="headerPrimary"
      :overflow="headerOverflow"
    >
      <template #status>
        <StatusChip
          :tone="lifecycleState === 'LIVE' ? 'live' : 'neutral'"
          :label="getTournamentStateLabel(lifecycleState)"
          data-testid="participants-state"
        />
      </template>
    </PageHeader>

    <!-- Counts that also filter by status -->
    <CountChipStrip
      v-model="statusChip"
      :items="statusChips"
      :loading="loading"
      class="mb-4"
    />

    <!-- Participants Table -->
    <v-card>
      <v-card-text class="pb-0">
        <filter-bar
          :search="searchQuery"
          :category="filterCategory"
          :status="filterStatus"
          :sort="filterSort"
          :enable-category="true"
          :enable-status="false"
          :enable-court="false"
          :category-options="categoryFilterOptions"
          :status-options="statusOptions"
          :sort-options="sortOptions"
          search-label="Search"
          search-placeholder="Search participants"
          :has-active-filters="hasActiveParticipantFilters"
          @update:search="searchQuery = $event"
          @update:category="filterCategory = $event"
          @update:status="filterStatus = $event"
          @update:sort="filterSort = $event"
          @clear="clearFilters"
        />
      </v-card-text>

      <v-data-table
        :items="filteredParticipants"
        :headers="tableHeaders"
        :loading="loading"
        class="participants-table"
        :mobile="false"
        show-expand
        item-value="id"
      >
        <template #item.name="{ item }">
          <div class="participants-name d-flex align-center py-2">
            <v-avatar
              size="36"
              color="primary"
              class="mr-3"
            >
              <span class="text-caption">{{ item.firstName.charAt(0) }}</span>
            </v-avatar>
            <div>
              <div class="font-weight-medium">
                {{ item.firstName }} {{ item.lastName }}
              </div>
              <div
                v-if="xs"
                class="participants-meta"
              >
                <span>{{ getParticipantCategories(item.id).join(', ') }}</span>
                <StatusChip
                  :tone="getParticipantStatus(item.id) === 'checked_in' ? 'live' : 'neutral'"
                  :label="getParticipantStatus(item.id) === 'checked_in' ? 'Checked in' : 'Approved'"
                />
              </div>
              <div
                v-else
                class="participants-meta"
              >
                {{ item.email || 'No email' }}
              </div>
            </div>
          </div>
        </template>

        <template #item.category="{ item }">
          <div class="d-flex flex-wrap gap-1">
            <v-chip
              v-for="categoryName in getParticipantCategories(item.id)"
              :key="`${item.id}-${categoryName}`"
              size="small"
              variant="outlined"
            >
              {{ categoryName }}
            </v-chip>
          </div>
        </template>

        <template #item.status="{ item }">
          <StatusChip
            :tone="getParticipantStatus(item.id) === 'checked_in' ? 'live' : 'neutral'"
            :label="getParticipantStatus(item.id) === 'checked_in' ? 'Checked in' : 'Approved'"
          />
        </template>

        <template #item.actions="{ item }">
          <div
            class="d-flex justify-end"
          >
            <v-btn
              icon="mdi-pencil"
              size="small"
              variant="text"
              color="primary"
              title="Edit Player"
              :aria-label="`Edit player ${item.firstName} ${item.lastName}`"
              @click="openEditPlayerDialog(item)"
            />
            <v-btn
              icon="mdi-delete"
              size="small"
              variant="text"
              color="error"
              title="Delete Player"
              :aria-label="`Delete player ${item.firstName} ${item.lastName}`"
              @click="requestDeletePlayer(item.id)"
            />
          </div>
        </template>

        <template #[`item.data-table-expand`]="{ item, internalItem, isExpanded, props: expandProps }">
          <v-btn
            v-bind="expandProps"
            :aria-label="`Details for ${item.firstName} ${item.lastName}`"
            :aria-expanded="isExpanded(internalItem)"
          />
        </template>

        <template #expanded-row="{ columns, item }">
          <tr>
            <td
              :colspan="columns.length"
              class="bg-grey-lighten-5 pa-4"
            >
              <div class="d-flex flex-wrap gap-4 text-body-2">
                <div><strong>Skill Level:</strong> {{ item.skillLevel || 5 }} / 10</div>
                <div><strong>Email:</strong> {{ item.email || 'No email' }}</div>
                <div><strong>Phone:</strong> {{ item.phone || 'No phone' }}</div>
              </div>
            </td>
          </tr>
        </template>
      </v-data-table>

      <v-card-text v-if="filteredParticipants.length === 0 && !loading">
        <div class="text-center py-8 text-grey">
          <v-icon size="64">
            mdi-account-off
          </v-icon>
          <p class="mt-4 text-h6">
            No participants found
          </p>
          <p class="text-body-2">
            {{ searchQuery ? 'Try adjusting your search' : 'Add players and approve registrations to see participants here' }}
          </p>
          <v-btn
            v-if="!searchQuery"
            color="primary"
            class="mt-4"
            :to="`/tournaments/${tournamentId}/registrations`"
          >
            Go to Registrations
          </v-btn>
        </div>
      </v-card-text>
    </v-card>

    <!-- Add Player Dialog -->
    <v-dialog
      v-model="showAddPlayerDialog"
      max-width="500"
    >
      <v-card>
        <v-card-title>Add Player</v-card-title>
        <v-card-text>
          <v-row>
            <v-col cols="6">
              <v-text-field
                v-model="newPlayer.firstName"
                label="First Name"
                required
                variant="outlined"
              />
            </v-col>
            <v-col cols="6">
              <v-text-field
                v-model="newPlayer.lastName"
                label="Last Name"
                required
                variant="outlined"
              />
            </v-col>
          </v-row>
          <v-text-field
            v-model="newPlayer.email"
            label="Email"
            type="email"
            variant="outlined"
            prepend-inner-icon="mdi-email"
            @blur="searchNewPlayerCandidates"
          />
          <v-text-field
            v-model="newPlayer.phone"
            label="Phone"
            variant="outlined"
            prepend-inner-icon="mdi-phone"
            @blur="searchNewPlayerCandidates"
          />
          <PlayerCandidateSuggestions
            v-if="PLAYER_IDENTITY_V2 && (candidatesLoading || candidates.length > 0)"
            :candidates="candidates"
            :selected-player-id="selectedCandidate"
            :is-loading="candidatesLoading"
            class="mb-4"
            @select-existing="selectExisting"
            @create-new="selectCreateNew"
          />
          <div class="mt-4">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-1">Skill Level</span>
              <v-chip
                color="primary"
                variant="tonal"
              >
                {{ newPlayer.skillLevel }} / 10
              </v-chip>
            </div>
            <v-slider
              v-model="newPlayer.skillLevel"
              min="1"
              max="10"
              step="1"
              thumb-label="always"
              color="primary"
              track-color="grey-lighten-2"
            >
              <template #prepend>
                <span class="text-caption text-grey">Beginner</span>
              </template>
              <template #append>
                <span class="text-caption text-grey">Expert</span>
              </template>
            </v-slider>
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="showAddPlayerDialog = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            @click="addPlayer"
          >
            Add Player
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Edit Player Dialog -->
    <v-dialog
      v-model="showEditPlayerDialog"
      max-width="500"
    >
      <v-card v-if="editingPlayer">
        <v-card-title>
          <v-icon start>
            mdi-account-edit
          </v-icon>
          Edit Player
        </v-card-title>
        <v-card-text>
          <v-row>
            <v-col cols="6">
              <v-text-field
                v-model="editingPlayer.firstName"
                label="First Name"
                required
                variant="outlined"
              />
            </v-col>
            <v-col cols="6">
              <v-text-field
                v-model="editingPlayer.lastName"
                label="Last Name"
                required
                variant="outlined"
              />
            </v-col>
          </v-row>
          <v-text-field
            v-model="editingPlayer.email"
            label="Email"
            type="email"
            variant="outlined"
            prepend-inner-icon="mdi-email"
          />
          <v-text-field
            v-model="editingPlayer.phone"
            label="Phone"
            variant="outlined"
            prepend-inner-icon="mdi-phone"
          />
          <div class="mt-4">
            <div class="d-flex align-center justify-space-between mb-2">
              <span class="text-body-1">Skill Level</span>
              <v-chip
                color="primary"
                variant="tonal"
              >
                {{ editingPlayer.skillLevel }} / 10
              </v-chip>
            </div>
            <v-slider
              v-model="editingPlayer.skillLevel"
              min="1"
              max="10"
              step="1"
              thumb-label="always"
              color="primary"
              track-color="grey-lighten-2"
            >
              <template #prepend>
                <span class="text-caption text-grey">Beginner</span>
              </template>
              <template #append>
                <span class="text-caption text-grey">Expert</span>
              </template>
            </v-slider>
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="showEditPlayerDialog = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            @click="savePlayer"
          >
            Save Changes
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Delete Confirmation Dialog -->
    <v-dialog
      v-model="showDeletePlayerDialog"
      max-width="400"
    >
      <v-card>
        <v-card-title class="text-h6">
          <v-icon
            color="error"
            class="mr-2"
          >
            mdi-alert
          </v-icon>
          Delete Player?
        </v-card-title>
        <v-card-text>
          This action cannot be undone. The player will be removed from the tournament.
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="showDeletePlayerDialog = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="error"
            variant="elevated"
            @click="confirmDeletePlayer"
          >
            Delete
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-container>
</template>

<style scoped>
.participants-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--cm-space-2);
  color: var(--cm-muted);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
}

.participants-meta :deep(.status-chip) {
  white-space: nowrap;
}

/* Phones: a participant is a two-line list row (name, then category and status), so the cells stay tight. */
@media (max-width: 599px) {
  .participants-table :deep(.v-table__wrapper > table > tbody > tr > td),
  .participants-table :deep(.v-table__wrapper > table > thead > tr > th) {
    padding-inline: var(--cm-space-2);
  }

  .participants-name .v-avatar {
    display: none;
  }
}
</style>

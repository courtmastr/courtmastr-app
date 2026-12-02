<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import draggable from 'vuedraggable';
import { useTournamentStore } from '@/stores/tournaments';
import { useCourtQueueStore } from '@/stores/courtQueue';
import { useMatchStore } from '@/stores/matches';
import { useNotificationStore } from '@/stores/notifications';
import { useDialogManager } from '@/composables/useDialogManager';
import { mapBoard } from '@/features/tournaments/composables/useCourtBoard';
import { COURT_BAND, courtBandState, movedCourtIds, nextPlannedMatch } from '@/features/tournaments/utils/courtBand';
import type { Court, CourtStatus, Match } from '@/types';

const props = defineProps<{
  tournamentId: string;
}>();

const tournamentStore = useTournamentStore();
const notificationStore = useNotificationStore();

const courtQueue = useCourtQueueStore();
const matchStore = useMatchStore();

const courts = computed(() => tournamentStore.courts);

// Spec 06 6b: the board says what is on or called to each court; its waiting list holds the planned next matches.
const board = computed(() => (courtQueue.boardTournamentId === props.tournamentId ? mapBoard(courtQueue.board, (id) => matchStore.findMatch(id)) : { courts: [], waiting: [] }));
const entryOf = (courtId: string) => board.value.courts.find((e) => e.court.id === courtId);
const waitingMatches = computed(() => board.value.waiting.map((w) => w.match));
const stateOf = (court: Court) => courtBandState(court, entryOf(court.id)?.currentMatch, entryOf(court.id)?.onDeckMatch);
const bandOf = (court: Court) => COURT_BAND[stateOf(court)];
const pairing = (m: Match): string => `${m.participant1Name ?? 'TBD'} vs ${m.participant2Name ?? 'TBD'}`;
const currentLine = (court: Court): string => {
  const entry = entryOf(court.id);
  if (entry?.currentMatch) return `Now: ${pairing(entry.currentMatch)}`;
  if (entry?.onDeckMatch) return `Called: ${pairing(entry.onDeckMatch)}`;
  return 'No match on court';
};
const nextLine = (court: Court): string | null => {
  const next = nextPlannedMatch(waitingMatches.value, court.id);
  if (!next?.plannedStartAt) return null;
  return `Next: ${pairing(next)} at ${next.plannedStartAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
};
const loadBoard = (): void => {
  void courtQueue.loadBoard(props.tournamentId);
};
onMounted(loadBoard);
watch(() => props.tournamentId, loadBoard);

// Drag to reorder, with Move earlier / Move later as the non-drag alternative (WCAG 2.5.7).
const ordering = ref(false);
const draggedCourts = computed({
  get: () => courts.value,
  set: (next: Court[]) => void saveOrder(next.map((c) => c.id)),
});
async function saveOrder(courtIds: string[]): Promise<void> {
  if (courtIds.join() === courts.value.map((c) => c.id).join()) return;
  ordering.value = true;
  try {
    await tournamentStore.reorderCourts(props.tournamentId, courtIds);
  } catch (error) {
    notificationStore.showToast('error', 'Could not save the court order. Reload and try again.');
  } finally {
    ordering.value = false;
  }
}
const moveCourt = (index: number, step: -1 | 1): Promise<void> => saveOrder(movedCourtIds(courts.value.map((c) => c.id), index, step));

// Dialog state management
const { dialogs, open, close } = useDialogManager(['court', 'deleteCourt', 'addMultiple', 'maintenance']);
const maintenanceCourt = ref<Court | null>(null);
const maintenanceReason = ref('');
const editingCourt = ref<Court | null>(null);
const loading = ref(false);
const courtToDelete = ref<Court | null>(null);
const multipleCourtCount = ref(4);

// Form state
const form = ref({
  name: '',
  number: 1,
  status: 'available' as CourtStatus,
});

const statusOptions: { value: CourtStatus; title: string; color: string }[] = [
  { value: 'available', title: 'Available', color: 'success' },
  { value: 'in_use', title: 'In Use', color: 'info' },
  { value: 'maintenance', title: 'Maintenance', color: 'warning' },
];

function openAddDialog() {
  editingCourt.value = null;
  const nextNumber = courts.value.length + 1;
  form.value = {
    name: `Court ${nextNumber}`,
    number: nextNumber,
    status: 'available',
  };
  open('court');
}

function openEditDialog(court: Court) {
  editingCourt.value = court;
  form.value = {
    name: court.name,
    number: court.number,
    status: court.status,
  };
  open('court');
}

async function saveCourt() {
  if (!form.value.name.trim()) {
    notificationStore.showToast('error', 'Court name is required');
    return;
  }

  loading.value = true;
  try {
    const courtData = {
      name: form.value.name,
      number: form.value.number,
      status: form.value.status,
    };

    if (editingCourt.value) {
      await tournamentStore.updateCourt(props.tournamentId, editingCourt.value.id, courtData);
      notificationStore.showToast('success', 'Court updated');
    } else {
      await tournamentStore.addCourt(props.tournamentId, courtData);
      notificationStore.showToast('success', 'Court added');
    }
    close('court');
  } catch (error) {
    notificationStore.showToast('error', 'Failed to save court');
  } finally {
    loading.value = false;
  }
}

function requestDeleteCourt(court: Court) {
  if (court.status === 'in_use') {
    notificationStore.showToast('error', 'Cannot delete court while in use');
    return;
  }
  courtToDelete.value = court;
  open('deleteCourt');
}

async function confirmDeleteCourt() {
  if (!courtToDelete.value) return;
  close('deleteCourt');
  try {
    await tournamentStore.deleteCourt(props.tournamentId, courtToDelete.value.id);
    notificationStore.showToast('success', 'Court deleted');
  } catch (error) {
    notificationStore.showToast('error', 'Failed to delete court');
  }
}

function openMaintenanceDialog(court: Court) {
  maintenanceCourt.value = court;
  maintenanceReason.value = '';
  open('maintenance');
}

async function confirmMaintenance() {
  const court = maintenanceCourt.value;
  const reason = maintenanceReason.value.trim();
  if (!court || !reason) return;
  loading.value = true;
  try {
    const result = await tournamentStore.setCourtMaintenance(props.tournamentId, court.id, reason);
    // The server records the maintenance and any reassignment in the activity feed.
    const moved = result.reassignedMatches.length;
    notificationStore.showToast('success', moved > 0 ? `${court.name} set to maintenance. ${moved} match(es) reassigned.` : `${court.name} set to maintenance`);
    close('maintenance');
    loadBoard();
  } catch (error) {
    notificationStore.showToast('error', 'Failed to update court status');
  } finally {
    loading.value = false;
  }
}

async function restoreCourt(court: Court) {
  try {
    await tournamentStore.restoreCourtFromMaintenance(props.tournamentId, court.id);
    notificationStore.showToast('success', `${court.name} is now available`);
    loadBoard();
  } catch (error) {
    notificationStore.showToast('error', 'Failed to update court status');
  }
}

function openAddMultipleDialog() {
  multipleCourtCount.value = 4;
  open('addMultiple');
}

async function confirmAddMultipleCourts() {
  const numCourts = multipleCourtCount.value;
  if (isNaN(numCourts) || numCourts < 1 || numCourts > 20) {
    notificationStore.showToast('error', 'Please enter a number between 1 and 20');
    return;
  }
  close('addMultiple');
  loading.value = true;
  try {
    const startNumber = courts.value.length + 1;
    for (let i = 0; i < numCourts; i++) {
      const courtNumber = startNumber + i;
      await tournamentStore.addCourt(props.tournamentId, {
        name: `Court ${courtNumber}`,
        number: courtNumber,
        status: 'available',
      });
    }
    notificationStore.showToast('success', `Added ${numCourts} courts`);
  } catch (error) {
    notificationStore.showToast('error', 'Failed to add courts');
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div>
    <!-- Header -->
    <div class="d-flex justify-space-between align-center mb-4">
      <h3 class="text-h6">
        Courts ({{ courts.length }})
      </h3>
      <div>
        <v-btn
          variant="outlined"
          class="mr-2"
          :loading="loading"
          @click="openAddMultipleDialog"
        >
          Add Multiple
        </v-btn>
        <v-btn
          color="primary"
          prepend-icon="mdi-plus"
          data-testid="add-court-btn"
          @click="openAddDialog"
        >
          Add Court
        </v-btn>
      </div>
    </div>

    <!-- Court Grid: drag a card by its handle, or use Move earlier / Move later -->
    <p
      v-if="courts.length > 1"
      class="text-body-2 text-medium-emphasis mb-2"
    >
      Drag a court by its handle to change the order everyone sees.
    </p>
    <draggable
      v-if="courts.length > 0"
      v-model="draggedCourts"
      item-key="id"
      handle=".court-drag-handle"
      :disabled="ordering"
      class="v-row"
      data-testid="court-grid"
    >
      <template #item="{ element: court, index }">
        <v-col
          cols="12"
          sm="6"
          md="4"
          lg="3"
        >
          <v-card
            variant="outlined"
            class="court-card"
            :class="`court-card--${stateOf(court)}`"
            data-testid="court-card"
          >
            <v-card-item>
              <template #prepend>
                <v-icon
                  class="court-drag-handle"
                  icon="mdi-drag-vertical"
                  :aria-label="`Drag ${court.name} to reorder`"
                />
              </template>
              <v-card-title>{{ court.name }}</v-card-title>
              <template #append>
                <v-chip
                  size="small"
                  variant="tonal"
                  :color="bandOf(court).color"
                  data-testid="court-band"
                >
                  {{ bandOf(court).label }}
                </v-chip>
              </template>
            </v-card-item>
            <v-card-text class="pt-0">
              <div
                class="text-body-2"
                data-testid="court-current"
              >
                {{ currentLine(court) }}
              </div>
              <div
                v-if="nextLine(court)"
                class="text-body-2 text-medium-emphasis"
                data-testid="court-next"
              >
                {{ nextLine(court) }}
              </div>
            </v-card-text>
            <v-card-actions>
              <v-btn
                v-if="court.status === 'available'"
                size="small"
                variant="text"
                data-testid="court-maintenance-btn"
                @click="openMaintenanceDialog(court)"
              >
                Set maintenance
              </v-btn>
              <v-btn
                v-else-if="court.status === 'maintenance'"
                size="small"
                variant="text"
                @click="restoreCourt(court)"
              >
                Set available
              </v-btn>
              <v-spacer />
              <v-btn
                size="small"
                variant="text"
                prepend-icon="mdi-pencil"
                data-testid="edit-court-btn"
                :aria-label="`Edit ${court.name}`"
                @click="openEditDialog(court)"
              >
                Edit
              </v-btn>
              <v-menu>
                <template #activator="{ props: menuProps }">
                  <v-btn
                    v-bind="menuProps"
                    icon="mdi-dots-vertical"
                    size="small"
                    variant="text"
                    :aria-label="`More actions for ${court.name}`"
                    data-testid="court-menu-btn"
                  />
                </template>
                <v-list density="compact">
                  <v-list-item
                    prepend-icon="mdi-chevron-left"
                    title="Move earlier"
                    :disabled="ordering || index === 0"
                    data-testid="court-move-earlier"
                    @click="moveCourt(index, -1)"
                  />
                  <v-list-item
                    prepend-icon="mdi-chevron-right"
                    title="Move later"
                    :disabled="ordering || index === courts.length - 1"
                    data-testid="court-move-later"
                    @click="moveCourt(index, 1)"
                  />
                  <v-list-item
                    prepend-icon="mdi-delete"
                    title="Delete"
                    class="court-card__delete"
                    :disabled="court.status === 'in_use'"
                    data-testid="delete-court-btn"
                    @click="requestDeleteCourt(court)"
                  />
                </v-list>
              </v-menu>
            </v-card-actions>
          </v-card>
        </v-col>
      </template>
    </draggable>

    <!-- Empty State -->
    <v-card
      v-else
      class="text-center py-8"
    >
      <v-icon
        size="48"
        class="court-empty__icon"
      >
        mdi-badminton
      </v-icon>
      <p class="court-empty__text mt-2">
        No courts configured. Add courts to start scheduling matches.
      </p>
      <v-btn
        color="primary"
        class="mt-4"
        @click="openAddMultipleDialog"
      >
        Add Courts
      </v-btn>
    </v-card>

    <!-- Add/Edit Dialog -->
    <v-dialog
      v-model="dialogs.court"
      max-width="400"
      persistent
    >
      <v-card>
        <v-card-title>
          {{ editingCourt ? 'Edit Court' : 'Add Court' }}
        </v-card-title>
        <v-card-text>
          <v-text-field
            v-model="form.name"
            label="Court Name"
            data-testid="court-name-input"
            placeholder="e.g., Court 1, Main Court, etc."
          />
          <v-text-field
            v-model.number="form.number"
            label="Court Number"
            type="number"
            min="1"
            hint="Used for ordering"
            persistent-hint
          />
          <v-select
            v-model="form.status"
            :items="statusOptions"
            item-title="title"
            item-value="value"
            label="Status"
          >
            <template #item="{ item, props }">
              <v-list-item v-bind="props">
                <template #prepend>
                  <v-icon :color="item.raw.color">
                    mdi-circle
                  </v-icon>
                </template>
              </v-list-item>
            </template>
          </v-select>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="close('court')"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            data-testid="save-court-btn"
            :loading="loading"
            @click="saveCourt"
          >
            {{ editingCourt ? 'Update' : 'Add' }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Delete Court Confirmation Dialog -->
    <v-dialog
      v-model="dialogs.deleteCourt"
      max-width="400"
      persistent
    >
      <v-card>
        <v-card-title>Delete Court?</v-card-title>
        <v-card-text>
          Delete "{{ courtToDelete?.name }}"? This cannot be undone.
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="close('deleteCourt')"
          >
            Cancel
          </v-btn>
          <v-btn
            color="error"
            @click="confirmDeleteCourt"
          >
            Delete
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Maintenance reason (never a browser pop-up) -->
    <v-dialog
      v-model="dialogs.maintenance"
      max-width="420"
      persistent
    >
      <v-card>
        <v-card-title>Put {{ maintenanceCourt?.name }} into maintenance?</v-card-title>
        <v-card-text>
          <p class="text-body-2 mb-3">
            A match waiting for this court moves to another one.
          </p>
          <v-text-field
            v-model="maintenanceReason"
            label="Reason"
            placeholder="e.g. Wet floor, broken net"
            counter="300"
            maxlength="300"
            autofocus
            data-testid="maintenance-reason"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="close('maintenance')"
          >
            Cancel
          </v-btn>
          <v-btn
            color="warning"
            variant="flat"
            :loading="loading"
            :disabled="!maintenanceReason.trim()"
            data-testid="maintenance-confirm"
            @click="confirmMaintenance"
          >
            Set maintenance
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Add Multiple Courts Dialog -->
    <v-dialog
      v-model="dialogs.addMultiple"
      max-width="400"
      persistent
    >
      <v-card>
        <v-card-title>Add Multiple Courts</v-card-title>
        <v-card-text>
          <v-text-field
            v-model.number="multipleCourtCount"
            label="Number of courts"
            type="number"
            min="1"
            max="20"
            hint="Between 1 and 20"
            persistent-hint
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="close('addMultiple')"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            @click="confirmAddMultipleCourts"
          >
            Add
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.court-card {
  border-left-width: 6px;
  height: 100%;
}
.court-card--live { border-left-color: var(--cm-live); }
.court-card--ready { border-left-color: var(--cm-neutral); }
.court-card--called { border-left-color: var(--cm-ready); }
.court-card--free { border-left-color: var(--cm-neutral); }
.court-card--closed { border-left-color: var(--cm-ready); }
.court-card__delete { color: var(--cm-problem); }
.court-empty__icon,
.court-empty__text { color: var(--cm-muted); }
.court-empty__text { font-size: var(--cm-text-ui); }
.court-drag-handle {
  cursor: grab;
}
</style>

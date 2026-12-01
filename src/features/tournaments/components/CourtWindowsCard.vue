<script setup lang="ts">
// Planner windows editor (spec 03 PR 3c): the tournament's own court time for the day, per court. Other holders'
// windows are not listed here; the grid hatches them with their name.
import { computed, ref } from 'vue';
import { useMatchScheduleStore } from '@/stores/schedule';
import { useNotificationStore } from '@/stores/notifications';
import { isApiError } from '@/services/api';
import { windowRefusal } from '@/features/tournaments/utils/ledgerConflicts';
import { formatExportTime } from '@/features/tournaments/utils/scheduleExport';
import type { Court } from '@/types';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';

const props = defineProps<{ tournamentId: string; day: string; courts: Court[]; venueDay: VenueDay }>();

const scheduleStore = useMatchScheduleStore();
const notificationStore = useNotificationStore();

const courtName = (id: string | null): string => props.courts.find((c) => c.id === id)?.name ?? 'The court';
const courtOrder = (id: string): number => props.courts.find((c) => c.id === id)?.number ?? Number.MAX_SAFE_INTEGER;

const ownWindows = computed(() =>
  props.venueDay.windows
    .filter((w) => w.own)
    .sort((a, b) => courtOrder(a.courtId) - courtOrder(b.courtId) || a.startAt.localeCompare(b.startAt)),
);
const range = (startAt: string, endAt: string): string => `${formatExportTime(new Date(startAt))} to ${formatExportTime(new Date(endAt))}`;

const courtId = ref<string | null>(null);
const startTime = ref('');
const endTime = ref('');
const busy = ref<string | null>(null);
const refusal = ref<string | null>(null);

const instant = (hhmm: string): string => new Date(`${props.day}T${hhmm}`).toISOString();
const canAdd = computed(() => Boolean(courtId.value && startTime.value && endTime.value && endTime.value > startTime.value) && busy.value === null);
const courtItems = computed(() => props.courts.map((c) => ({ title: c.name, value: c.id })));

const run = async (key: string, action: () => Promise<unknown>, success: string, fallback: string): Promise<boolean> => {
  busy.value = key;
  refusal.value = null;
  try {
    await action();
    notificationStore.showToast('success', success);
    return true;
  } catch (err) {
    console.error(`${fallback}:`, err);
    if (scheduleStore.notice) return false;
    const words = windowRefusal(err, courtName);
    if (words) refusal.value = words;
    else notificationStore.showToast('error', isApiError(err) ? err.userMessage : fallback);
    return false;
  } finally {
    busy.value = null;
  }
};

const add = async (): Promise<void> => {
  if (!canAdd.value || !courtId.value) return;
  const body = { courtId: courtId.value, startAt: instant(startTime.value), endAt: instant(endTime.value) };
  const ok = await run('add', () => scheduleStore.bookWindow(props.tournamentId, props.day, body), 'Court time added', 'Could not add the court time');
  if (ok) {
    startTime.value = '';
    endTime.value = '';
  }
};

const remove = (windowId: string): Promise<boolean> =>
  run(windowId, () => scheduleStore.releaseWindow(props.tournamentId, props.day, windowId), 'Court time removed', 'Could not remove the court time');
</script>

<template>
  <v-card
    variant="outlined"
    data-testid="planner-windows"
  >
    <v-card-title class="text-subtitle-1">
      Court time
    </v-card-title>
    <v-card-text>
      <p class="text-body-2 text-medium-emphasis mb-2">
        The tournament's own time on each court for {{ day }}. Courts with none are open to plan.
      </p>
      <v-list density="compact">
        <v-list-item
          v-for="w in ownWindows"
          :key="w.id"
          :title="courtName(w.courtId)"
          :subtitle="range(w.startAt, w.endAt)"
          :data-testid="`window-row-${w.id}`"
        >
          <template #append>
            <v-btn
              variant="text"
              size="small"
              :disabled="busy !== null"
              :loading="busy === w.id"
              data-testid="window-remove"
              @click="remove(w.id)"
            >
              Remove
            </v-btn>
          </template>
        </v-list-item>
      </v-list>
      <div class="d-flex flex-wrap ga-2 align-center mt-2">
        <v-select
          v-model="courtId"
          :items="courtItems"
          label="Court"
          density="compact"
          hide-details
          style="min-width: 140px"
          data-testid="window-court"
        />
        <v-text-field
          v-model="startTime"
          type="time"
          label="From"
          density="compact"
          hide-details
          data-testid="window-start"
        />
        <v-text-field
          v-model="endTime"
          type="time"
          label="To"
          density="compact"
          hide-details
          data-testid="window-end"
        />
        <v-btn
          color="primary"
          variant="flat"
          :disabled="!canAdd"
          :loading="busy === 'add'"
          @click="add"
        >
          Add
        </v-btn>
      </div>
      <v-alert
        v-if="refusal"
        type="warning"
        variant="tonal"
        density="compact"
        class="mt-2"
        data-testid="windows-refusal"
      >
        {{ refusal }}
      </v-alert>
    </v-card-text>
  </v-card>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { useMatchScheduleStore } from '@/stores/schedule';
import { useTournamentStore } from '@/stores/tournaments';
import { isApiError } from '@/services/api';
import BaseDialog from '@/components/common/BaseDialog.vue';
import MoveAnywayDialog from '@/features/tournaments/dialogs/MoveAnywayDialog.vue';
import { ledgerRefusal } from '@/features/tournaments/utils/ledgerConflicts';
import type { VenueDay } from '@/features/tournaments/utils/venueDayGrid';
import type { Match, Court } from '@/types';
import { logger } from '@/utils/logger';
import { toDateTimeLocalValue } from '@/utils/dateTime';

// Planner move (spec 03 PR 3c): places or moves one match's slot on the venue day. A refusal names the rule, the
// people or court, and the conflicting slot; an organizer may move anyway over rest time only, with a reason.
const props = defineProps<{
  modelValue: boolean;
  match: Match | null;
  tournamentId: string;
  day: string;
  courts: Court[];
  venueDay: VenueDay;
  matchLabel: (matchId: string) => string;
  matchDurationMinutes?: number;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'saved': [];
}>();

const scheduleStore = useMatchScheduleStore();
const notificationStore = useNotificationStore();
const authStore = useAuthStore();
const tournamentStore = useTournamentStore();

const courtId = ref<string | null>(null);
const startTime = ref('');
const durationMinutes = ref(30);
const loading = ref(false);
const refusal = ref<string[]>([]);
/** The refused move's conflicts while the organizer decides whether to move anyway. */
const moveAnywayMessage = ref<string | null>(null);

const slot = computed(() => props.venueDay.slots.find((s) => s.matchId === props.match?.id));
const canUnschedule = computed(() => Boolean(slot.value && !slot.value.locked && !slot.value.published));
const canSave = computed(() => Boolean(courtId.value && startTime.value && Number(durationMinutes.value) > 0));

watch(() => props.modelValue, (isOpen) => {
  if (!isOpen || !props.match) return;
  const s = slot.value;
  courtId.value = s?.courtId ?? props.courts[0]?.id ?? null;
  startTime.value = s ? toDateTimeLocalValue(s.startAt).slice(11) : '';
  durationMinutes.value = s ? Math.round((Date.parse(s.endAt) - Date.parse(s.startAt)) / 60_000) : (props.matchDurationMinutes ?? 30);
  refusal.value = [];
  moveAnywayMessage.value = null;
});

const courtName = (id: string | null): string => props.courts.find((c) => c.id === id)?.name ?? 'The court';

async function unschedule(): Promise<void> {
  if (!props.match || !canUnschedule.value) return;
  loading.value = true;
  refusal.value = [];
  scheduleStore.showNotice(null);
  try {
    await scheduleStore.removeSlot(props.tournamentId, props.day, props.match.id);
    notificationStore.showToast('success', 'Match taken off the plan');
    emit('saved');
    emit('update:modelValue', false);
  } catch (error) {
    logger.error('Error taking the match off the plan:', error);
    if (!scheduleStore.notice) notificationStore.showToast('error', isApiError(error) ? `Could not take the match off the plan: ${error.userMessage}` : 'Could not take the match off the plan');
  } finally {
    loading.value = false;
  }
}

async function save(reason?: string): Promise<void> {
  if (!props.match || !canSave.value || !courtId.value) return;
  const start = new Date(`${props.day}T${startTime.value}`);
  const end = new Date(start.getTime() + Number(durationMinutes.value) * 60_000);
  loading.value = true;
  refusal.value = [];
  scheduleStore.showNotice(null);
  try {
    await scheduleStore.placeSlot(props.tournamentId, props.day, props.match.id, {
      courtId: courtId.value,
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      ...(reason ? { override: { reason } } : {}),
    });
    notificationStore.showToast('success', 'Match moved');
    moveAnywayMessage.value = null;
    emit('saved');
    emit('update:modelValue', false);
  } catch (error) {
    logger.error('Error moving the match:', error);
    moveAnywayMessage.value = null;
    // A raced command already shows the re-check banner.
    if (scheduleStore.notice) return;
    const refused = ledgerRefusal(error, props.venueDay, { court: courtName, match: props.matchLabel });
    const organizer = authStore.canManageTournament(props.tournamentId, tournamentStore.currentTournament?.orgId);
    if (refused?.canMoveAnyway && organizer && !reason) moveAnywayMessage.value = refused.lines.join(' ');
    else if (refused) refusal.value = refused.lines;
    else notificationStore.showToast('error', isApiError(error) ? `Could not move the match: ${error.userMessage}` : 'Could not move the match');
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    title="Move match"
    max-width="500"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <div
      v-if="match"
      class="text-subtitle-1 font-weight-bold mb-3"
    >
      {{ matchLabel(match.id) }} on {{ day }}
    </div>

    <v-select
      v-model="courtId"
      :items="courts"
      item-title="name"
      item-value="id"
      label="Court"
      variant="outlined"
      class="mb-3"
    />

    <div class="d-flex ga-3">
      <v-text-field
        v-model="startTime"
        type="time"
        label="Start"
        variant="outlined"
        data-testid="move-start"
      />
      <v-text-field
        v-model.number="durationMinutes"
        type="number"
        min="5"
        step="5"
        label="Minutes"
        variant="outlined"
        data-testid="move-duration"
      />
    </div>

    <v-alert
      v-if="refusal.length > 0"
      type="error"
      variant="tonal"
      density="compact"
      data-testid="move-refusal"
    >
      <div class="font-weight-medium mb-1">
        This move is refused:
      </div>
      <div
        v-for="line in refusal"
        :key="line"
      >
        {{ line }}
      </div>
    </v-alert>

    <template #actions>
      <v-btn
        v-if="slot"
        variant="text"
        color="error"
        :disabled="loading || !canUnschedule"
        :title="canUnschedule ? undefined : 'Unlock or unpublish it first'"
        @click="unschedule()"
      >
        Take off the plan
      </v-btn>
      <v-spacer />
      <v-btn
        variant="text"
        :disabled="loading"
        @click="$emit('update:modelValue', false)"
      >
        Cancel
      </v-btn>
      <v-btn
        color="primary"
        variant="flat"
        :loading="loading"
        :disabled="!canSave"
        @click="save()"
      >
        Save
      </v-btn>
    </template>
  </BaseDialog>
  <MoveAnywayDialog
    :model-value="moveAnywayMessage !== null"
    :message="moveAnywayMessage ?? ''"
    :loading="loading"
    @update:model-value="!$event && (moveAnywayMessage = null)"
    @confirm="save($event)"
  />
</template>

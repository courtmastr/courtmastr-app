<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useNotificationStore } from '@/stores/notifications';
import { useCourtQueueStore } from '@/stores/courtQueue';
import BaseDialog from '@/components/common/BaseDialog.vue';
import type { Match } from '@/types';
import { buildGlobalMatchKey } from '@/features/tournaments/utils/matchDisplayIdentity';
import { logger } from '@/utils/logger';

const props = defineProps<{
  modelValue: boolean;
  courtId: string | null;
  courtName: string;
  matches: Match[];
  tournamentId: string;
  getParticipantName: (id: string | undefined) => string;
  getCategoryName: (id: string) => string;
  getMatchScopeLabel: (match: Match) => string | null;
  getMatchDisplayCode: (match: Match) => string;
  /** Waiting matches that cannot be assigned because their time is not published. */
  unpublishedCount?: number;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'assigned': [];
  'publishSchedule': [];
}>();

const courtQueueStore = useCourtQueueStore();
const notificationStore = useNotificationStore();

const selectedMatchKey = ref<string | null>(null);
const loading = ref(false);

// Reset selection when dialog opens
watch(() => props.modelValue, (isOpen) => {
  if (isOpen) selectedMatchKey.value = null;
});

const sortedMatches = computed(() => {
  return [...props.matches].sort((a, b) => {
    const aTime = (a.plannedStartAt ?? a.scheduledTime)?.getTime() ?? Number.POSITIVE_INFINITY;
    const bTime = (b.plannedStartAt ?? b.scheduledTime)?.getTime() ?? Number.POSITIVE_INFINITY;
    if (aTime !== bTime) return aTime - bTime;
    return a.round - b.round || a.matchNumber - b.matchNumber;
  });
});

const close = (): void => {
  emit('update:modelValue', false);
};

function getMatchKey(match: Match): string {
  return buildGlobalMatchKey(match);
}

async function assignMatch(): Promise<void> {
  const match = props.matches.find((candidate) => getMatchKey(candidate) === selectedMatchKey.value);
  if (!match || !props.courtId) return;
  
  loading.value = true;
  try {
    await courtQueueStore.assignCourt(
      props.tournamentId,
      match.id,
      props.courtId,
      match.categoryId,
      match.levelId
    );
    notificationStore.showToast('success', 'Match assigned to court!');
    emit('assigned');
    emit('update:modelValue', false);
  } catch (err: unknown) {
    logger.error('Error assigning match:', err);
    const message = err instanceof Error ? err.message : 'Failed to assign match';
    notificationStore.showToast('error', message);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    :title="`Assign Match → ${courtName}`"
    max-width="520"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <!-- Empty state -->
    <v-alert
      v-if="!sortedMatches.length"
      type="info"
      variant="tonal"
      class="mb-4"
    >
      <div class="text-subtitle-2">
        <template v-if="unpublishedCount && unpublishedCount > 0">
          No matches are ready. {{ unpublishedCount }} {{ unpublishedCount === 1 ? 'is' : 'are' }} waiting for a published time.
        </template>
        <template v-else>
          No matches are ready.
        </template>
      </div>
      <div
        v-if="!unpublishedCount"
        class="text-body-2"
      >
        Only matches with a published time and checked-in players can go on court.
      </div>
      <v-btn
        v-if="unpublishedCount && unpublishedCount > 0"
        color="primary"
        variant="flat"
        class="mt-3"
        min-height="44"
        prepend-icon="mdi-calendar-check"
        @click="emit('publishSchedule')"
      >
        Publish schedule
      </v-btn>
    </v-alert>

    <!-- Match list -->
    <v-list
      v-else
      density="compact"
      lines="two"
    >
      <v-list-item
        v-for="match in sortedMatches"
        :key="getMatchKey(match)"
        :active="selectedMatchKey === getMatchKey(match)"
        active-color="primary"
        @click="selectedMatchKey = getMatchKey(match)"
      >
        <template #prepend>
          <div class="d-flex flex-column align-start ga-1">
            <v-chip
              size="x-small"
              variant="tonal"
              color="primary"
            >
              {{ getCategoryName(match.categoryId) }}
            </v-chip>
            <v-chip
              v-if="getMatchScopeLabel(match)"
              size="x-small"
              variant="outlined"
              color="secondary"
            >
              {{ getMatchScopeLabel(match) }}
            </v-chip>
          </div>
        </template>

        <template #title>
          {{ getParticipantName(match.participant1Id) }} vs {{ getParticipantName(match.participant2Id) }}
        </template>

        <template #subtitle>
          {{ getMatchDisplayCode(match) }} · R{{ match.round }} · Match #{{ match.matchNumber }}
        </template>

        <template #append>
          <v-icon
            v-if="selectedMatchKey === getMatchKey(match)"
            icon="mdi-check-circle"
            color="primary"
            size="18"
          />
        </template>
      </v-list-item>
    </v-list>

    <template #actions>
      <v-spacer />
      <v-btn
        variant="text"
        :disabled="loading"
        @click="close"
      >
        Cancel
      </v-btn>
      <v-btn
        color="primary"
        variant="flat"
        :loading="loading"
        :disabled="!selectedMatchKey || loading"
        @click="assignMatch"
      >
        Assign to Court
      </v-btn>
    </template>
  </BaseDialog>
</template>

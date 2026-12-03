<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Match, Category, Court } from '@/types';
import { useMatchIdentification } from '@/composables/useMatchIdentification';
import type { WaitingEntry } from '@/features/tournaments/composables/useCourtBoard';
import { blockerText } from '@/features/tournaments/utils/blockerText';

interface Props {
  matches: Match[];
  categories: Category[];
  getParticipantName: (id: string | undefined) => string;
  getCategoryName: (id: string) => string;
  selectedMatchKey?: string | null;
  enableAssign?: boolean;
  canAssignMatch?: (match: Match) => boolean;
  getAssignBlockedReason?: (match: Match) => string;
  /** Matches on hold: shown with an "On hold" chip and a Resume button instead of Assign. */
  heldMatchIds?: Set<string>;
  /** Every waiting match only needs a published time: the header offers "Publish schedule". */
  allBlockedByPublish?: boolean;
  /**
   * The court board's waiting list (slice 2). When given, the rows are these matches in server order and each
   * row shows the server's blockers by name; Call to court and Override become available.
   */
  waiting?: WaitingEntry[] | null;
  /** Courts that can take a call now (open, nothing on deck). */
  callableCourts?: Court[];
  /** Organizers may override soft blockers (rest, check-in) with a reason; floor staff never see the button. */
  canOverride?: boolean;
  /** Tournament timezone for blocker times. */
  timeZone?: string;
  /** A command for this match is running. */
  isBusy?: (matchId: string) => boolean;
}

const { formatMatchNumber } = useMatchIdentification();

const props = withDefaults(defineProps<Props>(), {
  selectedMatchKey: null,
  enableAssign: true,
  canAssignMatch: undefined,
  getAssignBlockedReason: undefined,
  heldMatchIds: undefined,
  allBlockedByPublish: false,
  waiting: null,
  callableCourts: () => [],
  canOverride: false,
  timeZone: undefined,
  isBusy: () => false,
});

interface QueueMatchRef {
  matchId: string;
  categoryId: string;
  levelId?: string;
}

const emit = defineEmits<{
  select: [ref: QueueMatchRef];
  assign: [ref: QueueMatchRef];
  resume: [ref: QueueMatchRef];
  publishSchedule: [];
  call: [request: { matchId: string; courtId: string; overrideReason?: string }];
}>();

const usesBoard = computed(() => Array.isArray(props.waiting));
const waitingById = computed(() => new Map((props.waiting ?? []).map((w) => [w.match.id, w])));
const entryOf = (match: Match): WaitingEntry | undefined => waitingById.value.get(match.id);
const blockerLines = (match: Match): string[] => (entryOf(match)?.blockers ?? []).map((b) => blockerText(b, props.timeZone));
const isHardBlocked = (match: Match): boolean => Boolean(entryOf(match)?.hardBlocked);
const isClear = (match: Match): boolean => (entryOf(match)?.blockers.length ?? 0) === 0;
const showOverride = (match: Match): boolean => props.canOverride && Boolean(entryOf(match)?.overridable) && props.callableCourts.length > 0;
// The page's own gates (a published time, registration check-in) still apply on top of the server's blockers.
const passesPageGate = (match: Match): boolean => (props.canAssignMatch ? props.canAssignMatch(match) : true);
const showCallMenu = (match: Match): boolean => usesBoard.value && !isHeld(match) && isClear(match) && passesPageGate(match);

// Override: an organizer picks a court and gives the reason the server records in the audit.
const OVERRIDE_REASON_MAX = 500;
const overrideMatch = ref<Match | null>(null);
const overrideCourtId = ref<string | null>(null);
const overrideReason = ref('');
const overrideValid = computed(() => {
  const reason = overrideReason.value.trim();
  return Boolean(overrideCourtId.value) && reason.length >= 1 && reason.length <= OVERRIDE_REASON_MAX;
});
const openOverride = (match: Match): void => {
  overrideMatch.value = match;
  overrideCourtId.value = props.callableCourts[0]?.id ?? null;
  overrideReason.value = '';
};
const closeOverride = (): void => {
  overrideMatch.value = null;
};
const confirmOverride = (): void => {
  if (!overrideMatch.value || !overrideCourtId.value || !overrideValid.value) return;
  emit('call', { matchId: overrideMatch.value.id, courtId: overrideCourtId.value, overrideReason: overrideReason.value.trim() });
  closeOverride();
};

// Sort queue by planned time first so released matches return to planned slot.
// Fallback to legacy scheduledTime, then round and match number.
const sortedMatches = computed(() => {
  if (props.waiting) return props.waiting.map((w) => w.match);
  return [...props.matches]
    .filter(m => m.status === 'ready' || m.status === 'scheduled')
    .sort((a, b) => {
      const aTime = (a.plannedStartAt ?? a.scheduledTime)?.getTime() ?? Number.POSITIVE_INFINITY;
      const bTime = (b.plannedStartAt ?? b.scheduledTime)?.getTime() ?? Number.POSITIVE_INFINITY;
      if (aTime !== bTime) return aTime - bTime;

      if (a.round !== b.round) return a.round - b.round;
      if (a.matchNumber !== b.matchNumber) return a.matchNumber - b.matchNumber;

      return 0;
    });
});

const readyCount = computed(() => 
  props.matches.filter(m => m.status === 'ready').length
);

const scheduledCount = computed(() => 
  props.matches.filter(m => m.status === 'scheduled').length
);

function getMatchPriorityLabel(match: Match): string {
  if (match.round === 1) return 'R1';
  if (match.round <= 3) return `R${match.round}`;
  return `R${match.round}`;
}

function getMatchKey(match: Match): string {
  return `${match.categoryId}-${match.id}`;
}

function isSelected(match: Match): boolean {
  return props.selectedMatchKey === getMatchKey(match);
}

// On the API a match waits in the queue as `scheduled` and becomes `ready` once it is on a court, so a queued
// match is assignable in either status while it has no court.
function isQueuedForCourt(match: Match): boolean {
  return (match.status === 'ready' || match.status === 'scheduled') && !match.courtId;
}

function isHeld(match: Match): boolean {
  return Boolean(props.heldMatchIds?.has(match.id)) && isQueuedForCourt(match);
}

function showAssignButton(match: Match): boolean {
  if (!isQueuedForCourt(match) || props.enableAssign === false) return false;
  if (isHeld(match)) return false;
  if (usesBoard.value) return isClear(match) && passesPageGate(match);
  if (!props.canAssignMatch) return true;
  return props.canAssignMatch(match);
}

function getBlockedReason(match: Match): string {
  if (!props.getAssignBlockedReason) return '';
  return props.getAssignBlockedReason(match);
}
</script>

<template>
  <div class="ready-queue">
    <!-- Header -->
    <div class="ready-queue__header d-flex align-center flex-wrap px-3 py-2 border-b">
      <v-icon
        size="16"
        class="mr-2"
        color="primary"
      >
        mdi-playlist-play
      </v-icon>
      <span
        class="font-weight-bold"
        style="font-size:13px;color: var(--cm-ink);"
      >Ready Queue</span>
      <v-spacer />
      <v-chip
        size="x-small"
        variant="tonal"
        color="warning"
        class="mr-1 flex-shrink-0"
      >
        {{ readyCount }} ready
      </v-chip>
      <v-chip
        v-if="scheduledCount > 0"
        size="x-small"
        variant="tonal"
        color="primary"
        class="flex-shrink-0"
      >
        {{ scheduledCount }} scheduled
      </v-chip>
      <v-btn
        v-if="allBlockedByPublish"
        variant="text"
        color="primary"
        size="small"
        class="ml-1"
        @click="emit('publishSchedule')"
      >
        Publish schedule
      </v-btn>
    </div>

    <!-- Queue List -->
    <v-list
      density="compact"
      class="ready-queue__list pa-0"
    >
      <template
        v-for="(match, index) in sortedMatches"
        :key="getMatchKey(match)"
      >
        <v-list-item
          :class="['ready-queue__item', { 'ready-queue__item--selected': isSelected(match) }]"
          :active="isSelected(match)"
          @click="emit('select', { matchId: match.id, categoryId: match.categoryId, levelId: match.levelId })"
        >
          <template #prepend>
            <div class="d-flex flex-column align-center mr-3">
              <span class="text-caption font-weight-bold">{{ index + 1 }}</span>
              <v-chip
                size="x-small"
                :color="match.status === 'ready' ? 'warning' : 'info'"
                variant="tonal"
                label
                class="mt-1"
              >
                {{ getMatchPriorityLabel(match) }}
              </v-chip>
            </div>
          </template>

          <v-list-item-title class="text-body-2 font-weight-medium d-flex align-start ready-queue__names">
            <v-chip
              size="x-small"
              variant="outlined"
              color="primary"
              class="mr-2 ready-queue__code"
            >
              {{ formatMatchNumber(match, categories) }}
            </v-chip>
            <span class="ready-queue__name">{{ getParticipantName(match.participant1Id) }}</span>
          </v-list-item-title>

          <v-list-item-subtitle class="text-caption ready-queue__name">
            vs {{ getParticipantName(match.participant2Id) }}
          </v-list-item-subtitle>

          <div
            v-if="usesBoard && blockerLines(match).length > 0"
            class="d-flex flex-wrap ga-1 mt-1"
            data-testid="queue-blockers"
          >
            <v-chip
              v-for="line in blockerLines(match)"
              :key="line"
              size="x-small"
              variant="tonal"
              :color="isHardBlocked(match) ? 'error' : 'warning'"
              label
              class="ready-queue__blocker"
            >
              {{ line }}
            </v-chip>
          </div>
          
          <template #append>
            <div class="d-flex flex-column align-end">
              <span class="text-caption text-medium-emphasis">
                {{ getCategoryName(match.categoryId) }}
              </span>
              <v-btn
                v-if="showAssignButton(match)"
                size="x-small"
                variant="tonal"
                color="success"
                class="mt-1"
                prepend-icon="mdi-plus"
                @click.stop="emit('assign', { matchId: match.id, categoryId: match.categoryId, levelId: match.levelId })"
              >
                Assign
              </v-btn>
              <v-menu
                v-if="showCallMenu(match)"
                location="bottom end"
              >
                <template #activator="{ props: menuProps }">
                  <v-btn
                    v-bind="menuProps"
                    size="x-small"
                    variant="tonal"
                    color="primary"
                    class="mt-1"
                    prepend-icon="mdi-bullhorn-outline"
                    :disabled="callableCourts.length === 0 || isBusy(match.id)"
                    data-testid="queue-call"
                    @click.stop
                  >
                    Call to court
                  </v-btn>
                </template>
                <v-list density="compact">
                  <v-list-item
                    v-for="court in callableCourts"
                    :key="court.id"
                    :title="court.name"
                    :data-testid="`queue-call-court-${court.id}`"
                    @click="emit('call', { matchId: match.id, courtId: court.id })"
                  />
                </v-list>
              </v-menu>
              <v-btn
                v-if="usesBoard && showOverride(match)"
                size="x-small"
                variant="text"
                color="warning"
                class="mt-1"
                :disabled="isBusy(match.id)"
                data-testid="queue-override"
                @click.stop="openOverride(match)"
              >
                Override
              </v-btn>
              <template v-if="isHeld(match)">
                <v-chip
                  size="x-small"
                  variant="tonal"
                  color="warning"
                  label
                  class="mt-1 ready-queue__code"
                >
                  On hold
                </v-chip>
                <v-btn
                  size="small"
                  variant="text"
                  color="primary"
                  @click.stop="emit('resume', { matchId: match.id, categoryId: match.categoryId, levelId: match.levelId })"
                >
                  Resume
                </v-btn>
              </template>
              <span
                v-if="!isHeld(match) && !showAssignButton(match) && isQueuedForCourt(match) && getBlockedReason(match)"
                class="text-caption text-warning mt-1 ready-queue__blocked-reason"
              >
                {{ getBlockedReason(match) }}
              </span>
            </div>
          </template>
        </v-list-item>
      </template>
    </v-list>

    <v-dialog
      :model-value="Boolean(overrideMatch)"
      max-width="440"
      @update:model-value="(open) => { if (!open) closeOverride(); }"
    >
      <v-card
        v-if="overrideMatch"
        data-testid="override-dialog"
      >
        <v-card-title class="text-subtitle-1 font-weight-bold">
          Override and call to court
        </v-card-title>
        <v-card-text>
          <div class="text-body-2 mb-3">
            {{ blockerLines(overrideMatch).join('. ') }}
          </div>
          <v-select
            v-model="overrideCourtId"
            :items="callableCourts"
            item-title="name"
            item-value="id"
            label="Court"
            density="compact"
            variant="outlined"
          />
          <v-textarea
            v-model="overrideReason"
            label="Reason (recorded in the audit)"
            :counter="OVERRIDE_REASON_MAX"
            :maxlength="OVERRIDE_REASON_MAX"
            rows="2"
            auto-grow
            variant="outlined"
            data-testid="override-reason"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="closeOverride"
          >
            Cancel
          </v-btn>
          <v-btn
            color="warning"
            variant="flat"
            :disabled="!overrideValid"
            data-testid="override-confirm"
            @click="confirmOverride"
          >
            Override and call
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Empty State -->
    <div
      v-if="sortedMatches.length === 0"
      class="ready-queue__empty text-center pa-6"
    >
      <v-icon
        size="40"
        color="grey-lighten-1"
        class="mb-3"
      >
        mdi-playlist-check
      </v-icon>
      <div class="text-body-2 text-medium-emphasis">
        No matches ready
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        All caught up!
      </div>
    </div>
  </div>
</template>

<style scoped>
.ready-queue {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--cm-surface);
  overflow: hidden;
}

.ready-queue__header {
  flex-shrink: 0;
}

.ready-queue__list {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.ready-queue__item {
  cursor: pointer;
  transition: background-color 0.15s ease;
}

.ready-queue__item + .ready-queue__item {
  /* A border, not a v-divider: a separator is not an allowed child of the list role (axe aria-required-children). */
  border-top: 1px solid var(--cm-line);
}

.ready-queue__item:hover {
  background-color: var(--cm-primary-tint);
}

.ready-queue__item--selected {
  background-color: var(--cm-primary-tint);
}

.ready-queue__blocked-reason {
  /* Two reasons ("Waiting for check-in • Needs a published time") wrap; the row never scrolls sideways. */
  max-width: 160px;
  text-align: right;
  line-height: 1.2;
  white-space: normal;
  overflow-wrap: anywhere;
}

/* Doubles names wrap to two lines instead of being cut mid-pair. */
.ready-queue__name {
  white-space: normal;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
}

.ready-queue__names {
  white-space: normal;
}

.ready-queue__code {
  flex-shrink: 0;
}

.ready-queue__blocker {
  white-space: normal;
  height: auto !important;
  min-height: 20px;
}

.ready-queue__empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}

/* Phone: category, reason and actions sit under the names so the names keep the full row width. */
@media (max-width: 599px) {
  .ready-queue__item {
    grid-template-areas: "prepend content" "prepend append";
    grid-template-columns: max-content 1fr;
  }

  .ready-queue__item :deep(.v-list-item__append) {
    justify-self: start;
  }

  .ready-queue__item :deep(.v-list-item__append) > div {
    align-items: flex-start !important;
  }

  .ready-queue__blocked-reason {
    max-width: none;
    text-align: left;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ready-queue__item {
    transition: none;
  }
}
</style>

<script setup lang="ts">
import { computed } from 'vue';
import { useMatchDisplay } from '@/composables/useMatchDisplay';
import { useDurationFormatter } from '@/composables/useDurationFormatter';
import type { Court, Match } from '@/types';

interface Alert {
  id: string;
  type: 'idle_court' | 'late_match' | 'unassigned_ready' | 'maintenance' | 'assignment_blocked' | 'schedule_unpublished' | 'auto_assign_decision';
  severity: 'warning' | 'error' | 'info';
  title: string;
  message: string;
  action?: {
    label: string;
    handler: () => void;
  };
  courtId?: string;
  match?: Match;
}

interface AssignmentGateSummary {
  blocked: number;
  blockedByCheckIn: number;
  blockedBySchedule: number;
  blockedByPublish: number;
}

interface AutoAssignDecisionAlert {
  title: string;
  message: string;
  severity: 'info' | 'warning';
}

interface Props {
  courts: Court[];
  matches: Match[];
  matchDurationMinutes?: number; // Configured expected duration
  idleThresholdMinutes?: number; // Threshold for idle court alert (default 10)
  lateThresholdMinutes?: number; // Threshold for late match (default 30)
  getParticipantName?: (id: string | undefined) => string;
  getCategoryName: (id: string) => string;
  assignmentGateSummary?: AssignmentGateSummary;
  recentAutoAssignDecision?: AutoAssignDecisionAlert | null;
}

const props = withDefaults(defineProps<Props>(), {
  matchDurationMinutes: 20,
  idleThresholdMinutes: 10,
  lateThresholdMinutes: 30,
});

const emit = defineEmits<{
  assignToCourt: [courtId: string];
  viewMatch: [match: Match];
  releaseCourt: [courtId: string];
  goToCheckIn: [];
  publishSchedule: [];
}>();

const { getMatchDisplayName } = useMatchDisplay();
const { formatDuration } = useDurationFormatter();

const now = computed(() => new Date());

// Calculate alerts based on current state
const alerts = computed((): Alert[] => {
  const result: Alert[] = [];

  // 1. Idle courts while matches are ready: identical rows collapse into one ("{n} courts free").
  const availableCourts = props.courts.filter(c => c.status === 'available');
  const hasReadyMatches = props.matches.some(m => m.status === 'ready');
  if (hasReadyMatches && availableCourts.length > 0) {
    const [firstCourt] = availableCourts;
    result.push({
      id: 'idle-courts',
      type: 'idle_court',
      severity: 'info',
      title: availableCourts.length === 1 ? `${firstCourt.name} available` : `${availableCourts.length} courts free`,
      message: 'Ready to assign matches',
      courtId: firstCourt.id,
    });
  }

  // 2. Late matches (in_progress for > threshold)
  const inProgressMatches = props.matches.filter(m => m.status === 'in_progress' && m.startedAt);
  
  for (const match of inProgressMatches) {
    const startTime = match.startedAt instanceof Date 
      ? match.startedAt 
      : match.startedAt ? new Date(match.startedAt) : new Date();
    const durationMinutes = (now.value.getTime() - startTime.getTime()) / (1000 * 60);
    
    if (durationMinutes > props.lateThresholdMinutes) {
      const court = props.courts.find(c => c.id === match.courtId);
      result.push({
        id: `late-${match.categoryId}-${match.id}`,
        type: 'late_match',
        severity: 'warning',
        title: 'Match Running Long',
        message: `${getMatchDisplayName(match)} on ${court?.name || 'Unknown Court'} - ${formatDuration(durationMinutes)}`,
        match,
      });
    }
  }

  // 3. Unassigned ready matches (ready for > threshold without court)
  const readyMatches = props.matches.filter(m => m.status === 'ready' && !m.courtId);
  
  for (const match of readyMatches) {
    // If match has been ready for a while
    const readyTime = match.updatedAt instanceof Date 
      ? match.updatedAt 
      : match.updatedAt ? new Date(match.updatedAt) : null;
    
    if (readyTime) {
      const waitMinutes = (now.value.getTime() - readyTime.getTime()) / (1000 * 60);
      if (waitMinutes > props.idleThresholdMinutes) {
        result.push({
          id: `unassigned-${match.categoryId}-${match.id}`,
          type: 'unassigned_ready',
          severity: 'warning',
          title: 'Match Waiting for Court',
          message: `${getMatchDisplayName(match)} waiting ${formatDuration(waitMinutes)}`,
          match,
        });
      }
    } else {
      // No ready timestamp - still show as waiting
      result.push({
        id: `unassigned-${match.categoryId}-${match.id}`,
        type: 'unassigned_ready',
        severity: 'info',
        title: 'Match Ready for Court',
        message: `${getMatchDisplayName(match)} ready to assign`,
        match,
      });
    }
  }

  // 4. Courts in maintenance
  const maintenanceCourts = props.courts.filter(c => c.status === 'maintenance');

  for (const court of maintenanceCourts) {
    result.push({
      id: `maintenance-${court.id}`,
      type: 'maintenance',
      severity: 'info',
      title: `${court.name} in Maintenance`,
      message: 'Court unavailable for matches',
      courtId: court.id,
    });
  }

  // 5. Assignment gate blockers: an unpublished time has its own row with a "Publish schedule" action;
  // matches waiting only for check-in open the check-in desk.
  if (props.assignmentGateSummary && props.assignmentGateSummary.blocked > 0) {
    const summary = props.assignmentGateSummary;
    if (summary.blockedByPublish > 0) {
      result.push({
        id: 'schedule_unpublished',
        type: 'schedule_unpublished',
        severity: 'warning',
        title: `${summary.blockedByPublish} ${summary.blockedByPublish === 1 ? 'match has' : 'matches have'} no published time`,
        message: 'Publish the schedule to assign courts.',
        action: { label: 'Publish schedule', handler: () => emit('publishSchedule') },
      });
    }
    if (summary.blockedByCheckIn > 0) {
      result.push({
        id: 'assignment_blocked',
        type: 'assignment_blocked',
        severity: 'warning',
        title: `${summary.blockedByCheckIn} ${summary.blockedByCheckIn === 1 ? 'match is' : 'matches are'} waiting for check-in`,
        message: 'Open the check-in desk to mark players present.',
      });
    }
  }

  if (props.recentAutoAssignDecision) {
    result.unshift({
      id: 'auto_assign_decision',
      type: 'auto_assign_decision',
      severity: props.recentAutoAssignDecision.severity,
      title: props.recentAutoAssignDecision.title,
      message: props.recentAutoAssignDecision.message,
    });
  }

  // Sort by severity: error > warning > info
  const severityOrder = { error: 0, warning: 1, info: 2 };
  result.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  return result;
});

const alertCount = computed(() => alerts.value.length);
const warningCount = computed(() => alerts.value.filter(a => a.severity === 'warning').length);
const errorCount = computed(() => alerts.value.filter(a => a.severity === 'error').length);

function getAlertIcon(type: Alert['type']): string {
  switch (type) {
    case 'idle_court':
      return 'mdi-badminton';
    case 'late_match':
      return 'mdi-clock-alert';
    case 'unassigned_ready':
      return 'mdi-account-clock';
    case 'maintenance':
      return 'mdi-wrench';
    case 'assignment_blocked':
      return 'mdi-shield-alert';
    case 'schedule_unpublished':
      return 'mdi-calendar-alert';
    case 'auto_assign_decision':
      return 'mdi-robot-happy-outline';
    default:
      return 'mdi-alert';
  }
}

function getAlertColor(severity: Alert['severity']): string {
  switch (severity) {
    case 'error':
      return 'error';
    case 'warning':
      return 'warning';
    case 'info':
    default:
      return 'info';
  }
}

function handleAlertClick(alert: Alert) {
  if (alert.action) {
    alert.action.handler();
  } else if (alert.type === 'assignment_blocked') {
    emit('goToCheckIn');
  } else if (alert.courtId && alert.type === 'idle_court') {
    emit('assignToCourt', alert.courtId);
  } else if (alert.match) {
    emit('viewMatch', alert.match);
  }
}
</script>

<template>
  <div class="alerts-panel">
    <!-- Header -->
    <div class="alerts-panel__header d-flex align-center px-3 py-2 border-b">
      <v-icon
        size="16"
        class="mr-2"
        :color="errorCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'success'"
      >
        mdi-bell
      </v-icon>
      <span
        class="font-weight-bold"
        style="font-size:13px;color: var(--cm-ink);"
      >Alerts</span>
      <v-spacer />
      <v-chip
        v-if="alertCount > 0"
        size="x-small"
        :color="errorCount > 0 ? 'error' : 'warning'"
        variant="tonal"
      >
        {{ alertCount }}
      </v-chip>
      <v-chip
        v-else
        size="x-small"
        variant="tonal"
        color="success"
      >
        All Good
      </v-chip>
    </div>

    <!-- Alerts List -->
    <v-list
      density="compact"
      class="alerts-panel__list pa-0"
    >
      <template
        v-for="(alert, index) in alerts"
        :key="alert.id"
      >
        <v-list-item
          :class="['alerts-panel__item', `alerts-panel__item--${alert.severity}`]"
          @click="handleAlertClick(alert)"
        >
          <template #prepend>
            <v-icon
              :icon="getAlertIcon(alert.type)"
              :color="getAlertColor(alert.severity)"
              size="20"
              class="mr-2"
            />
          </template>

          <v-list-item-title class="text-body-2 font-weight-medium">
            {{ alert.title }}
          </v-list-item-title>
          
          <v-list-item-subtitle class="text-caption">
            {{ alert.message }}
          </v-list-item-subtitle>

          <template #append>
            <v-btn
              v-if="alert.action"
              size="small"
              variant="flat"
              color="primary"
              @click.stop="alert.action.handler()"
            >
              {{ alert.action.label }}
            </v-btn>
            <v-icon
              v-else
              size="16"
              color="grey-lighten-1"
            >
              mdi-chevron-right
            </v-icon>
          </template>
        </v-list-item>

        <v-divider v-if="index < alerts.length - 1" />
      </template>
    </v-list>

    <!-- Empty State -->
    <div
      v-if="alerts.length === 0"
      class="alerts-panel__empty text-center pa-6"
    >
      <v-icon
        size="40"
        color="success"
        class="mb-3"
      >
        mdi-check-circle
      </v-icon>
      <div class="text-body-2 text-medium-emphasis">
        No alerts
      </div>
      <div class="text-caption text-medium-emphasis mt-1">
        Everything is running smoothly
      </div>
    </div>
  </div>
</template>

<style scoped>
.alerts-panel {
  flex: 1 1 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--cm-surface);
}

.alerts-panel__header {
  flex-shrink: 0;
}

.alerts-panel__list {
  flex: 1;
  overflow-y: auto;
}

.alerts-panel__item {
  cursor: pointer;
  transition: background-color 0.15s ease;
}

/* Alert text wraps beside its action so the button never sits over it. */
.alerts-panel__item :deep(.v-list-item-title),
.alerts-panel__item :deep(.v-list-item-subtitle) {
  display: block;
  white-space: normal;
  overflow: visible;
}

.alerts-panel__item :deep(.v-list-item__append) {
  flex-shrink: 0;
  margin-inline-start: var(--cm-space-2);
}

.alerts-panel__item:hover {
  background-color: var(--cm-primary-tint);
}

.alerts-panel__item--error {
  background-color: var(--cm-problem-tint);
}

.alerts-panel__item--warning {
  background-color: var(--cm-ready-tint);
}

.alerts-panel__empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  opacity: 0.7;
}
</style>

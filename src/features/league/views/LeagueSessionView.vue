<script setup lang="ts">
// One league session (spec 05, 5b), four panels in order: Attendance, Lineup, Fixtures, Results and close.
// The lineup is drafted from the people present, cut into groups of four as ordered, then locked once. Close sends the
// counter it read; a result landing in between answers STALE_COUNTER and the table reloads.
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useLeagueStore, type LeagueSession } from '@/stores/league';
import { useNotificationStore } from '@/stores/notifications';
import { useMatchScheduleStore } from '@/stores/schedule';
import { useTournamentStore } from '@/stores/tournaments';
import BaseDialog from '@/components/common/BaseDialog.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import StatusChip from '@/components/common/StatusChip.vue';
import LeagueTable from '@/features/league/components/LeagueTable.vue';
import { closeReadiness, fixtureGrid, leagueErrorMessage, lineupGroups, movePerson, publishSummary, unplayedWarning } from '@/features/league/leagueLogic';
import type { Schema } from '@/services/api';

const route = useRoute();
const leagueStore = useLeagueStore();
const notificationStore = useNotificationStore();
const scheduleStore = useMatchScheduleStore();
const tournamentStore = useTournamentStore();

const tournamentId = computed(() => String(route.params.tournamentId));
const sessionId = computed(() => String(route.params.sessionId));
const detail = computed(() => leagueStore.detail);
const session = computed((): LeagueSession | null => detail.value?.session ?? null);
const isOpen = computed(() => session.value?.state === 'open');
const isClosed = computed(() => session.value?.state === 'closed');

const names = computed(() => {
  const d = detail.value;
  const all = d ? [...d.lineup, ...d.standby, ...d.enrolledNotPresent] : [];
  return new Map(all.map((p) => [p.personId, p.name]));
});
const nameOf = (personId: string): string => names.value.get(personId) ?? personId;
const courtName = (courtId?: string): string => (courtId ? (tournamentStore.courts.find((c) => c.id === courtId)?.name ?? 'Court') : 'No court');

const load = async (): Promise<void> => {
  try {
    await leagueStore.fetchSession(tournamentId.value, sessionId.value);
  } catch (err) {
    console.error('Error loading the league session:', err);
  }
};

// ── Attendance ────────────────────────────────────────────────────────────────
const busyPerson = ref<string | null>(null);
const mark = async (personId: string, disposition: Schema<'AttendanceDisposition'>): Promise<void> => {
  if (!session.value) return;
  busyPerson.value = personId;
  try {
    await leagueStore.recordAttendance(tournamentId.value, session.value, personId, disposition);
  } catch (err) {
    console.error('Error recording attendance:', err);
  } finally {
    busyPerson.value = null;
  }
};

// ── Lineup ────────────────────────────────────────────────────────────────────
const draft = ref<string[]>([]);
const benched = computed(() => [...(detail.value?.lineup ?? []), ...(detail.value?.standby ?? [])].filter((p) => !draft.value.includes(p.personId)));
// New arrivals join the end of the draft; people who left drop out. Staff reorder from there. After an unlock the
// previous lineup comes first, in its order, so a re-lock keeps the groups that have started.
watch(
  () => (isOpen.value ? [...(detail.value?.lineup ?? []), ...(detail.value?.standby ?? [])].map((p) => p.personId) : []),
  (present, before) => {
    const added = present.filter((p) => !(before ?? []).includes(p) && !draft.value.includes(p));
    draft.value = [...draft.value.filter((p) => present.includes(p)), ...added];
  },
  { immediate: true },
);
const draftGroups = computed(() => lineupGroups(draft.value));
// Before the lock the draft groups are the lineup: only people outside a full group are "not in the lineup".
const hereNotInLineup = computed(() => {
  if (!isOpen.value) return detail.value?.standby ?? [];
  const grouped = new Set(draftGroups.value.groups.flat());
  return [...(detail.value?.lineup ?? []), ...(detail.value?.standby ?? [])].filter((p) => !grouped.has(p.personId));
});
const lockedGroups = computed(() => lineupGroups(session.value?.lineup ?? []));
const move = (index: number, by: -1 | 1): void => {
  draft.value = movePerson(draft.value, index, by);
};
const bench = (personId: string): void => {
  draft.value = draft.value.filter((p) => p !== personId);
};
const unbench = (personId: string): void => {
  draft.value = [...draft.value, personId];
};
const dragFrom = ref<number | null>(null);
const dropOn = (index: number): void => {
  if (dragFrom.value === null || dragFrom.value === index) return;
  const next = [...draft.value];
  const [person] = next.splice(dragFrom.value, 1);
  next.splice(index, 0, person);
  draft.value = next;
  dragFrom.value = null;
};

const lockOpen = ref(false);
const locking = ref(false);
const lockError = ref('');
const lock = async (): Promise<void> => {
  if (!session.value) return;
  locking.value = true;
  lockError.value = '';
  try {
    await leagueStore.lockLineup(tournamentId.value, session.value, draft.value);
    lockOpen.value = false;
    notificationStore.showToast('success', 'Lineup locked');
  } catch (err) {
    console.error('Error locking the lineup:', err);
    lockError.value = leagueErrorMessage(err, nameOf);
    await load();
  } finally {
    locking.value = false;
  }
};

const unlocking = ref(false);
const unlock = async (): Promise<void> => {
  if (!session.value) return;
  unlocking.value = true;
  lockError.value = '';
  try {
    await leagueStore.unlockLineup(tournamentId.value, session.value);
    notificationStore.showToast('success', 'Lineup open for changes. Results wait until it is locked again.');
  } catch (err) {
    console.error('Error unlocking the lineup:', err);
    notificationStore.showToast('error', leagueErrorMessage(err, nameOf));
  } finally {
    unlocking.value = false;
  }
};

// ── Fixtures ──────────────────────────────────────────────────────────────────
const grid = computed(() => fixtureGrid(detail.value?.fixtures ?? []));
const STATUS_LABELS: Record<string, string> = {
  scheduled: 'Scheduled',
  ready: 'Ready',
  in_progress: 'Playing',
  completed: 'Done',
  walkover: 'Walkover',
  cancelled: 'Cancelled',
};
// Publishing creates the fixtures (once) and plans them on the session day; a retry plans only what is left.
const canPublish = computed(() => session.value?.state === 'locked' && (detail.value?.fixtures.length === 0 || detail.value?.fixtures.some((f) => !f.plannedStartAt)));
const publishing = ref(false);
const publishNote = ref('');
const publish = async (): Promise<void> => {
  if (!session.value) return;
  publishing.value = true;
  publishNote.value = '';
  try {
    const result = await scheduleStore.publishLeagueFixtures(tournamentId.value, session.value.day, session.value.id);
    publishNote.value = publishSummary(result.fixtures.length, result.unscheduled.length);
    notificationStore.showToast(result.unscheduled.length > 0 ? 'warning' : 'success', publishNote.value);
  } catch (err) {
    console.error('Error publishing league fixtures:', err);
    notificationStore.showToast('error', leagueErrorMessage(err, nameOf));
  } finally {
    publishing.value = false;
    await load();
  }
};
const pairLabel = (side: readonly Schema<'LeaguePerson'>[]): string => side.map((p) => p.name).join(' & ');
const timeLabel = (iso?: string): string => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '');

// ── Results and close ─────────────────────────────────────────────────────────
const readiness = computed(() => closeReadiness(detail.value?.fixtures ?? []));
const closeOpen = ref(false);
const closing = ref(false);
const closeError = ref('');
const readCounter = ref(0);
const askClose = (): void => {
  // The counter is read when staff look at the table; a result after this refuses the close.
  readCounter.value = session.value?.counter ?? 0;
  closeError.value = '';
  closeOpen.value = true;
};
const close = async (): Promise<void> => {
  closing.value = true;
  try {
    await leagueStore.closeSession(tournamentId.value, sessionId.value, readCounter.value);
    closeOpen.value = false;
    notificationStore.showToast('success', 'Session closed; the table is saved');
  } catch (err) {
    console.error('Error closing the league session:', err);
    closeError.value = leagueErrorMessage(err, nameOf);
    readCounter.value = session.value?.counter ?? 0;
  } finally {
    closing.value = false;
  }
};

const reopenOpen = ref(false);
const reopening = ref(false);
const reopenReason = ref('');
const reopen = async (): Promise<void> => {
  if (reopenReason.value.trim() === '') return;
  reopening.value = true;
  try {
    await leagueStore.reopenSession(tournamentId.value, sessionId.value, reopenReason.value.trim());
    reopenOpen.value = false;
    reopenReason.value = '';
    notificationStore.showToast('success', 'Session reopened');
  } catch (err) {
    console.error('Error reopening the league session:', err);
    notificationStore.showToast('error', leagueErrorMessage(err, nameOf));
  } finally {
    reopening.value = false;
  }
};

onMounted(async () => {
  await Promise.all([
    load(),
    leagueStore.fetchRoster(tournamentId.value).catch((err: unknown) => console.error('Error loading the roster:', err)),
    tournamentStore.currentTournament?.id === tournamentId.value ? Promise.resolve() : tournamentStore.fetchTournament(tournamentId.value),
  ]);
});
</script>

<template>
  <v-container class="league-session">
    <PageHeader
      :title="session?.name ?? 'Session'"
      :context="tournamentStore.currentTournament?.name"
      :back-to="`/tournaments/${tournamentId}/league`"
      back-label="Back to league"
    >
      <template #status>
        <StatusChip
          v-if="session"
          :tone="isClosed ? 'neutral' : isOpen ? 'live' : 'ready'"
          :label="isClosed ? 'Closed' : isOpen ? 'Open' : 'Lineup locked'"
        />
      </template>
    </PageHeader>

    <v-progress-linear
      v-if="leagueStore.loading && !detail"
      indeterminate
    />

    <template v-if="detail && session">
      <!-- 1. Attendance -->
      <v-card
        variant="outlined"
        class="mb-4"
      >
        <v-card-title>Attendance</v-card-title>
        <v-card-subtitle>{{ detail.lineup.length + detail.standby.length }} here, {{ detail.enrolledNotPresent.length }} not yet</v-card-subtitle>
        <v-card-text>
          <div class="text-overline">
            Not here yet
          </div>
          <div class="d-flex flex-wrap ga-2 mb-3">
            <v-chip
              v-for="p in detail.enrolledNotPresent"
              :key="p.personId"
              :disabled="isClosed || busyPerson === p.personId"
              prepend-icon="mdi-account-check-outline"
              @click="mark(p.personId, 'present')"
            >
              {{ p.name }}
            </v-chip>
            <span
              v-if="detail.enrolledNotPresent.length === 0"
              class="text-medium-emphasis text-body-2"
            >Everyone is here.</span>
          </div>
          <div class="text-overline">
            Here, not in the lineup
          </div>
          <div class="d-flex flex-wrap ga-2">
            <v-chip
              v-for="p in hereNotInLineup"
              :key="p.personId"
              color="success"
              variant="tonal"
              :disabled="isClosed || busyPerson === p.personId"
              :closable="!isClosed"
              close-label="Mark absent"
              @click:close="mark(p.personId, 'absent')"
            >
              {{ p.name }}
              <v-chip
                v-if="p.late"
                size="x-small"
                color="warning"
                class="ml-1"
              >
                late
              </v-chip>
            </v-chip>
            <span
              v-if="hereNotInLineup.length === 0"
              class="text-medium-emphasis text-body-2"
            >Nobody.</span>
          </div>
        </v-card-text>
      </v-card>

      <!-- 2. Lineup -->
      <v-card
        variant="outlined"
        class="mb-4"
      >
        <v-card-title>Lineup</v-card-title>
        <v-card-subtitle v-if="isOpen">
          Order the people present. Each block of four plays three games together.
        </v-card-subtitle>
        <v-card-text v-if="isOpen">
          <template
            v-for="(group, g) in draftGroups.groups"
            :key="`g${g}`"
          >
            <div class="text-overline">
              Group {{ g + 1 }}
            </div>
            <v-list
              density="compact"
              class="mb-2"
            >
              <v-list-item
                v-for="(personId, i) in group"
                :key="personId"
                draggable="true"
                :title="nameOf(personId)"
                prepend-icon="mdi-drag"
                @dragstart="dragFrom = g * 4 + i"
                @dragover.prevent
                @drop="dropOn(g * 4 + i)"
              >
                <template #append>
                  <v-btn
                    icon="mdi-arrow-up"
                    size="small"
                    variant="text"
                    :aria-label="`Move ${nameOf(personId)} up`"
                    @click="move(g * 4 + i, -1)"
                  />
                  <v-btn
                    icon="mdi-arrow-down"
                    size="small"
                    variant="text"
                    :aria-label="`Move ${nameOf(personId)} down`"
                    @click="move(g * 4 + i, 1)"
                  />
                  <v-btn
                    icon="mdi-close"
                    size="small"
                    variant="text"
                    :aria-label="`Leave ${nameOf(personId)} out`"
                    @click="bench(personId)"
                  />
                </template>
              </v-list-item>
            </v-list>
          </template>
          <template v-if="draftGroups.leftover.length > 0">
            <div class="text-overline">
              No fixtures (needs four)
            </div>
            <v-list density="compact">
              <v-list-item
                v-for="(personId, i) in draftGroups.leftover"
                :key="personId"
                draggable="true"
                :title="nameOf(personId)"
                prepend-icon="mdi-drag"
                @dragstart="dragFrom = draftGroups.groups.length * 4 + i"
                @dragover.prevent
                @drop="dropOn(draftGroups.groups.length * 4 + i)"
              >
                <template #append>
                  <v-btn
                    icon="mdi-arrow-up"
                    size="small"
                    variant="text"
                    :aria-label="`Move ${nameOf(personId)} up`"
                    @click="move(draftGroups.groups.length * 4 + i, -1)"
                  />
                  <v-btn
                    icon="mdi-close"
                    size="small"
                    variant="text"
                    :aria-label="`Leave ${nameOf(personId)} out`"
                    @click="bench(personId)"
                  />
                </template>
              </v-list-item>
            </v-list>
          </template>
          <div
            v-if="benched.length > 0"
            class="d-flex flex-wrap ga-2 mt-2"
          >
            <span class="text-body-2 text-medium-emphasis">Left out:</span>
            <v-chip
              v-for="p in benched"
              :key="p.personId"
              size="small"
              prepend-icon="mdi-plus"
              @click="unbench(p.personId)"
            >
              {{ p.name }}
            </v-chip>
          </div>
          <v-alert
            v-if="lockError"
            type="error"
            variant="tonal"
            class="mt-3"
          >
            {{ lockError }}
          </v-alert>
        </v-card-text>
        <v-card-text v-else>
          <template
            v-for="(group, g) in lockedGroups.groups"
            :key="`lg${g}`"
          >
            <div class="text-overline">
              Group {{ g + 1 }}
            </div>
            <div class="mb-2">
              {{ group.map(nameOf).join(', ') }}
            </div>
          </template>
          <template v-if="detail.incomplete.length > 0">
            <div class="text-overline">
              No fixtures (needs four)
            </div>
            <div>{{ detail.incomplete.map((p) => p.name).join(', ') }}</div>
          </template>
        </v-card-text>
        <v-card-actions v-if="session.state === 'locked'">
          <v-spacer />
          <v-btn
            variant="text"
            :loading="unlocking"
            @click="unlock"
          >
            Change lineup
          </v-btn>
        </v-card-actions>
        <v-card-actions v-if="isOpen">
          <v-spacer />
          <v-btn
            color="primary"
            variant="elevated"
            :disabled="draftGroups.groups.length === 0"
            @click="lockError = ''; lockOpen = true"
          >
            Lock lineup
          </v-btn>
        </v-card-actions>
      </v-card>

      <!-- 3. Fixtures -->
      <v-card
        variant="outlined"
        class="mb-4"
      >
        <v-card-title>Fixtures</v-card-title>
        <v-card-text v-if="detail.fixtures.length > 0">
          <div class="league-session__grid-wrap">
            <v-table density="compact">
              <thead>
                <tr>
                  <th />
                  <th
                    v-for="r in grid.rounds"
                    :key="r"
                  >
                    Round {{ r }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in grid.rows"
                  :key="row.group"
                >
                  <th>Group {{ row.group }}</th>
                  <td
                    v-for="(cell, c) in row.cells"
                    :key="c"
                    class="py-2"
                  >
                    <template v-if="cell">
                      <div>{{ pairLabel(cell.sideA) }}</div>
                      <div class="text-medium-emphasis text-caption">
                        vs
                      </div>
                      <div>{{ pairLabel(cell.sideB) }}</div>
                      <div class="text-caption text-medium-emphasis">
                        {{ courtName(cell.courtId) }}<span v-if="cell.plannedStartAt">, {{ timeLabel(cell.plannedStartAt) }}</span>
                        · {{ STATUS_LABELS[cell.status] ?? cell.status }}
                      </div>
                      <v-chip
                        v-if="cell.incomplete"
                        size="x-small"
                        color="warning"
                        variant="tonal"
                        class="mt-1"
                      >
                        Incomplete: counts for nobody
                      </v-chip>
                    </template>
                  </td>
                </tr>
              </tbody>
            </v-table>
          </div>
        </v-card-text>
        <v-card-text
          v-else
          class="text-medium-emphasis"
        >
          {{ isOpen ? 'Fixtures are drawn once the lineup is locked.' : 'No fixtures yet.' }}
        </v-card-text>
        <v-card-actions v-if="canPublish">
          <span
            v-if="publishNote"
            class="text-body-2 text-medium-emphasis"
            data-testid="publish-note"
          >{{ publishNote }}</span>
          <v-spacer />
          <v-btn
            color="primary"
            variant="flat"
            :loading="publishing"
            data-testid="publish-fixtures"
            @click="publish"
          >
            Publish onto courts
          </v-btn>
        </v-card-actions>
      </v-card>

      <!-- 4. Results and close -->
      <v-card variant="outlined">
        <v-card-title>Results and close</v-card-title>
        <v-card-subtitle v-if="!isClosed">
          {{ detail.pendingResults }} {{ detail.pendingResults === 1 ? 'result' : 'results' }} still to come
        </v-card-subtitle>
        <v-card-text>
          <LeagueTable :rows="leagueStore.sessionTable?.rows ?? []" />
          <v-alert
            v-if="!isClosed && readiness.blockingCourts.length > 0"
            type="info"
            variant="tonal"
            class="mt-3"
          >
            Still playing on {{ readiness.blockingCourts.map(courtName).join(', ') }}. Close once those games finish.
          </v-alert>
          <div
            v-if="session.snapshotCount > 0 || session.reopenReasons.length > 0"
            class="mt-4"
          >
            <div class="text-overline">
              History
            </div>
            <div class="text-body-2">
              Saved {{ session.snapshotCount }} {{ session.snapshotCount === 1 ? 'time' : 'times' }}.
            </div>
            <ul class="text-body-2 ml-4">
              <li
                v-for="(reason, i) in session.reopenReasons"
                :key="i"
              >
                Reopened: {{ reason }}
              </li>
            </ul>
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            v-if="isClosed"
            variant="outlined"
            @click="reopenOpen = true"
          >
            Reopen
          </v-btn>
          <v-btn
            v-else
            color="primary"
            variant="elevated"
            :disabled="isOpen || readiness.blockingCourts.length > 0"
            @click="askClose"
          >
            Close session
          </v-btn>
        </v-card-actions>
      </v-card>
    </template>

    <BaseDialog
      v-model="lockOpen"
      title="Lock the lineup?"
      :loading="locking"
      max-width="480"
      @confirm="lock"
    >
      <p>
        {{ draftGroups.groups.length }} {{ draftGroups.groups.length === 1 ? 'group' : 'groups' }} of four will play.
        <span v-if="draftGroups.leftover.length > 0">{{ draftGroups.leftover.map(nameOf).join(', ') }} will have no fixtures.</span>
      </p>
      <p class="text-medium-emphasis">
        People who arrive after this wait on standby.
      </p>
      <v-alert
        v-if="lockError"
        type="error"
        variant="tonal"
      >
        {{ lockError }}
      </v-alert>
    </BaseDialog>

    <BaseDialog
      v-model="closeOpen"
      title="Close the session?"
      :loading="closing"
      max-width="480"
      @confirm="close"
    >
      <p>The table as it stands is saved and added to the season.</p>
      <v-alert
        v-if="unplayedWarning(readiness.unplayed)"
        type="warning"
        variant="tonal"
        class="mb-2"
      >
        {{ unplayedWarning(readiness.unplayed) }}
      </v-alert>
      <v-alert
        v-if="closeError"
        type="error"
        variant="tonal"
      >
        {{ closeError }}
      </v-alert>
    </BaseDialog>

    <BaseDialog
      v-model="reopenOpen"
      title="Reopen the session?"
      :loading="reopening"
      max-width="480"
      @confirm="reopen"
    >
      <p>Results can be corrected again. Close it once more to save the table.</p>
      <v-textarea
        v-model="reopenReason"
        label="Reason"
        maxlength="500"
        rows="2"
        :error-messages="reopenReason.trim() ? [] : ['Say why it is reopened']"
      />
    </BaseDialog>
  </v-container>
</template>

<style scoped>
.league-session {
  max-width: 1100px;
}

.league-session__grid-wrap {
  overflow-x: auto;
}
</style>

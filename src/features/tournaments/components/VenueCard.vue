<script setup lang="ts">
// Venue setup (spec 03): which org venue the tournament plays at. Only org staff can move it (the API refuses a
// tournament organizer outside the org), so the card is hidden for anyone else.
import { computed, onMounted, ref } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { useTournamentStore } from '@/stores/tournaments';
import { useVenueStore } from '@/stores/venues';
import { isApiError } from '@/services/api';

const props = defineProps<{ tournamentId: string }>();

const authStore = useAuthStore();
const notificationStore = useNotificationStore();
const tournamentStore = useTournamentStore();
const venueStore = useVenueStore();

const orgId = computed(() => tournamentStore.currentTournament?.orgId ?? null);
const currentId = computed(() => tournamentStore.currentTournament?.venueId ?? null);
const canMove = computed(() => Boolean(orgId.value) && (authStore.isSuperAdmin || authStore.orgRole(orgId.value) !== null));
const current = computed(() => venueStore.venues.find((v) => v.id === currentId.value) ?? null);
const items = computed(() => venueStore.venues.map((v) => ({ title: v.name, value: v.id })));

const selected = ref<string | null>(null);
const newName = ref('');
const busy = ref(false);
const refusal = ref<string | null>(null);
const editing = ref(false);

const moveTo = async (resolve: () => Promise<{ id: string; name: string }>): Promise<void> => {
  busy.value = true;
  refusal.value = null;
  try {
    const target = await resolve();
    await venueStore.setTournamentVenue(props.tournamentId, target.id);
    notificationStore.showToast('success', `Now playing at ${target.name}`);
    selected.value = null;
    newName.value = '';
    editing.value = false;
    await tournamentStore.fetchTournament(props.tournamentId);
  } catch (err) {
    console.error('Error changing venue:', err);
    refusal.value = isApiError(err) ? err.userMessage : 'Could not change the venue';
  } finally {
    busy.value = false;
  }
};

const moveToSelected = (): Promise<void> => {
  const venue = venueStore.venues.find((v) => v.id === selected.value);
  return venue ? moveTo(async () => venue) : Promise.resolve();
};

const createAndMove = (): Promise<void> => {
  const name = newName.value.trim();
  if (!name || !orgId.value) return Promise.resolve();
  const org = orgId.value;
  return moveTo(() => venueStore.createVenue(org, name));
};

onMounted(() => {
  if (canMove.value && orgId.value) {
    venueStore.loadVenues(orgId.value).catch((err: unknown) => console.error('Error loading venues:', err));
  }
});
</script>

<template>
  <div
    v-if="canMove"
    class="venue-line"
    data-testid="venue-card"
  >
    <span data-testid="venue-current">Plays on: {{ current ? current.name : 'Own courts' }}</span>
    <v-btn
      variant="text"
      size="small"
      data-testid="venue-edit"
      @click="editing = true"
    >
      Edit
    </v-btn>

    <v-dialog
      v-model="editing"
      max-width="480"
    >
      <v-card>
        <v-card-title>Venue</v-card-title>
        <v-card-text>
          <p class="venue-line__hint">
            Courts follow the venue. Moving is refused while matches are planned or on court.
          </p>
          <div class="d-flex flex-wrap ga-2 align-center">
            <v-select
              v-model="selected"
              :items="items"
              label="Org venue"
              density="compact"
              hide-details
              class="venue-line__field"
              data-testid="venue-select"
            />
            <v-btn
              variant="tonal"
              :disabled="!selected || selected === currentId || busy"
              :loading="busy"
              @click="moveToSelected"
            >
              Move here
            </v-btn>
          </div>
          <div class="d-flex flex-wrap ga-2 align-center mt-3">
            <v-text-field
              v-model="newName"
              label="New venue name"
              density="compact"
              hide-details
              maxlength="200"
              class="venue-line__field"
              data-testid="venue-new-name"
            />
            <v-btn
              variant="tonal"
              :disabled="!newName.trim() || busy"
              :loading="busy"
              @click="createAndMove"
            >
              Create and move
            </v-btn>
          </div>
          <v-alert
            v-if="refusal"
            type="warning"
            variant="tonal"
            density="compact"
            class="mt-3"
            data-testid="venue-refusal"
          >
            {{ refusal }}
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            @click="editing = false"
          >
            Close
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.venue-line {
  display: flex;
  align-items: center;
  gap: var(--cm-space-2);
  margin-bottom: var(--cm-space-4);
  font-size: var(--cm-text-ui);
  color: var(--cm-ink);
}

.venue-line__hint {
  margin-bottom: var(--cm-space-3);
  font-size: var(--cm-text-ui);
  color: var(--cm-muted);
}

.venue-line__field {
  flex: 1 1 200px;
  min-width: 200px;
}
</style>

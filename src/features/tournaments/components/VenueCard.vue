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

const moveTo = async (resolve: () => Promise<{ id: string; name: string }>): Promise<void> => {
  busy.value = true;
  refusal.value = null;
  try {
    const target = await resolve();
    await venueStore.setTournamentVenue(props.tournamentId, target.id);
    notificationStore.showToast('success', `Now playing at ${target.name}`);
    selected.value = null;
    newName.value = '';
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
  <v-card
    v-if="canMove"
    variant="outlined"
    class="mb-4"
    data-testid="venue-card"
  >
    <v-card-title class="text-subtitle-1">
      Venue
    </v-card-title>
    <v-card-text>
      <p
        class="text-body-2 mb-3"
        data-testid="venue-current"
      >
        {{ current ? `Plays at ${current.name}` : 'Plays on its own courts' }}
      </p>
      <div class="d-flex flex-wrap ga-2 align-center">
        <v-select
          v-model="selected"
          :items="items"
          label="Org venue"
          density="compact"
          hide-details
          style="min-width: 200px"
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
      <div class="d-flex flex-wrap ga-2 align-center mt-2">
        <v-text-field
          v-model="newName"
          label="New venue name"
          density="compact"
          hide-details
          maxlength="200"
          style="min-width: 200px"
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
  </v-card>
</template>

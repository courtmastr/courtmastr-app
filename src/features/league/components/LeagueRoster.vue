<script setup lang="ts">
// League roster (spec 05): the league's players. Add someone from the club's player list or a new player; remove
// someone who has not played. Attendance, lineup and sessions all draw from this list.
import { computed, ref } from 'vue';
import { useLeagueStore } from '@/stores/league';
import { useNotificationStore } from '@/stores/notifications';
import { usePlayersStore } from '@/stores/players';
import BaseDialog from '@/components/common/BaseDialog.vue';
import { leagueErrorMessage } from '@/features/league/leagueLogic';

const props = defineProps<{ tournamentId: string; orgId?: string }>();

const leagueStore = useLeagueStore();
const playersStore = usePlayersStore();
const notificationStore = useNotificationStore();

const addOpen = ref(false);
const saving = ref(false);
const mode = ref<'club' | 'new'>('club');
const chosen = ref<string | null>(null);
const form = ref({ firstName: '', lastName: '', email: '' });
const removing = ref<{ id: string; name: string } | null>(null);

const enrolled = computed(() => new Set(leagueStore.roster.map((p) => p.globalPlayerId).filter(Boolean)));
// Two club players can share a name; the email, or else the end of the player id, tells them apart.
const clubOptions = computed(() => {
  const players = playersStore.players.filter((p) => p.identityStatus !== 'merged' && !enrolled.value.has(p.id));
  const count = new Map<string, number>();
  for (const p of players) count.set(`${p.firstName} ${p.lastName}`, (count.get(`${p.firstName} ${p.lastName}`) ?? 0) + 1);
  return players.map((p) => {
    const title = `${p.firstName} ${p.lastName}`;
    const subtitle = p.email ?? ((count.get(title) ?? 0) > 1 ? `Player ${p.id.slice(-6)}` : '');
    return { title, subtitle, value: p.id };
  });
});
const valid = computed(() => (mode.value === 'club' ? chosen.value !== null : form.value.firstName.trim() !== '' && form.value.lastName.trim() !== ''));

const openAdd = async (): Promise<void> => {
  chosen.value = null;
  form.value = { firstName: '', lastName: '', email: '' };
  addOpen.value = true;
  if (props.orgId) {
    try {
      await playersStore.fetchOrgPlayers(props.orgId);
    } catch (err) {
      console.error('Error loading club players:', err);
    }
  }
  mode.value = clubOptions.value.length > 0 ? 'club' : 'new';
};

const add = async (): Promise<void> => {
  if (!valid.value) return;
  saving.value = true;
  try {
    if (mode.value === 'club') {
      const p = playersStore.players.find((x) => x.id === chosen.value);
      if (!p) return;
      await leagueStore.addRosterPlayer(props.tournamentId, { firstName: p.firstName, lastName: p.lastName, email: p.email ?? undefined, globalPlayerId: p.id });
    } else {
      await leagueStore.addRosterPlayer(props.tournamentId, { ...form.value });
    }
    notificationStore.showToast('success', 'Player added to the league');
    addOpen.value = false;
  } catch (err) {
    console.error('Error adding league player:', err);
    notificationStore.showToast('error', leagueErrorMessage(err));
  } finally {
    saving.value = false;
  }
};

const remove = async (): Promise<void> => {
  if (!removing.value) return;
  saving.value = true;
  try {
    await leagueStore.removeRosterPlayer(props.tournamentId, removing.value.id);
    notificationStore.showToast('success', 'Player removed from the league');
    removing.value = null;
  } catch (err) {
    console.error('Error removing league player:', err);
    notificationStore.showToast('error', leagueErrorMessage(err));
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <v-card>
    <v-card-item>
      <v-card-title>Players ({{ leagueStore.roster.length }})</v-card-title>
      <template #append>
        <v-btn
          variant="text"
          color="primary"
          prepend-icon="mdi-account-plus"
          data-testid="league-roster-add"
          @click="openAdd"
        >
          Add player
        </v-btn>
      </template>
    </v-card-item>
    <v-list
      v-if="leagueStore.roster.length > 0"
      density="compact"
      data-testid="league-roster-list"
    >
      <v-list-item
        v-for="p in leagueStore.roster"
        :key="p.id"
        :title="`${p.firstName} ${p.lastName}`"
        :subtitle="p.email ?? undefined"
      >
        <template #append>
          <v-btn
            icon="mdi-account-remove-outline"
            variant="text"
            size="small"
            :aria-label="`Remove ${p.firstName} ${p.lastName}`"
            @click="removing = { id: p.id, name: `${p.firstName} ${p.lastName}` }"
          />
        </template>
      </v-list-item>
    </v-list>
    <v-card-text
      v-else
      class="text-medium-emphasis"
    >
      No players yet. Add the club members who play in this league.
    </v-card-text>

    <BaseDialog
      v-model="addOpen"
      title="Add player"
      :loading="saving"
      max-width="480"
      @confirm="add"
    >
      <v-btn-toggle
        v-model="mode"
        mandatory
        density="comfortable"
        class="mb-4"
      >
        <v-btn value="club">
          From the club
        </v-btn>
        <v-btn value="new">
          New player
        </v-btn>
      </v-btn-toggle>
      <v-autocomplete
        v-if="mode === 'club'"
        v-model="chosen"
        :items="clubOptions"
        :item-props="true"
        label="Club player"
        no-data-text="Everyone in the club is already in this league"
        data-testid="league-roster-club-player"
      />
      <template v-else>
        <div class="d-flex ga-2">
          <v-text-field
            v-model="form.firstName"
            label="First name"
            maxlength="80"
          />
          <v-text-field
            v-model="form.lastName"
            label="Last name"
            maxlength="80"
          />
        </div>
        <v-text-field
          v-model="form.email"
          label="Email (optional)"
          type="email"
        />
      </template>
    </BaseDialog>

    <BaseDialog
      :model-value="removing !== null"
      title="Remove player"
      :loading="saving"
      max-width="420"
      @update:model-value="(open: boolean) => { if (!open) removing = null; }"
      @confirm="remove"
    >
      Remove {{ removing?.name }} from this league?
    </BaseDialog>
  </v-card>
</template>

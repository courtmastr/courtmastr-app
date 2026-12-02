<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import AuditLogViewer from '@/components/admin/AuditLogViewer.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import { logger } from '@/utils/logger';

const route = useRoute();
const tournamentStore = useTournamentStore();
const tournamentId = computed(() => route.params.tournamentId as string);
/** The tournament name, once the store holds this tournament. */
const tournamentName = computed(() =>
  tournamentStore.currentTournament?.id === tournamentId.value ? tournamentStore.currentTournament.name : undefined
);

// Opened directly, the store may hold no tournament yet: load it so the header and the browser title name it.
onMounted(async () => {
  if (tournamentStore.currentTournament?.id === tournamentId.value) return;
  try {
    await tournamentStore.fetchTournament(tournamentId.value);
  } catch (err) {
    logger.error('Error fetching tournament for the audit log:', err);
  }
});
</script>

<template>
  <div>
    <PageHeader
      title="Audit log"
      :context="tournamentName"
      :back-to="`/tournaments/${tournamentId}`"
      back-label="Back to tournament dashboard"
    />
    <AuditLogViewer :tournament-id="tournamentId" />
  </div>
</template>

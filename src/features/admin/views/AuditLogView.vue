<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import AuditLogViewer from '@/components/admin/AuditLogViewer.vue';
import PageHeader from '@/components/common/PageHeader.vue';

const route = useRoute();
const tournamentStore = useTournamentStore();
const tournamentId = computed(() => route.params.tournamentId as string);
/** The tournament name, once the store holds this tournament. */
const tournamentName = computed(() =>
  tournamentStore.currentTournament?.id === tournamentId.value ? tournamentStore.currentTournament.name : undefined
);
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

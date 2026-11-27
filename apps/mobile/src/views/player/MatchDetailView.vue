<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonPage, IonTitle, IonToolbar } from '@ionic/vue';
import MatchCard from '../../components/MatchCard.vue';
import { usePlayerStore } from '../../stores/player';
import { publicWebOrigin } from '../../services/config';
import { canCheckIn } from '../../logic/myMatches';

// The screen a push opens: one match card, with check-in when it is open.
const route = useRoute();
const player = usePlayerStore();
const match = computed(() => player.findMatch(String(route.params.tournamentId), String(route.params.matchId)));

onMounted(() => {
  if (!match.value) void player.loadMatches();
});
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/tabs/today" />
        </ion-buttons>
        <ion-title>Match</ion-title>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <MatchCard
        v-if="match"
        :match="match"
        accent
      >
        <div class="actions">
          <ion-button
            v-if="canCheckIn(match)"
            color="dark"
            :router-link="`/tabs/check-in/${match.tournamentId}/${match.matchId}`"
          >
            Check in
          </ion-button>
          <ion-button
            v-if="match.tournamentSlug"
            fill="clear"
            color="dark"
            :href="`${publicWebOrigin()}/t/${match.tournamentSlug}`"
            target="_system"
          >
            Tournament page
          </ion-button>
        </div>
      </MatchCard>
      <p
        v-else
        class="cm-muted"
      >
        This match is no longer on your list.
      </p>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
</style>

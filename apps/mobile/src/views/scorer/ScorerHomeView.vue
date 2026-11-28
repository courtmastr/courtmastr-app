<script setup lang="ts">
import { IonButton, IonContent, IonHeader, IonItem, IonLabel, IonList, IonNote, IonPage, IonTitle, IonToolbar } from '@ionic/vue';
import { useSessionStore } from '../../stores/session';

const session = useSessionStore();
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar><ion-title>Score</ion-title></ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <section class="cm-accent cm-stack">
        <strong>Scan the QR code on your court</strong>
        <p>It opens that court's match. You can also pick a court below.</p>
        <ion-button
          color="dark"
          router-link="/scorer/pin"
        >
          Scan or enter PIN
        </ion-button>
      </section>
      <ion-list
        v-if="session.scorerTournaments.length"
        class="list"
      >
        <ion-item
          v-for="t in session.scorerTournaments"
          :key="t.tournamentId"
          :router-link="`/tabs/score/${t.tournamentId}`"
          detail
        >
          <ion-label>{{ t.name }}</ion-label>
          <ion-note slot="end">
            {{ t.via === 'pin' ? 'PIN' : 'Staff' }}
          </ion-note>
        </ion-item>
      </ion-list>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.list {
  margin-top: 16px;
}
</style>

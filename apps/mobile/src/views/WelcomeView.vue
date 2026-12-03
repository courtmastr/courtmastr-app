<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { IonButton, IonContent, IonInput, IonItem, IonPage } from '@ionic/vue';
import { parseScannedCode } from '../logic/appLink';
import { canScan, scanQr } from '../native/scanner';
import { toast } from '../native/feedback';
import { publicWebOrigin } from '../services/config';
import BrandMark from '../components/BrandMark.vue';

const router = useRouter();
const code = ref('');

// Guest mode: a tournament QR or link opens the live public page. No account needed to watch.
const openCode = async (raw: string): Promise<void> => {
  const parsed = parseScannedCode(raw);
  if (parsed?.kind === 'tournament') {
    window.open(`${publicWebOrigin()}/t/${parsed.slug}`, '_system');
    return;
  }
  if (parsed?.kind === 'app_link') {
    await router.push(`/link/${encodeURIComponent(parsed.code)}`);
    return;
  }
  // A bare slug typed by hand.
  const slug = raw.trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
    window.open(`${publicWebOrigin()}/t/${slug}`, '_system');
    return;
  }
  await toast('That code is not a CourtMastr tournament or court code.', 'warning');
};

const scan = async (): Promise<void> => {
  try {
    const text = await scanQr();
    if (text) await openCode(text);
  } catch {
    await toast('The camera could not scan. Type the code instead.', 'warning');
  }
};
</script>

<template>
  <ion-page>
    <ion-content class="ion-padding">
      <main class="welcome">
        <div class="brand">
          <BrandMark :size="64" />
          <h1 class="cm-page-title">
            CourtMastr
          </h1>
        </div>
        <p class="cm-muted">
          Your matches, your court, your score.
        </p>

        <section class="cm-stack">
          <ion-button
            expand="block"
            size="large"
            router-link="/sign-in"
          >
            I'm playing
          </ion-button>
          <ion-button
            expand="block"
            size="large"
            fill="outline"
            router-link="/scorer/pin"
          >
            I'm scoring a match
          </ion-button>
        </section>

        <section class="cm-card cm-stack watch">
          <h2>Watch a tournament</h2>
          <ion-button
            v-if="canScan()"
            expand="block"
            fill="outline"
            @click="scan"
          >
            Scan the tournament QR code
          </ion-button>
          <ion-item lines="none">
            <ion-input
              v-model="code"
              label="Tournament code or link"
              label-placement="stacked"
              autocapitalize="off"
              inputmode="url"
              @keyup.enter="openCode(code)"
            />
          </ion-item>
          <ion-button
            expand="block"
            fill="clear"
            :disabled="!code.trim()"
            @click="openCode(code)"
          >
            Open
          </ion-button>
        </section>
      </main>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.welcome {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  min-height: 100%;
  gap: 24px;
  padding-bottom: 24px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 14px;
}
.welcome h1 {
  font-size: 44px;
  margin: 0;
}
.watch h2 {
  font-size: 22px;
  margin: 0;
}
</style>

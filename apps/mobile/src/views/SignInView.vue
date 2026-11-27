<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonHeader, IonInput, IonItem, IonList, IonPage, IonSpinner, IonToolbar } from '@ionic/vue';
import { authErrorMessage } from '@web-auth/AuthProvider';
import { useSessionStore } from '../stores/session';
import { toast } from '../native/feedback';

const router = useRouter();
const session = useSessionStore();
const email = ref('');
const password = ref('');
const busy = ref(false);
const personas = ref<readonly { email: string; label: string }[]>([]);

onMounted(async () => {
  personas.value = await session.devPersonas().catch(() => []);
});

const submit = async (): Promise<void> => {
  if (!email.value.trim() || !password.value) return;
  busy.value = true;
  try {
    await session.signIn(email.value.trim(), password.value);
    await router.replace('/tabs/today');
  } catch (err) {
    console.error('Sign-in failed:', err);
    await toast(authErrorMessage(err), 'danger', 4000);
  } finally {
    busy.value = false;
  }
};

const usePersona = (address: string): void => {
  email.value = address;
  password.value = password.value || 'persona-pass-1';
};
</script>

<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/welcome" />
        </ion-buttons>
      </ion-toolbar>
    </ion-header>
    <ion-content class="ion-padding">
      <h1 class="cm-page-title">
        Sign in
      </h1>
      <p class="cm-muted">
        Use the account you registered with. Your matches appear after sign-in.
      </p>
      <form
        class="cm-stack"
        @submit.prevent="submit"
      >
        <ion-list
          lines="none"
          class="cm-stack"
        >
          <ion-item>
            <ion-input
              v-model="email"
              type="email"
              label="Email"
              label-placement="stacked"
              autocomplete="email"
              inputmode="email"
            />
          </ion-item>
          <ion-item>
            <ion-input
              v-model="password"
              type="password"
              label="Password"
              label-placement="stacked"
              autocomplete="current-password"
            />
          </ion-item>
        </ion-list>
        <ion-button
          expand="block"
          size="large"
          type="submit"
          :disabled="busy"
        >
          <ion-spinner
            v-if="busy"
            name="dots"
          />
          <span v-else>Sign in</span>
        </ion-button>
      </form>
      <section
        v-if="personas.length"
        class="cm-card cm-stack personas"
      >
        <h2>Local test accounts</h2>
        <ion-button
          v-for="p in personas"
          :key="p.email"
          fill="outline"
          size="small"
          @click="usePersona(p.email)"
        >
          {{ p.label }}
        </ion-button>
      </section>
    </ion-content>
  </ion-page>
</template>

<style scoped>
.personas {
  margin-top: 32px;
}
.personas h2 {
  font-size: 18px;
  margin: 0;
}
</style>

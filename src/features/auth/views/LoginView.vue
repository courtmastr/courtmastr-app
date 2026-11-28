<script setup lang="ts">
import { ref, computed } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import BrandLogo from '@/components/common/BrandLogo.vue';
import { BRAND_NAME } from '@/constants/branding';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';

const router = useRouter();
const route = useRoute();
const authStore = useAuthStore();


const email = ref('');
const password = ref('');
const showPassword = ref(false);
const loading = ref(false);

const error = computed(() => authStore.error);
const googleAvailable = computed(() => authStore.googleAvailable);
/** Local stack only: sign in as a seeded persona through the dev token issuer. */
const devPersonas = computed(() => authStore.devPersonas);

const isFormValid = computed(() => {
  return email.value.length > 0 && password.value.length >= 6;
});

usePublicPageMetadata({
  title: 'Login',
  description: `Sign in to ${BRAND_NAME} and manage tournaments, check-in, and live scoring operations.`,
  canonicalPath: '/login',
  noIndex: true,
});

async function handleLogin() {
  if (!isFormValid.value) return;

  loading.value = true;
  authStore.clearError();

  try {
    await authStore.signIn(email.value, password.value);

    // Redirect to the intended page, else staff to their tournaments and players to their dashboard
    const redirect = route.query.redirect as string;
    router.push(redirect || authStore.landingPath);
  } catch (err) {
    // Error is handled by the store
  } finally {
    loading.value = false;
  }
}

async function handlePersonaLogin(personaEmail: string) {
  email.value = personaEmail;
  password.value = 'local-dev';
  await handleLogin();
}

async function handleGoogleLogin() {
  loading.value = true;
  authStore.clearError();

  try {
    await authStore.signInWithGoogle();
    const redirect = route.query.redirect as string;
    router.push(redirect || authStore.landingPath);
  } catch (err) {
    // Error is handled by the store
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <v-container
    class="fill-height"
    fluid
  >
    <v-row
      align="center"
      justify="center"
    >
      <v-col
        cols="12"
        sm="8"
        md="5"
        lg="4"
      >
        <v-card elevation="8">
          <v-card-title class="text-center py-6">
            <div>
              <BrandLogo
                variant="mark"
                :width="48"
                :height="48"
                alt="CourtMastr Logo"
                class-name="mb-2 mx-auto"
              />
              <h1 class="text-h5 font-weight-bold">
                {{ BRAND_NAME }}
              </h1>
              <p class="text-body-2 text-grey mt-1">
                Sign in to continue
              </p>
            </div>
          </v-card-title>

          <v-card-text class="px-6">
            <v-alert
              v-if="error"
              type="error"
              variant="tonal"
              class="mb-4"
              closable
              @click:close="authStore.clearError()"
            >
              {{ error }}
            </v-alert>

            <v-form
              data-testid="login-form"
              @submit.prevent="handleLogin"
            >
              <v-text-field
                v-model="email"
                data-testid="login-email"
                label="Email"
                type="email"
                prepend-inner-icon="mdi-email"
                autocomplete="email"
                spellcheck="false"
                required
                :disabled="loading"
              />

              <v-text-field
                v-model="password"
                data-testid="login-password"
                label="Password"
                :type="showPassword ? 'text' : 'password'"
                prepend-inner-icon="mdi-lock"
                :append-inner-icon="showPassword ? 'mdi-eye-off' : 'mdi-eye'"
                autocomplete="current-password"
                required
                :disabled="loading"
                @click:append-inner="showPassword = !showPassword"
              />

              <v-btn
                type="submit"
                data-testid="login-submit"
                color="primary"
                size="large"
                block
                :loading="loading"
                :disabled="!isFormValid || loading"
                class="mt-4"
              >
                Sign In
              </v-btn>

              <div
                v-if="googleAvailable"
                class="d-flex align-center my-4"
              >
                <v-divider />
                <span class="mx-3 text-caption text-grey">or</span>
                <v-divider />
              </div>

              <v-btn
                v-if="googleAvailable"
                variant="outlined"
                size="large"
                block
                prepend-icon="mdi-google"
                :loading="loading"
                :disabled="loading"
                @click="handleGoogleLogin"
              >
                Continue with Google
              </v-btn>
            </v-form>

            <div
              v-if="devPersonas.length > 0"
              class="mt-6"
              data-testid="dev-personas"
            >
              <p class="text-caption text-medium-emphasis mb-2">
                Local stack: sign in as a persona (any password)
              </p>
              <div class="d-flex flex-wrap ga-2">
                <v-chip
                  v-for="persona in devPersonas"
                  :key="persona.email"
                  :data-testid="`dev-persona-${persona.label.toLowerCase()}`"
                  :title="persona.description"
                  :disabled="loading"
                  size="small"
                  variant="tonal"
                  color="primary"
                  @click="handlePersonaLogin(persona.email)"
                >
                  {{ persona.label }}
                </v-chip>
              </div>
            </div>
          </v-card-text>

          <v-divider />

          <v-card-actions class="px-6 py-4">
            <span class="text-body-2 text-grey">Don't have an account?</span>
            <v-spacer />
            <v-btn
              variant="text"
              color="primary"
              to="/register"
              :disabled="loading"
            >
              Create Account
            </v-btn>
          </v-card-actions>
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

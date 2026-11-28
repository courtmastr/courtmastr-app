<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { logger } from '@/utils/logger';

const authStore = useAuthStore();
const notificationStore = useNotificationStore();

const firstName = ref('');
const lastName = ref('');
const saving = ref(false);
const attempted = ref(false);

const email = computed(() => authStore.currentUser?.email ?? '');

/** Splits the account's display name into the two fields the page edits. */
const loadName = (): void => {
  const parts = (authStore.currentUser?.displayName ?? '').trim().split(/\s+/).filter(Boolean);
  firstName.value = parts[0] ?? '';
  lastName.value = parts.slice(1).join(' ');
};
watch(() => authStore.currentUser?.displayName, loadName, { immediate: true });

const firstNameError = computed(() => (attempted.value && !firstName.value.trim() ? 'Enter your first name.' : ''));

const saveDetails = async (): Promise<void> => {
  attempted.value = true;
  if (firstNameError.value) return;
  const displayName = [firstName.value.trim(), lastName.value.trim()].filter(Boolean).join(' ');
  saving.value = true;
  try {
    await authStore.updateMyProfile({ displayName });
    notificationStore.showToast('success', 'Details saved.');
  } catch (err) {
    // The store already showed the error toast.
    logger.error('Error saving account details:', err);
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <v-container class="account-view">
    <h1 class="text-h5 font-weight-bold mb-4">
      Account
    </h1>

    <v-card
      class="mb-4"
      rounded="lg"
    >
      <v-card-title>Your details</v-card-title>
      <v-card-text>
        <v-form @submit.prevent="saveDetails">
          <v-row>
            <v-col
              cols="12"
              sm="6"
            >
              <v-text-field
                v-model="firstName"
                label="First name"
                variant="outlined"
                autocomplete="given-name"
                :error-messages="firstNameError"
              />
            </v-col>
            <v-col
              cols="12"
              sm="6"
            >
              <v-text-field
                v-model="lastName"
                label="Last name"
                variant="outlined"
                autocomplete="family-name"
              />
            </v-col>
          </v-row>
          <v-text-field
            :model-value="email"
            label="Email"
            type="email"
            variant="outlined"
            readonly
            hint="Your sign-in email cannot be changed here."
            persistent-hint
          />
          <v-btn
            type="submit"
            color="primary"
            class="account-view__button mt-4"
            :loading="saving"
            data-testid="account-save"
          >
            Save changes
          </v-btn>
        </v-form>
      </v-card-text>
    </v-card>

    <v-card rounded="lg">
      <v-card-title>Alerts</v-card-title>
      <v-card-text>
        <v-switch
          label="Match called"
          color="primary"
          disabled
          hide-details
          inset
        />
        <v-switch
          label="Schedule changes"
          color="primary"
          disabled
          hide-details
          inset
        />
        <p class="text-body-2 text-medium-emphasis mt-2 mb-0">
          Set alerts in the CourtMastr app, Me tab.
        </p>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<style scoped>
.account-view {
  max-width: 640px;
}

.account-view__button {
  min-height: 44px;
}
</style>

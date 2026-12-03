<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { AuthProviderError, MIN_PASSWORD_LENGTH } from '@/services/auth';
import { logger } from '@/utils/logger';
import { useI18n, type SupportedLocale } from '@/i18n';
import PageHeader from '@/components/common/PageHeader.vue';
import DeleteAccountCard from '@/features/auth/components/DeleteAccountCard.vue';

const authStore = useAuthStore();
const notificationStore = useNotificationStore();
const { locale, setLocale } = useI18n();

const selectedLocale = computed<SupportedLocale>({
  get: () => locale.value,
  set: (next) => { setLocale(next); },
});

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

// Password change (Item 22 point 5). Values stay in this component and are never logged.
const passwordDialog = ref(false);
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const passwordAttempted = ref(false);
const changingPassword = ref(false);
const currentPasswordServerError = ref('');
const passwordFormError = ref('');

const currentPasswordError = computed(() => {
  if (currentPasswordServerError.value) return currentPasswordServerError.value;
  return passwordAttempted.value && !currentPassword.value ? 'Enter your current password.' : '';
});
const newPasswordError = computed(() =>
  passwordAttempted.value && newPassword.value.length < MIN_PASSWORD_LENGTH ? `Use at least ${MIN_PASSWORD_LENGTH} characters.` : '',
);
const confirmPasswordError = computed(() =>
  passwordAttempted.value && confirmPassword.value !== newPassword.value ? 'The two new passwords do not match.' : '',
);

const openPasswordDialog = (): void => {
  currentPassword.value = '';
  newPassword.value = '';
  confirmPassword.value = '';
  passwordAttempted.value = false;
  currentPasswordServerError.value = '';
  passwordFormError.value = '';
  passwordDialog.value = true;
};

/** Words a failed change; a wrong current password belongs under that field. */
const applyPasswordError = (err: unknown): void => {
  const code = err instanceof AuthProviderError ? err.code : '';
  if (code === 'invalid_credentials') {
    currentPasswordServerError.value = 'That is not your current password.';
  } else if (code === 'too_many_attempts') {
    passwordFormError.value = 'Too many attempts. Try again later.';
  } else {
    passwordFormError.value = 'Could not change your password. Try again.';
  }
};

const savePassword = async (): Promise<void> => {
  passwordAttempted.value = true;
  currentPasswordServerError.value = '';
  passwordFormError.value = '';
  if (currentPasswordError.value || newPasswordError.value || confirmPasswordError.value) return;
  changingPassword.value = true;
  try {
    await authStore.changePassword(currentPassword.value, newPassword.value);
    passwordDialog.value = false;
    notificationStore.showToast('success', 'Password changed.');
  } catch (err) {
    applyPasswordError(err);
    // Only the error code: the error never carries the password values, but keep the log minimal.
    logger.error('Error changing password:', err instanceof AuthProviderError ? err.code : 'unknown');
  } finally {
    changingPassword.value = false;
  }
};
</script>

<template>
  <v-container class="account-view">
    <PageHeader title="Account" />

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

    <v-card
      class="mb-4"
      rounded="lg"
    >
      <v-card-title>Password</v-card-title>
      <v-card-text>
        <p class="text-body-2 mb-4">
          Change the password you sign in with.
        </p>
        <v-btn
          variant="outlined"
          color="primary"
          class="account-view__button"
          data-testid="account-change-password"
          @click="openPasswordDialog"
        >
          Change password
        </v-btn>
      </v-card-text>
    </v-card>

    <v-dialog
      v-model="passwordDialog"
      max-width="480"
      :persistent="changingPassword"
    >
      <v-card rounded="lg">
        <v-card-title>Change password</v-card-title>
        <v-form @submit.prevent="savePassword">
          <v-card-text>
            <v-text-field
              v-model="currentPassword"
              label="Current password"
              type="password"
              variant="outlined"
              autocomplete="current-password"
              :error-messages="currentPasswordError"
              data-testid="account-current-password"
              @update:model-value="currentPasswordServerError = ''"
            />
            <v-text-field
              v-model="newPassword"
              label="New password"
              type="password"
              variant="outlined"
              autocomplete="new-password"
              :error-messages="newPasswordError"
              data-testid="account-new-password"
            />
            <v-text-field
              v-model="confirmPassword"
              label="Confirm new password"
              type="password"
              variant="outlined"
              autocomplete="new-password"
              :error-messages="confirmPasswordError"
              data-testid="account-confirm-password"
            />
            <v-alert
              v-if="passwordFormError"
              type="error"
              variant="tonal"
              density="compact"
              data-testid="account-password-error"
            >
              {{ passwordFormError }}
            </v-alert>
          </v-card-text>
          <v-card-actions>
            <v-spacer />
            <v-btn
              variant="text"
              class="account-view__button"
              :disabled="changingPassword"
              @click="passwordDialog = false"
            >
              Cancel
            </v-btn>
            <v-btn
              type="submit"
              color="primary"
              variant="flat"
              class="account-view__button"
              :loading="changingPassword"
              :disabled="changingPassword"
              data-testid="account-password-save"
            >
              Save password
            </v-btn>
          </v-card-actions>
        </v-form>
      </v-card>
    </v-dialog>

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

    <v-card
      class="mt-4"
      rounded="lg"
    >
      <v-card-title>Language</v-card-title>
      <v-card-text>
        <v-btn-toggle
          v-model="selectedLocale"
          mandatory
          variant="outlined"
          aria-label="Language"
          data-testid="account-language"
        >
          <v-btn
            value="en"
            class="account-view__button"
          >
            English
          </v-btn>
          <v-btn
            value="es"
            class="account-view__button"
          >
            Español
          </v-btn>
        </v-btn-toggle>
        <p class="text-body-2 text-medium-emphasis mt-2 mb-0">
          Applies to the pages that are translated. It is saved on this device.
        </p>
      </v-card-text>
    </v-card>

    <DeleteAccountCard />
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

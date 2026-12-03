<script setup lang="ts">
// Profile: delete my account (store-required). Typing DELETE confirms. A last owner or admin sees which tournament or
// org to hand over first; nothing is deleted then.
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { DELETE_CONFIRMATION, blockerText, blockersOf, deleteMyAccount } from '@/services/account';

const router = useRouter();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();

const dialog = ref(false);
const typed = ref('');
const deleting = ref(false);
const error = ref('');
const blockers = ref<string[]>([]);

const confirmed = computed(() => typed.value.trim() === DELETE_CONFIRMATION);

const open = (): void => {
  typed.value = '';
  error.value = '';
  blockers.value = [];
  dialog.value = true;
};

const confirmDelete = async (): Promise<void> => {
  if (!confirmed.value || deleting.value) return;
  deleting.value = true;
  error.value = '';
  blockers.value = [];
  try {
    await deleteMyAccount();
    dialog.value = false;
    try {
      await authStore.signOut();
    } catch (err) {
      console.error('Error signing out after account deletion:', err);
    }
    notificationStore.showToast('success', 'Your account was deleted.');
    await router.replace('/');
  } catch (err) {
    console.error('Error deleting account:', err);
    blockers.value = blockersOf(err).map(blockerText);
    if (!blockers.value.length) error.value = 'Your account could not be deleted. Try again.';
  } finally {
    deleting.value = false;
  }
};
</script>

<template>
  <v-card
    class="mt-4"
    rounded="lg"
    data-testid="delete-account-card"
  >
    <v-card-title>Delete account</v-card-title>
    <v-card-text>
      <p class="text-body-2 mb-3">
        Deletes your sign-in, profile, email, devices and alerts, and removes you from tournament and club staff.
        Past results stay on the brackets with your name as the organizer entered it.
      </p>
      <v-btn
        color="error"
        variant="outlined"
        min-height="44"
        data-testid="delete-account-open"
        @click="open"
      >
        Delete my account
      </v-btn>
    </v-card-text>
  </v-card>

  <v-dialog
    v-model="dialog"
    max-width="480"
  >
    <v-card rounded="lg">
      <v-card-title>Delete your account?</v-card-title>
      <v-card-text>
        <p class="text-body-2 mb-3">
          This cannot be undone. Type {{ DELETE_CONFIRMATION }} to confirm.
        </p>
        <v-text-field
          v-model="typed"
          label="Type DELETE"
          variant="outlined"
          density="comfortable"
          autocomplete="off"
          data-testid="delete-account-confirm"
          @keyup.enter="confirmDelete"
        />
        <v-alert
          v-for="text in blockers"
          :key="text"
          type="warning"
          variant="tonal"
          density="compact"
          class="mb-2"
        >
          {{ text }}
        </v-alert>
        <v-alert
          v-if="error"
          type="error"
          variant="tonal"
          density="compact"
        >
          {{ error }}
        </v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="dialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="error"
          variant="flat"
          :disabled="!confirmed"
          :loading="deleting"
          data-testid="delete-account-submit"
          @click="confirmDelete"
        >
          Delete account
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

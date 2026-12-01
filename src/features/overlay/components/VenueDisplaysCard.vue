<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useNotificationStore } from '@/stores/notifications';
import { isApiErrorWith } from '@/services/api';
import { createVenueDisplay, listVenueDisplays, revokeVenueDisplay, withDisplayKey, type VenueDisplay, type VenueDisplayList } from '@/services/venueDisplays';
import { logger } from '@/utils/logger';

interface DisplayScreen {
  label: string;
  url: string;
}

const props = defineProps<{
  tournamentId: string;
  /** The screens a display can open (TV board, overlays); each link gets the key in its fragment. */
  screens: readonly DisplayScreen[];
}>();

const notificationStore = useNotificationStore();

const list = ref<VenueDisplayList | null>(null);
const loading = ref(false);
const newLabel = ref('');
const creating = ref(false);
const issued = ref<{ label: string; key: string } | null>(null);
const revoking = ref<VenueDisplay | null>(null);

const activeDisplays = computed(() => (list.value?.items ?? []).filter((d) => d.active));
const usage = computed(() => {
  if (!list.value) return '';
  return list.value.freeLimit === null
    ? `${list.value.activeCount} active (live scores: no limit)`
    : `${list.value.activeCount} of ${list.value.freeLimit} free displays used`;
});
const atLimit = computed(() => list.value !== null && list.value.freeLimit !== null && list.value.activeCount >= list.value.freeLimit);
const issuedLinks = computed(() => (issued.value ? props.screens.map((s) => ({ label: s.label, url: withDisplayKey(s.url, issued.value!.key) })) : []));

const load = async (): Promise<void> => {
  loading.value = true;
  try {
    list.value = await listVenueDisplays(props.tournamentId);
  } catch (err) {
    logger.error('Error loading venue displays:', err);
  } finally {
    loading.value = false;
  }
};

const create = async (): Promise<void> => {
  const label = newLabel.value.trim();
  if (!label) return;
  creating.value = true;
  try {
    const result = await createVenueDisplay(props.tournamentId, label);
    issued.value = { label: result.display.label, key: result.key };
    newLabel.value = '';
    await load();
  } catch (err) {
    logger.error('Error creating venue display:', err);
    notificationStore.showToast(
      'error',
      isApiErrorWith(err, { code: 'DISPLAY_LIMIT' }) ? 'All free displays are in use. Revoke one, or turn on live scores.' : 'Failed to create display',
    );
  } finally {
    creating.value = false;
  }
};

const confirmRevoke = async (): Promise<void> => {
  const display = revoking.value;
  if (!display) return;
  try {
    await revokeVenueDisplay(props.tournamentId, display.id);
    notificationStore.showToast('success', `${display.label} revoked`);
    await load();
  } catch (err) {
    logger.error('Error revoking venue display:', err);
  } finally {
    revoking.value = null;
  }
};

const copy = async (url: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(url);
    notificationStore.showToast('success', 'Link copied!');
  } catch (err) {
    logger.error('Error copying display link:', err);
    notificationStore.showToast('error', 'Failed to copy link');
  }
};

onMounted(load);
</script>

<template>
  <v-card>
    <v-card-title class="text-h6 d-flex align-center">
      Venue Displays
      <v-spacer />
      <span
        class="text-body-2 text-medium-emphasis"
        data-testid="display-usage"
      >{{ usage }}</span>
    </v-card-title>
    <v-card-text>
      <p class="text-body-2 text-medium-emphasis mb-4">
        TV boards and stream overlays opened from a display link get live scores on every tournament. Each link is shown once, when you create it.
      </p>
      <div class="d-flex ga-2 mb-4 align-center">
        <v-text-field
          v-model="newLabel"
          label="Display name (e.g. Lobby TV)"
          variant="outlined"
          density="comfortable"
          maxlength="80"
          hide-details
          style="max-width: 320px"
          @keyup.enter="create"
        />
        <v-btn
          color="primary"
          :loading="creating"
          :disabled="!newLabel.trim() || atLimit"
          @click="create"
        >
          Create display
        </v-btn>
      </div>
      <v-table
        v-if="activeDisplays.length > 0"
        density="comfortable"
      >
        <thead>
          <tr>
            <th class="text-left">
              Display
            </th>
            <th class="text-left">
              Created
            </th>
            <th class="text-right">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="display in activeDisplays"
            :key="display.id"
          >
            <td>{{ display.label }}</td>
            <td>{{ new Date(display.createdAt).toLocaleString() }}</td>
            <td class="text-right">
              <v-btn
                size="small"
                variant="text"
                color="error"
                @click="revoking = display"
              >
                Revoke
              </v-btn>
            </td>
          </tr>
        </tbody>
      </v-table>
      <p
        v-else-if="!loading"
        class="text-body-2 text-medium-emphasis"
      >
        No displays yet.
      </p>
    </v-card-text>

    <v-dialog
      :model-value="issued !== null"
      max-width="640"
      persistent
    >
      <v-card v-if="issued">
        <v-card-title>{{ issued.label }} links</v-card-title>
        <v-card-text>
          <v-alert
            type="warning"
            variant="tonal"
            class="mb-4"
          >
            Copy these now. They will not be shown again; revoke the display and create a new one if a link is lost.
          </v-alert>
          <div
            v-for="link in issuedLinks"
            :key="link.label"
            class="d-flex align-center ga-2 mb-2"
          >
            <span class="flex-grow-1">{{ link.label }}</span>
            <v-btn
              size="small"
              variant="tonal"
              prepend-icon="mdi-content-copy"
              @click="copy(link.url)"
            >
              Copy link
            </v-btn>
          </div>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="issued = null">
            Done
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog
      :model-value="revoking !== null"
      max-width="420"
      @update:model-value="revoking = null"
    >
      <v-card v-if="revoking">
        <v-card-title>Revoke {{ revoking.label }}?</v-card-title>
        <v-card-text>Screens using its links stop getting live scores within a minute and fall back to polling.</v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn @click="revoking = null">
            Cancel
          </v-btn>
          <v-btn
            color="error"
            @click="confirmRevoke"
          >
            Revoke
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </v-card>
</template>

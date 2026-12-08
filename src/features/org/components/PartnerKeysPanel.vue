<script setup lang="ts">
// Partner keys of one org (#290, design review item 14): list, create, rotate, revoke; the key is shown once.
// Keys need a paid plan (the org's partnerApi entitlement) and an org that is not suspended. Without them the keys
// are kept but refused by the API, so creating and rotating are hidden and a notice says why; revoking stays.
import { computed, onMounted, ref, watch } from 'vue';
import { useDisplay } from 'vuetify';
import { usePartnerCredentialsStore, keyPrefix, type IssuedPartnerKey, type PartnerKey, type PartnerKeyScope } from '@/stores/partnerCredentials';
import { useNotificationStore } from '@/stores/notifications';
import BaseDialog from '@/components/common/BaseDialog.vue';
import EmptyState from '@/components/common/EmptyState.vue';

const props = withDefaults(defineProps<{ orgId: string; partnerApi?: boolean; suspended?: boolean }>(), { partnerApi: false, suspended: false });

/** Keys can be issued and used right now. */
const keysUsable = computed(() => props.partnerApi && !props.suspended);
const pausedMessage = computed(() =>
  props.suspended
    ? 'This organization is suspended, so its partner keys are turned off until the suspension is lifted.'
    : 'Partner API keys are part of paid plans. Contact CourtMastr support to upgrade. Existing keys are kept and work again after an upgrade.',
);

const store = usePartnerCredentialsStore();
const notificationStore = useNotificationStore();
const { xs } = useDisplay();

const PARTNER_API_GUIDE = '/developers/';
const NAME_MAX = 60;

const SCOPE_OPTIONS: ReadonlyArray<{ value: PartnerKeyScope; label: string; description: string }> = [
  { value: 'read', label: 'Read only', description: 'Tournaments, matches, courts and events.' },
  { value: 'sync', label: 'Read and sync', description: 'Also create and update courts, court blocks and players.' },
  { value: 'manage', label: 'Full manage', description: 'Also delete what it created.' },
];

const scopeLabel = (scope: PartnerKeyScope): string => SCOPE_OPTIONS.find((o) => o.value === scope)?.label ?? scope;

const dayFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const formatDay = (date: Date | undefined): string => (date ? dayFormat.format(date) : '—');

const DAY_MS = 24 * 60 * 60 * 1000;
const lastUsedLabel = (key: PartnerKey): string => {
  if (key.lastUsedOn === undefined) return '—';
  if (key.lastUsedOn === null) return 'Not in the last 30 days';
  const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  const days = Math.round((today - key.lastUsedOn.getTime()) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return `${days} days ago`;
};

const headers = [
  { title: 'Name', key: 'name', sortable: false },
  { title: 'Access', key: 'scope', sortable: false },
  { title: 'Created', key: 'createdAt', sortable: false },
  { title: 'Last used', key: 'lastUsedOn', sortable: false },
  { title: 'Status', key: 'status', sortable: false },
  { title: 'Actions', key: 'actions', sortable: false, align: 'end' as const },
];

// Create
const showCreate = ref(false);
const createName = ref('');
const createScope = ref<PartnerKeyScope>('sync');
const createTouched = ref(false);
const creating = ref(false);
const nameError = computed<string[]>(() => {
  if (!createTouched.value) return [];
  if (!createName.value.trim()) return ['Enter a name for this key.'];
  if (createName.value.length > NAME_MAX) return [`Use at most ${NAME_MAX} characters.`];
  return [];
});

const openCreate = (): void => {
  createName.value = '';
  createScope.value = 'sync';
  createTouched.value = false;
  showCreate.value = true;
};

// Secret, shown once
const issued = ref<IssuedPartnerKey | null>(null);
const savedConfirmed = ref(false);
const showSecret = computed(() => issued.value !== null);

const showIssued = (value: IssuedPartnerKey): void => {
  savedConfirmed.value = false;
  issued.value = value;
};

const closeSecret = (): void => {
  issued.value = null;
  savedConfirmed.value = false;
};

const copySecret = async (): Promise<void> => {
  if (!issued.value) return;
  try {
    await navigator.clipboard.writeText(issued.value.token);
    notificationStore.showToast('success', 'Key copied');
  } catch (err) {
    console.error('Error copying partner key:', err);
    notificationStore.showToast('error', 'Could not copy. Select the key and copy it by hand.');
  }
};

const submitCreate = async (): Promise<void> => {
  createTouched.value = true;
  if (nameError.value.length) return;
  creating.value = true;
  try {
    const result = await store.createKey(props.orgId, createName.value, createScope.value);
    showCreate.value = false;
    showIssued(result);
  } catch (err) {
    // The store toasted the reason.
    console.error('Error creating partner key:', err);
  } finally {
    creating.value = false;
  }
};

// Rotate and revoke
const rotateTarget = ref<PartnerKey | null>(null);
const revokeTarget = ref<PartnerKey | null>(null);
const working = ref(false);

const confirmRotate = async (): Promise<void> => {
  const target = rotateTarget.value;
  if (!target) return;
  working.value = true;
  try {
    const result = await store.rotateKey(props.orgId, target.id);
    rotateTarget.value = null;
    showIssued(result);
  } catch (err) {
    console.error('Error rotating partner key:', err);
  } finally {
    working.value = false;
  }
};

const confirmRevoke = async (): Promise<void> => {
  const target = revokeTarget.value;
  if (!target) return;
  working.value = true;
  try {
    await store.revokeKey(props.orgId, target.id);
    revokeTarget.value = null;
    notificationStore.showToast('success', `${target.name} revoked`);
  } catch (err) {
    console.error('Error revoking partner key:', err);
  } finally {
    working.value = false;
  }
};

const load = (): Promise<void> => store.fetchKeys(props.orgId);

onMounted(load);
watch(() => props.orgId, () => {
  store.reset();
  void load();
});
</script>

<template>
  <section aria-labelledby="partner-keys-heading">
    <div class="d-flex flex-wrap align-start justify-space-between ga-3 mb-4 mt-2 px-1">
      <div class="partner-keys-intro">
        <h3
          id="partner-keys-heading"
          class="text-h6 mb-1"
        >
          Partner keys
        </h3>
        <p class="text-body-2 text-medium-emphasis mb-0">
          Keys let a facility system such as CourtReserve read or update your tournaments. Give each partner its own key.
        </p>
      </div>
      <v-btn
        v-if="keysUsable"
        color="primary"
        prepend-icon="mdi-key-plus"
        min-height="44"
        :block="xs"
        @click="openCreate"
      >
        Create key
      </v-btn>
    </div>

    <v-alert
      v-if="!keysUsable"
      type="info"
      variant="tonal"
      class="mb-4"
      data-testid="partner-keys-paused"
    >
      {{ pausedMessage }}
    </v-alert>

    <v-skeleton-loader
      v-if="store.loading && store.keys.length === 0"
      type="table-row@3"
    />

    <v-alert
      v-else-if="store.error"
      type="error"
      variant="tonal"
      class="mb-4"
    >
      {{ store.error }}
      <template #append>
        <v-btn
          variant="text"
          min-height="44"
          @click="load"
        >
          Try again
        </v-btn>
      </template>
    </v-alert>

    <EmptyState
      v-else-if="store.keys.length === 0"
      icon="mdi-key-variant"
      title="No partner keys yet"
      :message="keysUsable ? 'Create a key to connect a facility system.' : 'Keys you create on a paid plan show here.'"
      color="surface"
      :action="keysUsable ? { label: 'Create key', handler: openCreate } : undefined"
    />

    <!-- Phone: one card per key -->
    <div v-else-if="xs">
      <v-card
        v-for="key in store.keys"
        :key="key.id"
        variant="outlined"
        class="mb-3"
      >
        <v-card-title class="text-body-1 font-weight-bold pb-1">
          {{ key.name }}
        </v-card-title>
        <v-card-text class="pb-2">
          <div class="d-flex flex-wrap ga-2 mb-2">
            <v-chip
              size="small"
              label
            >
              {{ scopeLabel(key.scope) }}
            </v-chip>
            <v-chip
              size="small"
              label
              :class="key.status === 'active' ? 'partner-key-status--active' : 'partner-key-status--revoked'"
            >
              {{ key.status === 'active' ? 'Active' : 'Revoked' }}
            </v-chip>
          </div>
          <div class="text-body-2 text-medium-emphasis">
            <span class="partner-key-prefix">{{ keyPrefix(key.id) }}</span>
          </div>
          <div class="text-body-2 text-medium-emphasis">
            Created {{ formatDay(key.createdAt) }} · Last used {{ lastUsedLabel(key) }}
          </div>
        </v-card-text>
        <v-card-actions
          v-if="key.status === 'active'"
          class="flex-column align-stretch ga-2 px-4 pb-4"
        >
          <v-btn
            v-if="keysUsable"
            variant="outlined"
            block
            min-height="44"
            @click="rotateTarget = key"
          >
            Rotate
          </v-btn>
          <v-btn
            variant="text"
            color="error"
            block
            min-height="44"
            class="ms-0"
            @click="revokeTarget = key"
          >
            Revoke
          </v-btn>
        </v-card-actions>
      </v-card>
    </div>

    <!-- Desktop: table -->
    <v-card
      v-else
      variant="outlined"
    >
      <v-data-table
        :headers="headers"
        :items="store.keys"
        item-value="id"
        :items-per-page="-1"
        hide-default-footer
      >
        <template #[`item.name`]="{ item }">
          <div class="font-weight-medium">
            {{ item.name }}
          </div>
          <div class="text-caption text-medium-emphasis partner-key-prefix">
            {{ keyPrefix(item.id) }}
          </div>
        </template>
        <template #[`item.scope`]="{ item }">
          <v-chip
            size="small"
            label
          >
            {{ scopeLabel(item.scope) }}
          </v-chip>
        </template>
        <template #[`item.createdAt`]="{ item }">
          {{ formatDay(item.createdAt) }}
        </template>
        <template #[`item.lastUsedOn`]="{ item }">
          {{ lastUsedLabel(item) }}
        </template>
        <template #[`item.status`]="{ item }">
          <v-chip
            size="small"
            label
            :class="item.status === 'active' ? 'partner-key-status--active' : 'partner-key-status--revoked'"
          >
            {{ item.status === 'active' ? 'Active' : 'Revoked' }}
          </v-chip>
        </template>
        <template #[`item.actions`]="{ item }">
          <div
            v-if="item.status === 'active'"
            class="d-flex justify-end ga-2"
          >
            <v-btn
              v-if="keysUsable"
              variant="outlined"
              size="small"
              @click="rotateTarget = item"
            >
              Rotate
            </v-btn>
            <v-btn
              variant="text"
              color="error"
              size="small"
              @click="revokeTarget = item"
            >
              Revoke
            </v-btn>
          </div>
        </template>
      </v-data-table>
    </v-card>

    <div class="mt-4 px-1">
      <a
        :href="PARTNER_API_GUIDE"
        target="_blank"
        rel="noopener"
        class="text-body-2"
      >Partner API guide</a>
    </div>

    <!-- Create -->
    <v-dialog
      v-model="showCreate"
      max-width="480"
      persistent
    >
      <v-card>
        <v-card-title>Create partner key</v-card-title>
        <v-card-text>
          <v-text-field
            v-model="createName"
            label="Key name"
            hint="For example: CourtReserve, front desk"
            persistent-hint
            :counter="NAME_MAX"
            :maxlength="NAME_MAX"
            :error-messages="nameError"
            autofocus
            class="mb-4"
            @blur="createTouched = true"
          />
          <v-radio-group
            v-model="createScope"
            label="Access"
            hide-details
          >
            <v-radio
              v-for="option in SCOPE_OPTIONS"
              :key="option.value"
              :value="option.value"
            >
              <template #label>
                <div>
                  <div class="font-weight-medium">
                    {{ option.label }}
                  </div>
                  <div class="text-body-2 text-medium-emphasis">
                    {{ option.description }}
                  </div>
                </div>
              </template>
            </v-radio>
          </v-radio-group>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            variant="text"
            min-height="44"
            :disabled="creating"
            @click="showCreate = false"
          >
            Cancel
          </v-btn>
          <v-btn
            color="primary"
            variant="flat"
            min-height="44"
            :loading="creating"
            @click="submitCreate"
          >
            Create key
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- The key, shown once -->
    <v-dialog
      :model-value="showSecret"
      max-width="520"
      persistent
    >
      <v-card v-if="issued">
        <v-card-title>Copy your key now</v-card-title>
        <v-card-text>
          <v-alert
            type="warning"
            variant="tonal"
            class="mb-4"
          >
            This is the only time the key is shown. Store it somewhere safe.
          </v-alert>
          <v-text-field
            :model-value="issued.token"
            label="Partner key"
            readonly
            class="partner-key-secret"
            hide-details
          >
            <template #append-inner>
              <v-btn
                variant="text"
                min-height="44"
                @click="copySecret"
              >
                Copy
              </v-btn>
            </template>
          </v-text-field>
          <v-checkbox
            v-model="savedConfirmed"
            label="I have saved this key"
            hide-details
            class="mt-2"
          />
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn
            color="primary"
            variant="flat"
            min-height="44"
            :disabled="!savedConfirmed"
            @click="closeSecret"
          >
            Done
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <!-- Rotate -->
    <BaseDialog
      :model-value="rotateTarget !== null"
      title="Rotate this key?"
      max-width="480"
      persistent
      :show-close="false"
      @update:model-value="(open: boolean) => { if (!open) rotateTarget = null; }"
    >
      The current key stops working at once. The partner must switch to the new key.
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          :disabled="working"
          @click="rotateTarget = null"
        >
          Cancel
        </v-btn>
        <v-btn
          color="warning"
          variant="flat"
          min-height="44"
          :loading="working"
          @click="confirmRotate"
        >
          Rotate key
        </v-btn>
      </template>
    </BaseDialog>

    <!-- Revoke -->
    <BaseDialog
      :model-value="revokeTarget !== null"
      title="Revoke this key?"
      max-width="480"
      persistent
      :show-close="false"
      @update:model-value="(open: boolean) => { if (!open) revokeTarget = null; }"
    >
      {{ revokeTarget?.name }} loses access at once. This cannot be undone.
      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          min-height="44"
          :disabled="working"
          @click="revokeTarget = null"
        >
          Cancel
        </v-btn>
        <v-btn
          color="error"
          variant="flat"
          min-height="44"
          :loading="working"
          @click="confirmRevoke"
        >
          Revoke key
        </v-btn>
      </template>
    </BaseDialog>
  </section>
</template>

<style scoped>
.partner-keys-intro {
  max-width: 640px;
}

.partner-key-prefix,
.partner-key-secret :deep(input) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

/* Status chips: tinted background, 700-shade text (R5). */
.partner-key-status--active {
  background: var(--cm-live-tint);
  color: var(--cm-live);
}

.partner-key-status--revoked {
  background: var(--cm-neutral-tint);
  color: var(--cm-muted);
}
</style>

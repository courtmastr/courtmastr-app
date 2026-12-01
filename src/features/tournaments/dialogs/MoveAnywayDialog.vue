<script setup lang="ts">
import { ref, watch } from 'vue';
import BaseDialog from '@/components/common/BaseDialog.vue';

// Shown to an organizer when a planner move was refused only for rest time (CP-001: no confirm()). The reason goes to
// the audit entry, so it is required.
const props = defineProps<{
  modelValue: boolean;
  message: string;
  loading?: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'confirm': [reason: string];
}>();

const reason = ref('');
watch(() => props.modelValue, (open) => {
  if (open) reason.value = '';
});
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    title="Move anyway?"
    max-width="460"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="mb-2">
      {{ message }}
    </p>
    <p class="text-medium-emphasis mb-3">
      You can move it anyway. The reason is recorded with the change.
    </p>
    <v-textarea
      v-model="reason"
      label="Reason"
      rows="2"
      auto-grow
      counter="500"
      maxlength="500"
      variant="outlined"
      data-testid="move-anyway-reason"
    />
    <template #actions>
      <v-spacer />
      <v-btn
        variant="text"
        :disabled="loading"
        @click="emit('update:modelValue', false)"
      >
        Cancel
      </v-btn>
      <v-btn
        color="warning"
        variant="flat"
        :loading="loading"
        :disabled="!reason.trim()"
        @click="emit('confirm', reason.trim())"
      >
        Move anyway
      </v-btn>
    </template>
  </BaseDialog>
</template>

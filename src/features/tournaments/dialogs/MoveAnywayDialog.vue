<script setup lang="ts">
import BaseDialog from '@/components/common/BaseDialog.vue';

// Shown to an organizer when a schedule move was refused only for rest time or court capacity (CP-001: no confirm()).
defineProps<{
  modelValue: boolean;
  message: string;
  loading?: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
  'confirm': [];
}>();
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
    <p class="text-medium-emphasis">
      You can move it anyway; the change is recorded with these conflicts.
    </p>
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
        @click="emit('confirm')"
      >
        Move anyway
      </v-btn>
    </template>
  </BaseDialog>
</template>

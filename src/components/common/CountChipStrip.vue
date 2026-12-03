<script setup lang="ts">
// A strip of count chips that also filter (spec 06 6a). Selecting the active chip again clears the filter. Each chip
// can carry a status tone (redesign PR 3); `color` still wins when a caller sets it.
import { TONE_COLOR, type Tone } from './tones';

export interface CountChip {
  value: string;
  label: string;
  count: number;
  color?: string;
  tone?: Tone;
}

const props = defineProps<{
  items: readonly CountChip[];
  modelValue: string | null;
  /** While the list loads, counts show a spinner instead of 0. */
  loading?: boolean;
}>();

const emit = defineEmits<{ 'update:modelValue': [value: string | null] }>();

const colorOf = (item: CountChip): string | undefined => item.color ?? (item.tone ? TONE_COLOR[item.tone] : undefined);

const select = (value: string): void => {
  emit('update:modelValue', props.modelValue === value ? null : value);
};
</script>

<template>
  <div
    class="count-chip-strip d-flex flex-wrap ga-2"
    role="group"
    aria-label="Filter by status"
  >
    <v-chip
      v-for="item in items"
      :key="item.value"
      :color="modelValue === item.value ? (colorOf(item) ?? 'primary') : colorOf(item)"
      :variant="modelValue === item.value ? 'flat' : 'tonal'"
      size="default"
      role="button"
      :aria-pressed="modelValue === item.value"
      :data-testid="`count-chip-${item.value}`"
      :data-tone="item.tone"
      @click="select(item.value)"
    >
      {{ item.label }}
      <v-progress-circular
        v-if="loading"
        class="ml-2"
        indeterminate
        size="14"
        width="2"
        :data-testid="`count-chip-loading-${item.value}`"
        aria-label="Loading count"
      />
      <span
        v-else
        class="font-weight-bold ml-2"
      >{{ item.count }}</span>
    </v-chip>
  </div>
</template>

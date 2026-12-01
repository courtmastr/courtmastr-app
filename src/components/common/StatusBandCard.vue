<script setup lang="ts">
// A card with a coloured top band and a state label (spec 06 6a). Used for court and match tiles.
withDefaults(defineProps<{
  /** State label shown in the band, e.g. "Playing". */
  label: string;
  /** Theme colour of the band. */
  color?: string;
  title?: string;
  subtitle?: string;
}>(), {
  color: 'primary',
  title: undefined,
  subtitle: undefined,
});
</script>

<template>
  <v-card class="status-band-card">
    <div
      class="status-band-card__band px-3 py-1 text-caption font-weight-medium"
      :class="`bg-${color}`"
      data-testid="status-band"
    >
      {{ label }}
      <slot name="band-append" />
    </div>
    <v-card-item
      v-if="title || subtitle || $slots.append"
      :title="title"
      :subtitle="subtitle"
    >
      <template
        v-if="$slots.append"
        #append
      >
        <slot name="append" />
      </template>
    </v-card-item>
    <slot />
  </v-card>
</template>

<style scoped>
.status-band-card__band {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
}
</style>

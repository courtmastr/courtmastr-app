<script setup lang="ts">
// A card with a status band across the top and a state label (spec 06 6a; redesign PR 3, finding 12). The band reads
// the tone tokens: tone text on its tint. `color` (a theme colour) is the older form and still works.
import type { Tone } from './tones';

withDefaults(defineProps<{
  /** State label shown in the band, e.g. "Playing". */
  label: string;
  tone?: Tone;
  /** Theme colour of the band when no tone is given. */
  color?: string;
  title?: string;
  subtitle?: string;
}>(), {
  tone: undefined,
  color: 'primary',
  title: undefined,
  subtitle: undefined,
});
</script>

<template>
  <v-card
    class="status-band-card"
    :data-tone="tone"
  >
    <div
      class="status-band-card__band px-3 py-1"
      :class="tone ? `status-band-card__band--${tone}` : `bg-${color}`"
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
  gap: var(--cm-space-2);
  min-height: 28px;
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.status-band-card__band--live { background-color: var(--cm-live-tint); color: var(--cm-live); }
.status-band-card__band--ready { background-color: var(--cm-ready-tint); color: var(--cm-ready); }
.status-band-card__band--problem { background-color: var(--cm-problem-tint); color: var(--cm-problem); }
.status-band-card__band--neutral { background-color: var(--cm-neutral-tint); color: var(--cm-neutral); }
</style>

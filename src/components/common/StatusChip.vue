<script setup lang="ts">
// A small filled status label in one of the four tones (redesign PR 3, finding 9). LiveBadge is a thin wrapper.
import type { Tone } from './tones';

withDefaults(defineProps<{
  tone: Tone;
  label: string;
  /** A leading dot; it pulses when `pulse` is set (respects reduced motion). */
  dot?: boolean;
  pulse?: boolean;
  /** Accessible name when it should differ from the visible label (e.g. "Live" for "LIVE"). */
  ariaLabel?: string;
}>(), {
  dot: false,
  pulse: false,
  ariaLabel: undefined,
});
</script>

<template>
  <span
    class="status-chip"
    :class="`status-chip--${tone}`"
    :aria-label="ariaLabel"
    :data-tone="tone"
  >
    <span
      v-if="dot"
      class="status-chip__dot"
      :class="{ 'status-chip__dot--pulse': pulse }"
      aria-hidden="true"
    />
    {{ label }}
  </span>
</template>

<style scoped>
.status-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--cm-space-1);
  padding: 2px var(--cm-space-2);
  border-radius: var(--cm-radius-pill);
  background-color: var(--chip-tone);
  color: var(--cm-surface);
  font-family: var(--cm-font-body);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  vertical-align: middle;
}

.status-chip--live { --chip-tone: var(--cm-live); }
.status-chip--ready { --chip-tone: var(--cm-ready); }
.status-chip--problem { --chip-tone: var(--cm-problem); }
.status-chip--neutral { --chip-tone: var(--cm-neutral); }

.status-chip__dot {
  width: 7px;
  height: 7px;
  border-radius: var(--cm-radius-pill);
  background-color: currentcolor;
}

.status-chip__dot--pulse {
  animation: status-chip-pulse 1.4s ease-in-out infinite;
}

@keyframes status-chip-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }

  50% {
    opacity: 0.4;
    transform: scale(0.75);
  }
}

@media (prefers-reduced-motion: reduce) {
  .status-chip__dot--pulse {
    animation: none;
  }
}
</style>

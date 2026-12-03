<script setup lang="ts">
// The CourtMastr bracket mark (src/assets/brand/courtmaster-mark.svg) drawn in theme colours:
// strokes in the text colour, the winner slot in scoreboard yellow.
withDefaults(defineProps<{ size?: number }>(), { size: 56 });
</script>

<template>
  <svg
    class="brand-mark"
    viewBox="0 0 120 120"
    :width="size"
    :height="size"
    fill="none"
    role="img"
    aria-label="CourtMastr"
  >
    <g
      stroke="currentColor"
      stroke-width="8"
      stroke-linecap="square"
      stroke-linejoin="miter"
    >
      <path d="M 80 26 L 48 26 L 48 58 L 80 58" />
      <path d="M 48 42 L 20 42 L 20 90 L 80 90" />
      <path d="M 20 66 L 8 66" />
      <rect
        x="80"
        y="14"
        width="32"
        height="24"
        rx="2"
        class="winner"
      />
      <rect
        x="80"
        y="46"
        width="32"
        height="24"
        rx="2"
      />
      <rect
        x="80"
        y="78"
        width="32"
        height="24"
        rx="2"
      />
    </g>
  </svg>
</template>

<style scoped>
.brand-mark {
  color: var(--cm-text);
  flex: none;
}
.winner {
  fill: var(--cm-amber);
}
</style>

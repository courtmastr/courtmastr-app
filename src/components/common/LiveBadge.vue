<script setup lang="ts">
// The LIVE label, shown or hidden by the parent view. A thin wrapper over StatusChip (redesign PR 3).
import StatusChip from './StatusChip.vue';
</script>

<template>
  <StatusChip
    class="live-badge"
    tone="live"
    label="LIVE"
    aria-label="Live"
    dot
    pulse
  />
</template>

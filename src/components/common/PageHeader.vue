<script setup lang="ts">
// Page title with one primary action and an overflow menu for the rest (spec 06 6a).
import type { RouteLocationRaw } from 'vue-router';

export interface PageAction {
  label: string;
  icon?: string;
  to?: RouteLocationRaw;
  handler?: () => void;
  disabled?: boolean;
}

withDefaults(defineProps<{
  title: string;
  subtitle?: string;
  primaryAction?: PageAction;
  overflow?: readonly PageAction[];
  /** data-testid for the h1, for screens whose tests already name it. */
  titleTestId?: string;
}>(), {
  subtitle: undefined,
  titleTestId: undefined,
  primaryAction: undefined,
  overflow: () => [],
});
</script>

<template>
  <div class="page-header d-flex align-center flex-wrap ga-2 mb-4">
    <div class="page-header__text flex-grow-1">
      <h1
        class="text-h5"
        :data-testid="titleTestId"
      >
        {{ title }}
      </h1>
      <div
        v-if="subtitle || $slots.subtitle"
        class="text-body-2 text-medium-emphasis"
      >
        <slot name="subtitle">
          {{ subtitle }}
        </slot>
      </div>
    </div>
    <slot name="actions" />
    <v-btn
      v-if="primaryAction"
      color="primary"
      :prepend-icon="primaryAction.icon"
      :to="primaryAction.to"
      :disabled="primaryAction.disabled"
      data-testid="page-header-primary"
      @click="primaryAction.handler?.()"
    >
      {{ primaryAction.label }}
    </v-btn>
    <v-menu
      v-if="overflow.length > 0"
      location="bottom end"
    >
      <template #activator="{ props: menuProps }">
        <v-btn
          v-bind="menuProps"
          icon="mdi-dots-vertical"
          variant="text"
          aria-label="More actions"
          data-testid="page-header-overflow"
        />
      </template>
      <v-list density="compact">
        <v-list-item
          v-for="action in overflow"
          :key="action.label"
          :prepend-icon="action.icon"
          :title="action.label"
          :to="action.to"
          :disabled="action.disabled"
          @click="action.handler?.()"
        />
      </v-list>
    </v-menu>
  </div>
</template>

<style scoped>
.page-header__text {
  min-width: 0;
}
</style>

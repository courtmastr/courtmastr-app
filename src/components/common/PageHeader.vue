<script setup lang="ts">
// The page's one h1, with an optional context label (tournament name) above it, a back link, a status slot, one primary
// action and an overflow menu for the rest (spec 06 6a; redesign PR 3). Tournament pages use `context` instead of the
// breadcrumb row.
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
  /** Small label above the title, e.g. the tournament name. */
  context?: string;
  /** Where the back arrow goes; no arrow without it. */
  backTo?: RouteLocationRaw;
  /** Accessible name of the back arrow. */
  backLabel?: string;
  primaryAction?: PageAction;
  overflow?: readonly PageAction[];
  /** data-testid for the h1, for screens whose tests already name it. */
  titleTestId?: string;
}>(), {
  subtitle: undefined,
  context: undefined,
  backTo: undefined,
  backLabel: 'Back',
  titleTestId: undefined,
  primaryAction: undefined,
  overflow: () => [],
});
</script>

<template>
  <div class="page-header d-flex align-center flex-wrap ga-2 mb-4">
    <v-btn
      v-if="backTo"
      :to="backTo"
      icon="mdi-arrow-left"
      variant="text"
      :aria-label="backLabel"
      data-testid="page-header-back"
    />
    <div class="page-header__text flex-grow-1">
      <div
        v-if="context"
        class="page-header__context"
        data-testid="page-header-context"
      >
        {{ context }}
      </div>
      <div class="d-flex align-center flex-wrap ga-2">
        <h1
          class="page-header__title"
          :data-testid="titleTestId"
        >
          {{ title }}
        </h1>
        <slot name="status" />
      </div>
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

/* Phone: the title block stays beside the back button; actions wrap below it. */
@media (max-width: 599px) {
  .page-header__text {
    flex-basis: 160px;
  }
}

.page-header__context {
  color: var(--cm-muted);
  font-size: var(--cm-text-meta);
  line-height: var(--cm-text-meta-lh);
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.page-header__title {
  margin: 0;
  color: var(--cm-ink);
  font-family: var(--cm-font-display);
  font-size: var(--cm-text-title);
  line-height: var(--cm-text-title-lh);
  font-weight: 800;
}
</style>

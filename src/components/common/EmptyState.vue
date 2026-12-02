<script setup lang="ts">
/**
 * EmptyState: icon, title, optional message and optional action for a list with nothing in it.
 * The action is either `actionLabel` (with `to` for a link, or the `action` event) or the older `action` object.
 */
import type { RouteLocationRaw } from 'vue-router';

interface ActionConfig {
  label: string;
  handler: () => void;
}

interface Props {
  /** Icon name (Material Design Icons) */
  icon?: string;
  /** Title text (required) */
  title: string;
  /** Optional message text */
  message?: string;
  /** Older action form: label and handler. */
  action?: ActionConfig;
  /** Action button label (redesign PR 3). */
  actionLabel?: string;
  /** Makes the action a link. */
  to?: RouteLocationRaw;
  /** Background color */
  color?: string;
}

const props = withDefaults(defineProps<Props>(), {
  icon: 'mdi-inbox-outline',
  message: undefined,
  action: undefined,
  actionLabel: undefined,
  to: undefined,
  color: 'surface',
});

const emit = defineEmits<{ action: [] }>();

const onAction = (): void => {
  props.action?.handler();
  emit('action');
};
</script>

<template>
  <v-sheet
    :color="color"
    rounded
    class="empty-state-container pa-8"
  >
    <div class="empty-state-content">
      <v-icon
        :icon="icon"
        size="64"
        class="empty-state-icon text-medium-emphasis"
      />

      <h2 class="empty-state-title">
        {{ title }}
      </h2>

      <p
        v-if="message"
        class="empty-state-message text-medium-emphasis"
      >
        {{ message }}
      </p>

      <v-btn
        v-if="actionLabel || action"
        color="primary"
        class="mt-4"
        :to="to"
        data-testid="empty-state-action"
        @click="onAction"
      >
        {{ actionLabel ?? action?.label }}
      </v-btn>

      <slot />
    </div>
  </v-sheet>
</template>

<style scoped>
.empty-state-container {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 300px;
}

.empty-state-content {
  text-align: center;
  max-width: 400px;
}

.empty-state-icon {
  margin-bottom: var(--cm-space-4);
}

.empty-state-title {
  font-size: var(--cm-text-title);
  line-height: var(--cm-text-title-lh);
  font-weight: 600;
  margin: 0 0 var(--cm-space-2) 0;
}

.empty-state-message {
  font-size: var(--cm-text-ui);
  line-height: var(--cm-text-ui-lh);
  margin: var(--cm-space-2) 0 0 0;
}
</style>

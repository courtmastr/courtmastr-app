<script setup lang="ts">
import { computed } from 'vue';

interface PublicMarketingPageShellProps {
  eyebrow: string;
  title: string;
  subtitle?: string;
  maxWidth?: number;
}

const props = withDefaults(defineProps<PublicMarketingPageShellProps>(), {
  subtitle: '',
  maxWidth: 1080,
});

const containerStyle = computed(() => ({
  maxWidth: `${props.maxWidth}px`,
}));
</script>

<template>
  <section class="public-marketing-page-shell">
    <v-container
      class="public-marketing-page-shell__container py-8 py-md-10"
      :style="containerStyle"
    >
      <v-card
        class="public-marketing-page-shell__hero"
        elevation="0"
      >
        <v-card-text class="pa-5 pa-md-7">
          <p class="text-overline public-marketing-page-shell__eyebrow mb-2">
            {{ eyebrow }}
          </p>
          <h1 class="public-marketing-page-shell__title mb-3">
            {{ title }}
          </h1>
          <p
            v-if="subtitle"
            class="text-body-1 public-marketing-page-shell__subtitle mb-0"
          >
            {{ subtitle }}
          </p>

          <div
            v-if="$slots.actions"
            class="public-marketing-page-shell__actions mt-5"
          >
            <slot name="actions" />
          </div>
        </v-card-text>
      </v-card>

      <div class="public-marketing-page-shell__content mt-6">
        <slot />
      </div>
    </v-container>
  </section>
</template>

<style scoped>
.public-marketing-page-shell {
  min-height: 100%;
}

.public-marketing-page-shell__hero {
  border: 1px solid var(--cm-line);
  border-radius: var(--cm-radius-card);
  background: var(--cm-surface);
}

.public-marketing-page-shell__eyebrow {
  letter-spacing: 0.14em;
  color: var(--cm-muted);
}

.public-marketing-page-shell__title {
  margin: 0;
  font-family: var(--cm-font-display);
  font-size: clamp(2rem, 3.6vw, 3rem);
  line-height: 0.95;
  text-wrap: balance;
}

.public-marketing-page-shell__subtitle {
  max-width: 760px;
  color: rgba(var(--v-theme-on-surface), 0.72);
  text-wrap: pretty;
}

.public-marketing-page-shell__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.public-marketing-page-shell__content {
  display: grid;
  gap: 16px;
}
</style>

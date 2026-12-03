<script setup lang="ts">
import { computed } from 'vue';
import type { ReviewRecord } from '@/types';

interface ReviewCardProps {
  review: ReviewRecord;
  compact?: boolean;
}

const props = withDefaults(defineProps<ReviewCardProps>(), {
  compact: false,
});

const ratingLabel = computed(() => `Rated ${props.review.rating} out of 5`);
</script>

<template>
  <v-card
    class="review-card"
    :class="{ 'review-card--compact': compact }"
    elevation="0"
  >
    <v-card-text :class="compact ? 'pa-4' : 'pa-5'">
      <div
        class="review-card__rating"
        role="img"
        :aria-label="ratingLabel"
      >
        <v-icon
          v-for="star in 5"
          :key="star"
          size="16"
          :icon="star <= review.rating ? 'mdi-star' : 'mdi-star-outline'"
        />
      </div>

      <blockquote class="review-card__quote">
        “{{ review.quote }}”
      </blockquote>

      <div class="review-card__meta">
        <p class="review-card__name">
          {{ review.displayName }}
        </p>
        <p
          v-if="review.organization"
          class="review-card__organization"
        >
          {{ review.organization }}
        </p>
      </div>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.review-card {
  border: 1px solid var(--cm-line);
  border-radius: 18px;
  background: var(--cm-surface);
}

.review-card__rating {
  display: inline-flex;
  gap: 2px;
  color: var(--cm-ready);
  margin-bottom: 8px;
}

.review-card__quote {
  margin: 0;
  font-size: 0.98rem;
  line-height: 1.6;
  color: var(--cm-ink);
}

.review-card__meta {
  margin-top: 14px;
}

.review-card__name {
  margin: 0;
  font-weight: 700;
}

.review-card__organization {
  margin: 2px 0 0;
  font-size: 0.84rem;
  color: var(--cm-muted);
}

.review-card--compact .review-card__quote {
  font-size: 0.92rem;
}
</style>

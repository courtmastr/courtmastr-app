<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { gsap } from 'gsap';
import type { CategorySnapshot } from '@/types';

interface Props {
  categories: CategorySnapshot[];
  modelValue: string;  // selected category id
  /** Entries per category id, shown on the chip while registration is open ("Mixed Doubles · 6 entered", #292). */
  entryCounts?: Record<string, number> | null;
}

const props = withDefaults(defineProps<Props>(), { entryCounts: null });
const emit = defineEmits<{ 'update:modelValue': [id: string] }>();

const selectorRef = ref<HTMLElement | null>(null);
let ctx: ReturnType<typeof gsap.context> | null = null;

onMounted(() => {
  if (!selectorRef.value) return;
  ctx = gsap.context(() => {
    const mm = gsap.matchMedia();
    mm.add({ reduce: '(prefers-reduced-motion: reduce)' }, (context) => {
      const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
      if (reduce) return;
      gsap.from('.cat-selector', { y: 10, autoAlpha: 0, duration: 0.3, ease: 'power2.out' });
      gsap.from('.cat-chip', {
        y: 8, autoAlpha: 0, scale: 0.88,
        duration: 0.35,
        ease: 'back.out(1.7)',
        stagger: { each: 0.06, from: 'start' },
        delay: 0.1,
      });
    });
  }, selectorRef.value);
});

onUnmounted(() => { ctx?.revert(); });
</script>

<template>
  <div
    ref="selectorRef"
    class="cat-selector"
  >
    <div
      id="cat-selector-label"
      class="cat-selector__label"
    >
      Division
    </div>
    <div
      class="cat-selector__chips"
      role="group"
      aria-labelledby="cat-selector-label"
    >
      <button
        v-for="cat in categories"
        :key="cat.id"
        type="button"
        class="cat-chip"
        :class="{ 'cat-chip--active': cat.id === modelValue }"
        :aria-pressed="cat.id === modelValue"
        @click="emit('update:modelValue', cat.id)"
      >
        {{ cat.name }}<template v-if="props.entryCounts?.[cat.id]">
          · {{ props.entryCounts[cat.id] }} entered
        </template>
      </button>
    </div>
  </div>
</template>

<style scoped>
.cat-selector {
  background: var(--cm-surface);
  padding: 10px 16px;
  border-bottom: 1px solid var(--cm-line);
  position: relative;
}
.cat-selector::after {
  content: '';
  position: absolute;
  top: 0; right: 0; bottom: 0;
  width: 36px;
  background: linear-gradient(to left, var(--cm-surface) 20%, transparent);
  pointer-events: none;
  z-index: 1;
}
.cat-selector__label {
  font-size: 11px;
  color: var(--cm-muted);
  text-transform: uppercase;
  letter-spacing: 1px;
  margin-bottom: 6px;
}
.cat-selector__chips {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 4px;
  -ms-overflow-style: none;
  scrollbar-width: none;
}
.cat-selector__chips::-webkit-scrollbar {
  display: none;
}
.cat-chip {
  flex-shrink: 0;
  border: none;
  padding: 10px 18px;
  min-height: 44px;
  border-radius: 22px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
  background: var(--cm-line);
  color: var(--cm-ink);
  touch-action: manipulation;
  display: flex;
  align-items: center;
}
.cat-chip:focus-visible {
  outline: 2px solid var(--cm-primary);
  outline-offset: 2px;
}
/* UI-03: a solid court-blue tint instead of the purple-blue gradient and glow. */
.cat-chip--active {
  background: var(--cm-primary);
  color: var(--cm-bg);
  font-weight: 600;
}
</style>

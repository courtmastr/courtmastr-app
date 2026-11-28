<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { gsap } from 'gsap';
import type { TournamentSnapshot } from '@/types';

interface Props {
  meta: TournamentSnapshot['meta'];
  /** The tournament status from the public tournament read model (#250). Without it no state badge is shown. */
  status?: string | null;
}

const props = withDefaults(defineProps<Props>(), { status: null });

/** The header badge follows the tournament state: Upcoming, Live, Completed (#250). */
const stateBadge = computed((): { label: string; tone: 'live' | 'done' | 'upcoming' } | null => {
  switch (props.status) {
    case 'active': return { label: 'Live', tone: 'live' };
    case 'completed': return { label: 'Completed', tone: 'done' };
    case 'cancelled': return { label: 'Cancelled', tone: 'done' };
    case 'draft':
    case 'registration': return { label: 'Upcoming', tone: 'upcoming' };
    default: return null;
  }
});
const headerRef = ref<HTMLElement | null>(null);
let ctx: ReturnType<typeof gsap.context> | null = null;

onMounted(() => {
  if (!headerRef.value) return;
  ctx = gsap.context(() => {
    const mm = gsap.matchMedia();
    mm.add({ reduce: '(prefers-reduced-motion: reduce)' }, (context) => {
      const { reduce } = (context as unknown as { conditions: { reduce: boolean } }).conditions;
      if (reduce) return;

      const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
      // Header slides down
      tl.from('.pub-header', { y: -80, duration: 0.5, ease: 'back.out(1.2)' })
        // Court lines reveal (scaleY from top)
        .from('.court-line', {
          scaleY: 0,
          transformOrigin: 'top center',
          autoAlpha: 0,
          duration: 0.6,
          stagger: 0.12,
        }, '-=0.25')
        .from('.court-net', { scaleX: 0, transformOrigin: 'left center', autoAlpha: 0, duration: 0.5 }, '-=0.3')
        // Text content fades up
        .from('.pub-header__eyebrow', { y: 10, autoAlpha: 0, duration: 0.35 }, '-=0.2')
        .from('.pub-header__title',   { y: 14, autoAlpha: 0, duration: 0.4, ease: 'back.out(1.4)' }, '-=0.2')
        .from('.pub-header__meta',    { y: 8, autoAlpha: 0, duration: 0.3 }, '-=0.15')
        .from('.pub-header__badges',  { y: 6, autoAlpha: 0, duration: 0.3 }, '-=0.15')
        .from('.pub-header__logo',    { scale: 0.6, autoAlpha: 0, duration: 0.4, ease: 'back.out(1.7)' }, '-=0.55');
    });
  }, headerRef.value);
});

onUnmounted(() => {
  ctx?.revert();
});

function formatDateRange(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  if (s.getFullYear() !== e.getFullYear()) {
    opts.year = 'numeric';
  }
  const startStr = s.toLocaleDateString('en-US', opts);
  const endStr = e.toLocaleDateString('en-US', { ...opts, year: 'numeric' });
  return `${startStr} – ${endStr}`;
}

function timeAgo(isoDate: string): string {
  const diff = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
</script>

<template>
  <div
    ref="headerRef"
    class="pub-header"
  >
    <!-- Badminton court line decorations -->
    <div
      class="pub-header__court"
      aria-hidden="true"
    >
      <div class="court-line court-line--center" />
      <div class="court-line court-line--left" />
      <div class="court-line court-line--right" />
      <div class="court-net" />
    </div>

    <div class="pub-header__inner">
      <div
        v-if="meta.logoUrl"
        class="pub-header__logo"
      >
        <img
          :src="meta.logoUrl"
          alt="Tournament logo"
          class="pub-header__logo-img"
        >
      </div>
      <div class="pub-header__text">
        <div class="pub-header__eyebrow">
          <v-icon
            size="14"
            class="mr-1"
          >
            mdi-badminton
          </v-icon>
          CourtMastr
        </div>
        <h1 class="pub-header__title">
          {{ meta.name }}
        </h1>
        <div class="pub-header__meta">
          <span v-if="meta.startDate && meta.endDate">
            <v-icon
              size="14"
              class="mr-1"
            >mdi-calendar</v-icon>
            {{ formatDateRange(meta.startDate, meta.endDate) }}
          </span>
          <span
            v-if="meta.location"
            class="ml-3"
          >
            <v-icon
              size="14"
              class="mr-1"
            >mdi-map-marker</v-icon>
            {{ meta.location }}
          </span>
        </div>
        <div class="pub-header__badges mt-2">
          <span
            v-if="stateBadge"
            class="pub-badge"
            :class="`pub-badge--${stateBadge.tone}`"
            role="status"
            :aria-label="`Tournament is ${stateBadge.label.toLowerCase()}`"
            data-testid="public-state-badge"
          >
            <span
              v-if="stateBadge.tone === 'live'"
              class="pub-badge__dot"
              aria-hidden="true"
            />
            {{ stateBadge.label }}
          </span>
          <span class="pub-badge pub-badge--updated">
            Updated {{ timeAgo(meta.pushedAt) }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pub-header {
  background: linear-gradient(160deg, #0a1628 0%, #0f2340 55%, #0a1628 100%);
  /* env(safe-area-inset-top) pads the notch/Dynamic Island when viewport-fit=cover is set */
  padding: calc(20px + env(safe-area-inset-top)) 16px 16px;
  position: relative;
  overflow: hidden;
}

/* ── Court line decorations ──────────────────── */
.pub-header__court {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}
.court-line {
  position: absolute;
  top: 0; bottom: 0;
  width: 1.5px;
  background: rgba(255,255,255,0.12);
  visibility: hidden; /* GSAP autoAlpha manages visibility */
}
.court-line--center { left: 50%; transform: translateX(-50%); }
.court-line--left   { left: 18%; }
.court-line--right  { right: 18%; }
/* Net — horizontal dotted line in the middle */
.court-net {
  position: absolute;
  left: 0; right: 0;
  top: 50%;
  height: 1.5px;
  background: repeating-linear-gradient(
    90deg,
    rgba(255,255,255,0.25) 0px, rgba(255,255,255,0.25) 6px,
    transparent 6px, transparent 10px
  );
  visibility: hidden; /* GSAP autoAlpha manages visibility */
}

.pub-header__inner {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  gap: 12px;
}
.pub-header__text { /* entrance driven by GSAP */ }
.pub-header__logo-img {
  width: 48px;
  height: 48px;
  border-radius: 8px;
  object-fit: contain;
  background: rgba(255, 255, 255, 0.15);
  padding: 4px;
}
.pub-header__eyebrow {
  font-size: 11px;
  font-weight: 700;
  color: #f59e0b;
  text-transform: uppercase;
  letter-spacing: 1.5px;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
}
.pub-header__title {
  font-family: 'Barlow Condensed', 'Inter', sans-serif;
  font-size: clamp(26px, 7vw, 40px);
  font-weight: 700;
  letter-spacing: 0.2px;
  color: #fff;
  margin: 0 0 4px;
  line-height: 1.2;
  word-break: break-word;
}
.pub-header__meta {
  font-size: 12px;
  color: rgba(255, 255, 255, 0.8);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.pub-header__badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.pub-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 10px;
  letter-spacing: 0.4px;
}
.pub-badge--live {
  background: rgba(22,163,74,0.22);
  color: #4ade80;
  border: 1px solid rgba(74,222,128,0.32);
}
.pub-badge--done {
  background: rgba(255,255,255,0.12);
  color: rgba(255,255,255,0.88);
  border: 1px solid rgba(255,255,255,0.24);
}
.pub-badge--upcoming {
  background: rgba(96,165,250,0.18);
  color: #bfdbfe;
  border: 1px solid rgba(147,197,253,0.32);
}
.pub-badge__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #4ade80;
  flex-shrink: 0;
  animation: livePulse 1.4s ease-in-out infinite;
}
.pub-badge--updated {
  background: rgba(255,255,255,0.08);
  color: rgba(255,255,255,0.7);
}
@keyframes livePulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%       { opacity: 0.35; transform: scale(0.65); }
}
</style>

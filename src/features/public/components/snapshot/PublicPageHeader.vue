<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { gsap } from 'gsap';
import { formatMatchDateTime } from '@/utils/dateTime';
import type { RouteLocationRaw } from 'vue-router';
import type { TournamentSnapshot } from '@/types';

interface Props {
  meta: TournamentSnapshot['meta'];
  /** The tournament status from the public tournament read model (#250). Without it no state badge is shown. */
  status?: string | null;
  /** When entries close (ISO), from the public tournament read model (#292). */
  registrationDeadline?: string | null;
  /** Where "Register" leads; null hides the action row. */
  registerTo?: RouteLocationRaw | null;
  /** The signed-in player already entered: the button reads "View my entry" and leads here instead. */
  myEntryTo?: RouteLocationRaw | null;
  /** The club that runs the tournament (redesign PR 6): its mark and name lead the header. */
  org?: PublicOrg | null;
}

export interface PublicOrg {
  name: string;
  slug: string;
  logoUrl?: string | null;
}

const props = withDefaults(defineProps<Props>(), { status: null, registrationDeadline: null, registerTo: null, myEntryTo: null, org: null });

/** Up to two initials for a club without a logo ("Lakeside Badminton Club" -> "LB"). */
const orgInitials = computed((): string =>
  (props.org?.name ?? '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join(''));

/** "Now", ticking every 30 seconds, so "Updated" and the deadline line stay true while the page is open. */
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval> | null = null;

const deadlineMs = computed((): number | null => {
  if (!props.registrationDeadline) return null;
  const ms = new Date(props.registrationDeadline).getTime();
  return Number.isNaN(ms) ? null : ms;
});
const registrationClosed = computed(() => props.status === 'registration' && deadlineMs.value !== null && deadlineMs.value <= now.value);
const registrationOpen = computed(() => props.status === 'registration' && !registrationClosed.value);

/** The header badge follows the tournament state: Upcoming, Registration open/closed, Live, Completed (#250, #292). */
const stateBadge = computed((): { label: string; tone: 'live' | 'done' | 'upcoming' } | null => {
  switch (props.status) {
    case 'active': return { label: 'Live', tone: 'live' };
    case 'completed': return { label: 'Completed', tone: 'done' };
    case 'cancelled': return { label: 'Cancelled', tone: 'done' };
    case 'registration': return registrationClosed.value ? { label: 'Registration closed', tone: 'done' } : { label: 'Registration open', tone: 'upcoming' };
    case 'draft': return { label: 'Upcoming', tone: 'upcoming' };
    default: return null;
  }
});

const STALE_MS = 5 * 60_000;
/** During a live event a snapshot older than 5 minutes says so (design review item 6). */
const stale = computed(() => props.status === 'active' && now.value - new Date(props.meta.pushedAt).getTime() > STALE_MS);
const updatedLabel = computed(() => {
  const ago = timeAgo(props.meta.pushedAt, now.value);
  return stale.value ? `Updated ${ago}. Scores may be behind.` : `Updated ${ago}`;
});

/** "Entries close Fri 8 Jan, 6:00 PM"; within 48 hours "Entries close in {n} hours" (amber). */
const deadlineLine = computed((): { text: string; soon: boolean } | null => {
  if (!registrationOpen.value || deadlineMs.value === null) return null;
  const left = deadlineMs.value - now.value;
  if (left <= 48 * 3_600_000) {
    const hours = Math.max(1, Math.ceil(left / 3_600_000));
    return { text: `Entries close in ${hours} hour${hours === 1 ? '' : 's'}`, soon: true };
  }
  return { text: `Entries close ${formatMatchDateTime(deadlineMs.value)}`, soon: false };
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

onMounted(() => {
  clock = setInterval(() => { now.value = Date.now(); }, 30_000);
});

onUnmounted(() => {
  ctx?.revert();
  if (clock) clearInterval(clock);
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

function timeAgo(isoDate: string, at: number): string {
  const diff = at - new Date(isoDate).getTime();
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
        <router-link
          v-if="org"
          :to="`/${org.slug}`"
          class="pub-header__eyebrow pub-header__club"
          data-testid="public-club"
        >
          <img
            v-if="org.logoUrl"
            :src="org.logoUrl"
            alt=""
            class="pub-header__club-mark"
          >
          <span
            v-else
            class="pub-header__club-mark pub-header__club-mark--initials"
            aria-hidden="true"
          >{{ orgInitials }}</span>
          <span>{{ org.name }}</span>
        </router-link>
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
          <span
            class="pub-badge pub-badge--updated"
            :class="{ 'pub-badge--stale': stale }"
            data-testid="public-updated-pill"
          >
            <v-icon
              v-if="stale"
              size="12"
              aria-hidden="true"
            >mdi-alert-circle-outline</v-icon>
            {{ updatedLabel }}
          </span>
        </div>
        <!-- Entry action (registration open, #292) -->
        <div
          v-if="registrationOpen && (registerTo || myEntryTo)"
          class="pub-header__actions"
          data-testid="public-register-row"
        >
          <v-btn
            :to="myEntryTo ?? registerTo ?? undefined"
            class="pub-header__register"
            height="48"
            variant="flat"
            data-testid="public-register-button"
          >
            {{ myEntryTo ? 'View my entry' : 'Register' }}
          </v-btn>
          <span
            v-if="deadlineLine && registrationDeadline"
            class="pub-header__deadline"
            :class="{ 'pub-header__deadline--soon': deadlineLine.soon }"
            data-testid="public-deadline"
          >
            <time :datetime="registrationDeadline">{{ deadlineLine.text }}</time>
          </span>
        </div>
        <p
          v-else-if="registrationClosed"
          class="pub-header__closed"
          data-testid="public-registration-closed"
        >
          Registration is closed.
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pub-header {
  background: var(--cm-bg);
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
  background: var(--cm-line);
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
  background: var(--cm-line);
  padding: 4px;
}
.pub-header__eyebrow {
  font-size: 11px;
  font-weight: 700;
  color: var(--cm-ready);
  text-transform: uppercase;
  letter-spacing: 1.5px;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
}
.pub-header__club {
  gap: 8px;
  color: var(--cm-ink);
  text-decoration: none;
  letter-spacing: 0.08em;
}
.pub-header__club:hover,
.pub-header__club:focus-visible {
  text-decoration: underline;
}
.pub-header__club-mark {
  width: 24px;
  height: 24px;
  border-radius: var(--cm-radius-control);
  object-fit: contain;
  background: var(--cm-surface);
  flex-shrink: 0;
}
.pub-header__club-mark--initials {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--cm-line);
  color: var(--cm-primary);
  font-size: var(--cm-text-meta);
  letter-spacing: 0;
}
@media (min-width: 768px) {
  .pub-header__inner {
    max-width: 960px;
    margin-inline: auto;
  }
}
.pub-header__title {
  font-family: var(--cm-font-display);
  font-size: clamp(26px, 7vw, 40px);
  font-weight: 700;
  letter-spacing: 0.2px;
  color: var(--cm-ink);
  margin: 0 0 4px;
  line-height: 1.2;
  word-break: break-word;
}
.pub-header__meta {
  font-size: 12px;
  color: var(--cm-ink);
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
  background: var(--cm-live-tint);
  color: var(--cm-live);
  border: 1px solid var(--cm-live);
}
.pub-badge--done {
  background: var(--cm-line);
  color: var(--cm-ink);
  border: 1px solid var(--cm-line);
}
.pub-badge--upcoming {
  background: var(--cm-primary-tint);
  color: var(--cm-primary);
  border: 1px solid var(--cm-primary);
}
.pub-badge__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cm-live);
  flex-shrink: 0;
  animation: livePulse 1.4s ease-in-out infinite;
}
.pub-badge--updated {
  background: var(--cm-neutral-tint);
  color: var(--cm-muted);
}
.pub-badge--stale {
  color: var(--cm-ready);
  background: var(--cm-ready-tint);
}

/* ── Register row (#292) ─────────────────────── */
.pub-header__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 12px;
}
.pub-header__register {
  background: var(--cm-ready) !important;
  color: var(--cm-bg) !important;
  font-family: var(--cm-font-display);
  font-weight: 600;
  font-size: 18px;
  letter-spacing: 0.02em;
  text-transform: none;
}
.pub-header__register:focus-visible {
  outline: 2px solid var(--cm-ink);
  outline-offset: 2px;
}
.pub-header__deadline {
  font-size: 13px;
  color: var(--cm-ink);
}
.pub-header__deadline--soon {
  color: var(--cm-ready);
  font-weight: 600;
}
.pub-header__closed {
  margin: 12px 0 0;
  font-size: 13px;
  color: var(--cm-ink);
}
@media (max-width: 599px) {
  .pub-header__actions { flex-direction: column; align-items: stretch; }
  .pub-header__register { width: 100%; }
}
@keyframes livePulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%       { opacity: 0.35; transform: scale(0.65); }
}
</style>

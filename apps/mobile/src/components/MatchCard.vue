<script setup lang="ts">
import { computed } from 'vue';
import { IonBadge } from '@ionic/vue';
import type { MyMatch } from '../services/mobileEndpoints';
import { formatWait } from '../logic/wait';
import { STATUS_LABEL } from '../logic/myMatches';

const props = defineProps<{ match: MyMatch; accent?: boolean }>();

const wait = computed(() => (props.match.status === 'scheduled' || props.match.status === 'ready' ? formatWait(props.match.estimatedStartAt, Date.now(), props.match.queuePosition) : null));
const when = computed(() => {
  const iso = props.match.plannedStartAt ?? props.match.estimatedStartAt;
  return iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : null;
});
const headline = computed(() => {
  const m = props.match;
  if (m.status === 'in_progress') return `Live on ${m.courtName ?? 'court'}`;
  if (m.courtName && m.status === 'ready') return `Go to ${m.courtName}`;
  if (m.status === 'completed' || m.status === 'walkover') return m.won === true ? 'Won' : m.won === false ? 'Lost' : 'Final';
  return when.value ? `Planned ${when.value}` : 'Time to be set';
});
</script>

<template>
  <article
    class="match"
    :class="{ 'cm-accent': accent, 'cm-card': !accent }"
  >
    <div class="top">
      <strong class="headline cm-display">{{ headline }}</strong>
      <ion-badge
        v-if="!accent"
        :color="match.status === 'in_progress' ? 'warning' : 'medium'"
      >
        {{ STATUS_LABEL[match.status] }}
      </ion-badge>
    </div>
    <p class="vs">
      vs {{ match.opponentName || 'opponent to be decided' }}
    </p>
    <p class="meta">
      {{ match.categoryName ?? '' }}<template v-if="match.partnerName">
        · with {{ match.partnerName }}
      </template>
      <template v-if="match.tournamentName">
        · {{ match.tournamentName }}
      </template>
    </p>
    <p
      v-if="wait"
      class="wait"
    >
      Starts {{ wait }}
    </p>
    <p
      v-if="match.score"
      class="score cm-display"
    >
      {{ match.score }}
    </p>
    <p
      v-if="match.partnerName && match.checkedIn"
      class="meta"
    >
      {{ match.partnerCheckedIn ? 'You and your partner are checked in' : 'You are checked in. Your partner is not yet.' }}
    </p>
    <slot />
  </article>
</template>

<style scoped>
.match p {
  margin: 4px 0 0;
}
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.headline {
  font-size: 26px;
  font-weight: 800;
}
.vs {
  font-size: 18px;
  font-weight: 600;
}
.meta {
  font-size: 14px;
  opacity: 0.85;
}
.wait {
  font-weight: 700;
}
.score {
  font-size: 22px;
}
</style>

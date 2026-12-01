<script setup lang="ts">
import { onMounted } from 'vue';
import { IonApp, IonRouterOutlet } from '@ionic/vue';
import { App as CapApp, type URLOpenListenerEvent } from '@capacitor/app';
import { useRouter } from 'vue-router';
import { usePlayerStore } from './stores/player';
import { useSessionStore } from './stores/session';
import { routeForPush } from './logic/alerts';
import { parseScannedCode } from './logic/appLink';
import { publicWebOrigin } from './services/config';

const router = useRouter();
const session = useSessionStore();
const player = usePlayerStore();

onMounted(() => {
  // Deep links (https://<app>/l/<code>, /t/<slug>) open the matching screen.
  void CapApp.addListener('appUrlOpen', (event: URLOpenListenerEvent) => {
    const code = parseScannedCode(event.url);
    if (code?.kind === 'app_link') void router.push(`/link/${encodeURIComponent(code.code)}`);
    else if (code?.kind === 'tournament') window.open(`${publicWebOrigin()}/t/${code.slug}`, '_system');
  }).catch(() => undefined);
  // Live scores close in the background and reconnect (with a refetch) in the foreground.
  void CapApp.addListener('appStateChange', ({ isActive }) => {
    if (session.isPlayer) void player.setForeground(isActive);
  }).catch(() => undefined);
  if (session.isPlayer) void player.resumeAlerts((data) => void router.push(routeForPush(data)));
});
</script>

<template>
  <ion-app>
    <ion-router-outlet />
  </ion-app>
</template>

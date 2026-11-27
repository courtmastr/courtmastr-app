import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { IonicVue } from '@ionic/vue';
import App from './App.vue';
import { router } from './router';
import { useSessionStore } from './stores/session';

import '@ionic/vue/css/core.css';
import '@ionic/vue/css/normalize.css';
import '@ionic/vue/css/structure.css';
import '@ionic/vue/css/typography.css';
import '@ionic/vue/css/padding.css';
import '@ionic/vue/css/flex-utils.css';
import '@ionic/vue/css/display.css';
import '@ionic/vue/css/palettes/dark.always.css';
import './theme/app.css';

const app = createApp(App).use(IonicVue, { mode: 'md' }).use(createPinia());

const bootstrap = async (): Promise<void> => {
  await useSessionStore().init();
  app.use(router);
  await router.isReady();
  app.mount('#app');
};

void bootstrap();

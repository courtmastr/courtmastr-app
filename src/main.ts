// Main Entry Point
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { initializeFirebase } from './services/firebase';
import { setupServiceWorkerRegistration } from './services/serviceWorkerRegistration';

// CRITICAL: Initialize Firebase before importing stores to ensure db is defined
initializeFirebase();

// Import the rest after Firebase is initialized
import App from './App.vue';
import router from './router';
import vuetify from './plugins/vuetify';
import { useAuthStore } from './stores/auth';
import { useNotificationStore } from './stores/notifications';
import { setApiToaster } from '@/services/api';
import { installI18n } from './i18n';
import { logger } from '@/utils/logger';
import './style.scss'; // Import global styles

// Unregister service workers in development
if (import.meta.env.DEV && 'serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((registrations) => {
    for (const registration of registrations) {
      registration.unregister();
      logger.debug('ServiceWorker unregistered in dev mode');
    }
  });
}

// Create app
const app = createApp(App);

// Install plugins
const pinia = createPinia();
app.use(pinia);

// API failures surface as toasts (problem+json detail), see src/services/api.ts.
const notificationStore = useNotificationStore();
setApiToaster((type, message) => notificationStore.showToast(type, message));
app.use(router);
app.use(vuetify);
installI18n(app);

// Mount immediately — App.vue loading overlay handles the auth-pending state
const authStore = useAuthStore();
app.mount('#app');
authStore.initAuth();

if (import.meta.env.PROD) {
  setupServiceWorkerRegistration();
}

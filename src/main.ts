// Main Entry Point
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { setupServiceWorkerRegistration } from './services/serviceWorkerRegistration';
import App from './App.vue';
import router from './router';
import vuetify from './plugins/vuetify';
import { useAuthStore } from './stores/auth';
import { useNotificationStore } from './stores/notifications';
import { setApiToaster } from '@/services/api';
import { installClientErrorReporting } from '@/services/clientErrors';
import { installI18n } from './i18n';
import { logger } from '@/utils/logger';
import { installComboboxWrapperFix } from './plugins/comboboxWrappers';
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

// Uncaught errors go through the structured logger; production builds also report error entries to the API (E10).
app.config.errorHandler = (err, _instance, info) => {
  logger.error('Unhandled component error', { info }, err);
};
window.addEventListener('unhandledrejection', (event) => {
  logger.error('Unhandled promise rejection', event.reason);
});
window.addEventListener('error', (event) => {
  logger.error('Uncaught error', event.error ?? event.message);
});
if (import.meta.env.PROD) {
  installClientErrorReporting(() => {
    const matched = router.currentRoute.value.matched;
    return matched[matched.length - 1]?.path;
  });
}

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
// Vuetify repeats role=combobox, unnamed, on each select's wrapper; keep only the named input (#303).
installComboboxWrapperFix();
authStore.initAuth();

if (import.meta.env.PROD) {
  setupServiceWorkerRegistration();
}

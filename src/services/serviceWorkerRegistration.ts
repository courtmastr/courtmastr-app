import { logger } from '@/utils/logger';
import { clearServiceWorkerControllerRecoveryGuard } from '@/utils/staleCacheRecovery';
import { markAppUpdateReady } from '@/composables/useAppUpdate';

const SERVICE_WORKER_URL = '/sw.js';

export const setupServiceWorkerRegistration = (): void => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }

  const hadControllerAtStartup = Boolean(navigator.serviceWorker.controller);

  void (async () => {
    try {
      const registration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
        scope: '/',
        updateViaCache: 'none',
      });

      const updateRegistration = async (): Promise<void> => {
        try {
          await registration.update();
        } catch (error) {
          logger.warn('Service worker update check failed', error);
        }
      };

      await updateRegistration();

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void updateRegistration();
        }
      });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadControllerAtStartup) {
          return;
        }

        // Spec 06 6d: never reload by itself (a scorer may have unsent points); offer "New version, reload".
        logger.info('Service worker controller changed; offering a reload');
        markAppUpdateReady();
      });

      void navigator.serviceWorker.ready
        .then(() => {
          clearServiceWorkerControllerRecoveryGuard();
        })
        .catch((error) => {
          logger.warn('Service worker readiness check failed', error);
        });
    } catch (error) {
      logger.error('Service worker registration failed', error);
    }
  })();
};

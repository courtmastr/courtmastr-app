// Push notifications (APNs / FCM through SNS mobile push on the API side). Permission is asked after the player's
// first registration with a reason, never on first launch. Every tap opens the exact screen of the push.
import { Capacitor } from '@capacitor/core';
import { PushNotifications, type ActionPerformed, type Token } from '@capacitor/push-notifications';

export interface PushHandlers {
  readonly onToken: (token: string) => void;
  readonly onOpen: (data: Record<string, unknown> | undefined) => void;
  readonly onForeground?: (title: string, body: string, data: Record<string, unknown> | undefined) => void;
}

export const pushSupported = (): boolean => Capacitor.isNativePlatform();

let listening = false;

/** Asks for permission (once) and registers with APNs / FCM. Returns false when the person declined. */
export const enablePush = async (handlers: PushHandlers): Promise<boolean> => {
  if (!pushSupported()) return false;
  let status = await PushNotifications.checkPermissions();
  if (status.receive === 'prompt' || status.receive === 'prompt-with-rationale') status = await PushNotifications.requestPermissions();
  if (status.receive !== 'granted') return false;
  if (!listening) {
    listening = true;
    await PushNotifications.addListener('registration', (token: Token) => handlers.onToken(token.value));
    await PushNotifications.addListener('registrationError', (err) => console.error('Push registration failed:', err));
    await PushNotifications.addListener('pushNotificationActionPerformed', (action: ActionPerformed) =>
      handlers.onOpen(action.notification.data as Record<string, unknown> | undefined),
    );
    await PushNotifications.addListener('pushNotificationReceived', (n) =>
      handlers.onForeground?.(n.title ?? '', n.body ?? '', n.data as Record<string, unknown> | undefined),
    );
  }
  await PushNotifications.register();
  return true;
};

/** Current permission without prompting. */
export const pushPermission = async (): Promise<'granted' | 'denied' | 'prompt' | 'unsupported'> => {
  if (!pushSupported()) return 'unsupported';
  const { receive } = await PushNotifications.checkPermissions();
  return receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'prompt';
};

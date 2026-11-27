// User feedback (CP-005) and confirmations (CP-001: no native confirm/alert) through Ionic controllers.
import { alertController, toastController } from '@ionic/vue';

export const toast = async (message: string, tone: 'success' | 'warning' | 'danger' | 'medium' = 'medium', durationMs = 2500): Promise<void> => {
  const t = await toastController.create({ message, color: tone, duration: durationMs, position: 'top', cssClass: 'cm-toast' });
  await t.present();
};

/** A two-button confirm dialog. Resolves true on the confirm button. */
export const confirm = async (header: string, message: string, confirmText = 'Confirm', cancelText = 'Cancel'): Promise<boolean> => {
  const alert = await alertController.create({
    header,
    message,
    buttons: [
      { text: cancelText, role: 'cancel' },
      { text: confirmText, role: 'confirm' },
    ],
  });
  await alert.present();
  const { role } = await alert.onDidDismiss();
  return role === 'confirm';
};

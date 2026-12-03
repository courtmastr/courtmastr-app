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

/** A confirm that only passes when the person types `word` (for steps that cannot be undone). */
export const confirmTyped = async (header: string, message: string, word: string, confirmText: string): Promise<boolean> => {
  const alert = await alertController.create({
    header,
    message,
    inputs: [{ name: 'typed', type: 'text', placeholder: `Type ${word}`, attributes: { autocapitalize: 'characters', autocomplete: 'off' } }],
    buttons: [
      { text: 'Cancel', role: 'cancel' },
      { text: confirmText, role: 'confirm', cssClass: 'cm-danger' },
    ],
  });
  await alert.present();
  const { role, data } = await alert.onDidDismiss<{ values?: { typed?: string } }>();
  return role === 'confirm' && (data?.values?.typed ?? '').trim().toUpperCase() === word;
};

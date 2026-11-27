// QR scanning with the device camera (court QR for scorers, venue QR for self check-in, tournament QR for guests).
// Outside the native shell there is no scanner; the screens offer a typed code instead.
import { Capacitor } from '@capacitor/core';
import { BarcodeFormat, BarcodeScanner } from '@capacitor-mlkit/barcode-scanning';

export const canScan = (): boolean => Capacitor.isNativePlatform();

/** Opens the camera and returns the first QR code's text, or null when cancelled or denied. */
export const scanQr = async (): Promise<string | null> => {
  if (!canScan()) return null;
  try {
    const { camera } = await BarcodeScanner.requestPermissions();
    if (camera !== 'granted' && camera !== 'limited') return null;
    const { barcodes } = await BarcodeScanner.scan({ formats: [BarcodeFormat.QrCode] });
    return barcodes[0]?.rawValue ?? null;
  } catch (err) {
    console.error('QR scan failed:', err);
    throw err;
  }
};

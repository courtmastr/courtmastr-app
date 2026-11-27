// Thin wrappers over the Capacitor plugins. Each one is a no-op (or a browser fallback) outside the native shell,
// so the app also runs in a desktop browser for development and tests.
import { Capacitor } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { KeepAwake } from '@capacitor-community/keep-awake';
import { Preferences } from '@capacitor/preferences';

const native = (): boolean => Capacitor.isNativePlatform();

const warn = (what: string, err: unknown): void => {
  console.warn(`[native] ${what} failed:`, err);
};

/** A short tick on every point. */
export const tick = async (): Promise<void> => {
  if (!native()) return;
  try {
    await Haptics.impact({ style: ImpactStyle.Light });
  } catch (err) {
    warn('haptics', err);
  }
};

/** A stronger buzz for game point and errors. */
export const buzz = async (kind: 'success' | 'warning' | 'error' = 'warning'): Promise<void> => {
  if (!native()) return;
  const type = kind === 'success' ? NotificationType.Success : kind === 'error' ? NotificationType.Error : NotificationType.Warning;
  try {
    await Haptics.notification({ type });
  } catch (err) {
    warn('haptics', err);
  }
};

/** Keeps the screen on while the score pad is open. */
export const keepAwake = async (on: boolean): Promise<void> => {
  try {
    if (native()) {
      await (on ? KeepAwake.keepAwake() : KeepAwake.allowSleep());
      return;
    }
    await webWakeLock(on);
  } catch (err) {
    warn('keep awake', err);
  }
};

interface WakeLockSentinelLike {
  release(): Promise<void>;
}
let wakeLock: WakeLockSentinelLike | null = null;

const webWakeLock = async (on: boolean): Promise<void> => {
  const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } };
  if (!nav.wakeLock) return;
  if (on && !wakeLock) wakeLock = await nav.wakeLock.request('screen');
  if (!on && wakeLock) {
    await wakeLock.release();
    wakeLock = null;
  }
};

/** Small key-value storage on the device (Keychain/SharedPreferences-backed Preferences; localStorage on web). */
export const store = {
  async get<T>(key: string): Promise<T | null> {
    const { value } = await Preferences.get({ key });
    if (value === null) return null;
    try {
      return JSON.parse(value) as T;
    } catch (err) {
      warn(`read ${key}`, err);
      return null;
    }
  },
  async set(key: string, value: unknown): Promise<void> {
    await Preferences.set({ key, value: JSON.stringify(value) });
  },
  async remove(key: string): Promise<void> {
    await Preferences.remove({ key });
  },
};

/** A stable id for this install, used as the device registry key. */
export const installId = async (): Promise<string> => {
  const existing = await store.get<string>('courtmastr.installId');
  if (existing) return existing;
  const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  await store.set('courtmastr.installId', id);
  return id;
};

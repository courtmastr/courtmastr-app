// Build-time settings of the mobile app. A native build has no page origin to proxy through, so it needs
// VITE_API_BASE_URL and VITE_WS_URL; the browser dev server proxies `/v1`, `/__dev` and `/ws` like the web app.
import { Capacitor } from '@capacitor/core';

const trimSlash = (value: string): string => value.replace(/\/$/, '');

const pageOrigin = (): string =>
  typeof window !== 'undefined' && window.location?.origin && /^https?:/.test(window.location.origin) ? window.location.origin : 'http://localhost';

/** Absolute base URL of the versioned API (openapi-fetch needs an absolute URL). */
export const apiBaseUrl = (): string => {
  const configured = import.meta.env.VITE_API_BASE_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) return trimSlash(configured);
  return `${pageOrigin()}${trimSlash(configured || '/v1')}`;
};

/** WebSocket URL of the realtime API. */
export const wsUrl = (): string => {
  const configured = import.meta.env.VITE_WS_URL?.trim();
  if (configured) return configured;
  return `${pageOrigin().replace(/^http/, 'ws')}/ws`;
};

/** Web origin that serves /t/:slug, for "open on the web" links and deep links. */
export const publicWebOrigin = (): string => trimSlash(import.meta.env.VITE_PUBLIC_WEB_ORIGIN?.trim() || pageOrigin());

/** Sent as X-CourtMastr-Client so the API can answer 426 to outdated app builds. */
export const CLIENT_VERSION: string = import.meta.env.VITE_APP_VERSION || 'mobile-0.0.0-dev';

/** iOS development builds register against the APNs sandbox (set VITE_APNS_SANDBOX=1 for Xcode debug builds). */
export const APNS_SANDBOX: boolean = import.meta.env.VITE_APNS_SANDBOX === '1';

/** True inside the iOS or Android shell, false in a browser. */
export const isNativeApp = (): boolean => Capacitor.isNativePlatform();

export const platform = (): 'ios' | 'android' | 'web' => {
  const p = Capacitor.getPlatform();
  return p === 'ios' || p === 'android' ? p : 'web';
};

// Turns a scanned QR code or an opened link into something the app can act on. Signed links
// (https://<app>/l/<code>, code = cml1.<payload>.<sig>) are resolved by the API (POST /public/app-link-resolutions);
// plain tournament links carry the public slug.
export type ScannedCode =
  | { readonly kind: 'app_link'; readonly code: string }
  | { readonly kind: 'tournament'; readonly slug: string }
  | null;

const CODE = /^cml1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const isAppLinkCode = (value: string): boolean => value.length >= 16 && value.length <= 512 && CODE.test(value);

export const parseScannedCode = (raw: string): ScannedCode => {
  const text = raw.trim();
  if (!text) return null;
  if (isAppLinkCode(text)) return { kind: 'app_link', code: text };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'courtmastr:') return null;
  const parts = (url.protocol === 'courtmastr:' ? `${url.host}${url.pathname}` : url.pathname).split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0] === 'l' && parts[1] && isAppLinkCode(parts[1])) return { kind: 'app_link', code: parts[1] };
  if (parts[0] === 't' && parts[1] && SLUG.test(parts[1])) return { kind: 'tournament', slug: parts[1] };
  return null;
};

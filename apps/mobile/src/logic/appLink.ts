// Turns a scanned QR code or an opened link into something the app can act on. Signed links carry an opaque
// token the API resolves (GET /public/app-links/{token}); plain tournament links carry the public slug.
export type ScannedCode =
  | { readonly kind: 'app_link'; readonly token: string }
  | { readonly kind: 'tournament'; readonly slug: string }
  | null;

const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const parseScannedCode = (raw: string): ScannedCode => {
  const text = raw.trim();
  if (!text) return null;
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    url = null;
  }
  if (!url) {
    // A bare token typed or scanned from a printed card.
    return TOKEN.test(text) ? { kind: 'app_link', token: text } : null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'courtmastr:') return null;
  const parts = (url.protocol === 'courtmastr:' ? `${url.host}${url.pathname}` : url.pathname).split('/').filter(Boolean);
  if (parts[0] === 'a' && parts[1] && TOKEN.test(parts[1])) return { kind: 'app_link', token: parts[1] };
  const linkParam = url.searchParams.get('link');
  if (linkParam && TOKEN.test(linkParam)) return { kind: 'app_link', token: linkParam };
  if (parts[0] === 't' && parts[1] && SLUG.test(parts[1])) return { kind: 'tournament', slug: parts[1] };
  return null;
};

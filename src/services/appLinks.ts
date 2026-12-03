// QR app links (court scorer stickers and the venue check-in poster). The API signs each code; nothing is stored.
// The QR holds `<web>/l/<code>`: the mobile app reads it with its scanner, and a phone camera opens the web
// /l/:code page, which resolves the code and offers "Open in app" (courtmastr://l/<code>) or the web next step.
import { api, call, type Schema } from '@/services/api';

export type AppLink = Schema<'AppLink'>;
export type PublicAppLink = Schema<'PublicAppLink'>;

/** Venue check-in codes work at most 72 hours, court scorer links at most 168 (api/openapi.yaml AppLinkCreate). */
export const VENUE_MAX_HOURS = 72;
export const COURT_MAX_HOURS = 168;

export const createVenueCheckInCode = (tournamentId: string, validHours: number): Promise<AppLink> =>
  call(api.POST('/tournaments/{tournamentId}/venue-check-in-codes', {
    params: { path: { tournamentId } },
    body: { validHours: Math.min(Math.max(1, Math.round(validHours)), VENUE_MAX_HOURS) },
  }));

export const createCourtScorerLink = (tournamentId: string, courtId: string, validHours: number): Promise<AppLink> =>
  call(api.POST('/tournaments/{tournamentId}/courts/{courtId}/scorer-links', {
    params: { path: { tournamentId, courtId } },
    body: { validHours: Math.min(Math.max(1, Math.round(validHours)), COURT_MAX_HOURS) },
  }));

/** Resolves a code for the /l/:code page. Quiet: the page shows its own message for a bad or expired code. */
export const resolveAppLink = (code: string): Promise<PublicAppLink> =>
  call(api.POST('/public/app-link-resolutions', { body: { code } }), { toast: false });

/** Same shape the API signs (cml1.<payload>.<signature>), checked before any request. */
export const isAppLinkCode = (value: string): boolean =>
  value.length >= 16 && value.length <= 512 && /^cml1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);

/** The mobile app's URL scheme (apps/mobile Info.plist and AndroidManifest). */
export const openInAppUrl = (code: string): string => `courtmastr://l/${code}`;

export interface QrSheetItem {
  readonly title: string;
  readonly subtitle: string;
  readonly qrDataUrl: string;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);

/** A print-ready page: one QR per card, page breaks between cards, nothing else on the sheet. */
export const qrSheetHtml = (heading: string, items: readonly QrSheetItem[]): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(heading)}</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; color: #111; }
  .card { page-break-after: always; break-after: page; text-align: center; padding: 48px 24px; }
  .card:last-child { page-break-after: auto; break-after: auto; }
  h1 { font-size: 40px; margin: 0 0 8px; }
  p { font-size: 18px; margin: 0 0 24px; color: #444; }
  img { width: 70vmin; max-width: 420px; height: auto; image-rendering: pixelated; }
  .hint { font-size: 16px; margin-top: 24px; }
</style></head><body>
${items.map((item) => `<section class="card"><h1>${escapeHtml(item.title)}</h1><p>${escapeHtml(item.subtitle)}</p><img src="${escapeHtml(item.qrDataUrl)}" alt="QR code for ${escapeHtml(item.title)}"><p class="hint">Scan with the CourtMastr app or your phone camera.</p></section>`).join('\n')}
</body></html>`;

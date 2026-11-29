// Embeddable pages (issue #231): partner sites may frame the bracket, schedule and live-score embeds
// (/tournaments/:id/bracket|schedule|live?embed=true). CloudFront sends a relaxed frame-ancestors for those paths
// only (infra cdn module, embed_paths); every other page, the whole authenticated app included, refuses framing.
// A client-side navigation keeps the embed document's relaxed headers, so inside a frame the router opens embed
// locations only.
import type { LocationQuery, RouteLocationNormalized } from 'vue-router';

/** Route names that render a bare embed when the query has embed=true (public-live-scores redirects to schedule). */
export const EMBEDDABLE_ROUTE_NAMES: ReadonlySet<string> = new Set(['public-bracket', 'public-schedule', 'public-live-scores']);

const first = (value: LocationQuery[string] | undefined): string | null => (Array.isArray(value) ? (value[0] ?? null) : (value ?? null));

export const isEmbedLocation = (to: Pick<RouteLocationNormalized, 'name' | 'query'>): boolean =>
  typeof to.name === 'string' && EMBEDDABLE_ROUTE_NAMES.has(to.name) && first(to.query.embed) === 'true';

/** True inside an iframe (window.top is readable even when the parent is cross-origin). */
export const isFramed = (win: { readonly self: object; readonly top: object | null } = window): boolean => win.self !== win.top;

/** Inside a frame only embed locations open; elsewhere every location does. */
export const mayOpenLocation = (to: Pick<RouteLocationNormalized, 'name' | 'query'>, framed: boolean): boolean =>
  !framed || isEmbedLocation(to);

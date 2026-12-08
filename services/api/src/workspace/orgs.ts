// Organizations (E5): the ORG#o/PROFILE item holds the profile, branding, sponsors and suspension (DDB section 1).
// The OSLUG#slug claim is a server-only conditional put in the transaction that owns it (SEC-10): create claims it,
// a slug change claims the new one and releases the old one in one transaction. `adminCount` stays server-internal.
import type { Schema } from '@courtmastr/api-types';
import type { RequestContext } from '../context';
import { keys } from '../data/keys';
import type { TournamentSponsorRecord } from '../data/repositories/tournaments';
import type { Transaction } from '../data/transaction';
import { errors } from '../http/problem';
import type { ApiResponse } from '../http/types';
import { orgEntitlementsToApi } from '../realtime/entitlements';
import { sponsorToApi } from '../serializers';
import { mutateItem, withoutKeys } from './common';

interface ImageRef {
  readonly url: string;
  readonly storagePath: string;
  readonly uploadedAt: string;
}

export interface OrgProfileRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly contactEmail?: string | null;
  readonly timezone?: string | null;
  readonly about?: string | null;
  readonly website?: string | null;
  readonly city?: string | null;
  readonly foundedYear?: number | null;
  readonly socialLinks?: Schema<'SocialLinks'> | null;
  readonly logo?: ImageRef | null;
  readonly banner?: ImageRef | null;
  readonly sponsors?: TournamentSponsorRecord[];
  readonly suspended?: boolean;
  readonly suspendedAt?: string;
  readonly suspendedBy?: string;
  readonly suspensionReason?: string;
  /** Paid features (spec 01). Platform admins write it. */
  readonly entitlements?: { readonly liveScores?: boolean; readonly freeDisplayLimit?: number; readonly partnerApi?: boolean };
  readonly adminCount?: number;
  readonly createdBy?: string;
  readonly ver: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const ORG_UPDATE_FIELDS = ['name', 'contactEmail', 'timezone', 'about', 'website', 'city', 'foundedYear', 'socialLinks'] as const;
export const MAX_ORG_SPONSORS = 50;

export const orgNotFound = (): Error => errors.notFound('ORG_NOT_FOUND', 'Organization not found.');
export const slugTaken = (): Error => errors.conflict('SLUG_TAKEN', 'The org slug is taken.');

export const getOrgProfile = async (ctx: RequestContext, orgId: string): Promise<OrgProfileRecord | null> => {
  const item = await ctx.deps.table.get(keys.org(orgId), { consistent: true });
  return item ? (withoutKeys(item) as unknown as OrgProfileRecord) : null;
};

export const requireOrgProfile = async (ctx: RequestContext, orgId: string): Promise<OrgProfileRecord> => {
  const org = await getOrgProfile(ctx, orgId);
  if (!org) throw orgNotFound();
  return org;
};

export const orgSponsorsOf = (org: OrgProfileRecord): TournamentSponsorRecord[] => [...(org.sponsors ?? [])].sort((a, b) => a.displayOrder - b.displayOrder);

/** The staff view (Organization): adminCount and the stored image paths stay internal. */
export const orgToApi = (org: OrgProfileRecord): Schema<'Organization'> => {
  const view: Record<string, unknown> = {
    id: org.id,
    name: org.name,
    slug: org.slug,
    logoUrl: org.logo?.url ?? null,
    bannerUrl: org.banner?.url ?? null,
    contactEmail: org.contactEmail ?? null,
    timezone: org.timezone ?? null,
    about: org.about ?? null,
    website: org.website ?? null,
    city: org.city ?? null,
    foundedYear: org.foundedYear ?? null,
    socialLinks: org.socialLinks ?? null,
    sponsors: orgSponsorsOf(org).map(sponsorToApi),
    suspended: org.suspended === true,
    ...(org.suspendedAt ? { suspendedAt: org.suspendedAt } : {}),
    ...(org.suspendedBy ? { suspendedBy: org.suspendedBy } : {}),
    entitlements: orgEntitlementsToApi(org),
    version: org.ver,
    createdAt: org.createdAt,
    updatedAt: org.updatedAt,
  };
  return view as Schema<'Organization'>;
};

/** Versioned read-modify-write of the org PROFILE (If-Match, retry); `decorate` adds the audit and claim items. */
export const mutateOrg = async (
  ctx: RequestContext,
  orgId: string,
  build: (current: OrgProfileRecord) => {
    changes: Record<string, unknown>;
    decorate?: (tx: Transaction, next: OrgProfileRecord) => void;
    respond: (next: OrgProfileRecord) => ApiResponse;
  },
): Promise<{ next: OrgProfileRecord; response: ApiResponse }> =>
  mutateItem<OrgProfileRecord>(ctx, { key: keys.org(orgId), load: () => getOrgProfile(ctx, orgId), notFound: orgNotFound, build });

/** Offset-cursor page of an in-memory list (bounded lists: org tournaments, org players). */
export const offsetPage = <T>(items: readonly T[], cursor: string | undefined, limit: number): { items: T[]; nextCursor: string | null } => {
  let offset = 0;
  if (cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
      if (typeof parsed.o !== 'number' || !Number.isInteger(parsed.o) || parsed.o < 0) throw new Error('bad offset');
      offset = parsed.o;
    } catch {
      throw errors.badRequest('INVALID_CURSOR', 'The cursor is not valid for this list.', [{ pointer: 'cursor', code: 'invalid' }]);
    }
  }
  const page = items.slice(offset, offset + limit);
  return { items: page, nextCursor: offset + limit < items.length ? Buffer.from(JSON.stringify({ o: offset + limit })).toString('base64url') : null };
};

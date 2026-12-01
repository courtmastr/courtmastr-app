// Organizations Store — org profile, branding, sponsors, members and org context (ADR-001 E5 org routes).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey, type Schema } from '@/services/api';
import {
  mapOrganization,
  mapOrgMember,
  mapPublicOrganization,
  mapPublicTournamentSummary,
  mapTournament,
} from '@/services/apiMappers';
import { uploadFile } from '@/services/uploads';
import type { Organization, OrganizationMember, OrgMemberRole, OrgSponsor, Tournament } from '@/types';
import { useAuthStore } from '@/stores/auth';
import { logger } from '@/utils/logger';

type OrganizationUpdate = Schema<'OrganizationUpdate'>;

/** Profile fields PATCH /orgs/{id} accepts. Branding images and sponsors have their own routes. */
const PROFILE_FIELDS = ['name', 'contactEmail', 'timezone', 'about', 'website', 'city', 'foundedYear', 'socialLinks'] as const;

const toOrganizationUpdate = (updates: Partial<Organization>): OrganizationUpdate => {
  const body: Record<string, unknown> = {};
  for (const field of PROFILE_FIELDS) {
    if (updates[field] !== undefined) body[field] = updates[field];
  }
  return body as OrganizationUpdate;
};

export const useOrganizationsStore = defineStore('organizations', () => {
  const myOrgs = ref<Organization[]>([]);
  const currentOrg = ref<Organization | null>(null);
  const orgTournaments = ref<Tournament[]>([]);
  const currentOrgMembers = ref<OrganizationMember[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  const remember = (org: Organization): Organization => {
    if (currentOrg.value?.id === org.id || !currentOrg.value) currentOrg.value = org;
    const index = myOrgs.value.findIndex((o) => o.id === org.id);
    if (index !== -1) myOrgs.value.splice(index, 1, org);
    return org;
  };

  /** The orgs the user belongs to, from the memberships in GET /me. */
  const fetchMyOrgs = async (): Promise<void> => {
    const authStore = useAuthStore();
    if (!authStore.currentUser) return;
    loading.value = true;
    try {
      const memberships = authStore.orgMemberships;
      const orgs = await Promise.all(
        memberships.map((m) =>
          call(api.GET('/orgs/{orgId}', { params: { path: { orgId: m.orgId } } }), { toast: false }).catch((err: unknown) => {
            logger.warn(`Could not load org ${m.orgId}`, err);
            return null;
          }),
        ),
      );
      myOrgs.value = orgs.filter((o): o is Schema<'Organization'> => o !== null).map(mapOrganization);
    } catch (err) {
      logger.error('Error fetching orgs:', err);
      error.value = 'Failed to fetch organizations';
    } finally {
      loading.value = false;
    }
  };

  const fetchOrgById = async (orgId: string): Promise<Organization | null> => {
    const org = mapOrganization(await call(api.GET('/orgs/{orgId}', { params: { path: { orgId } } }), { toast: 'Failed to load organization' }));
    currentOrg.value = org;
    return org;
  };

  /** Public org page: the public projection by slug (no members, contact email or id). Null when not found. */
  const fetchOrgBySlug = async (slug: string): Promise<Organization | null> => {
    try {
      const org = mapPublicOrganization(
        await call(api.GET('/public/orgs/{orgSlug}', { params: { path: { orgSlug: slug } } }), { toast: false, quietStatuses: [404] }),
      );
      currentOrg.value = org;
      return org;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  };

  /** Platform admins create orgs; the creator (or `initialAdminUserId`) becomes the first org admin. */
  const createOrg = async (data: Pick<Organization, 'name' | 'slug'> & { contactEmail?: string; timezone?: string }): Promise<string> => {
    const org = await call(
      api.POST('/orgs', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: data.name, slug: data.slug, contactEmail: data.contactEmail || undefined, timezone: data.timezone || undefined },
      }),
      { toast: 'Failed to create organization' },
    );
    return org.id;
  };

  const updateOrg = async (orgId: string, updates: Partial<Organization>): Promise<void> => {
    const body = toOrganizationUpdate(updates);
    if (Object.keys(body).length === 0) return;
    const org = await call(api.PATCH('/orgs/{orgId}', { params: { path: { orgId } }, body }), { toast: 'Failed to update organization' });
    remember(mapOrganization(org));
  };

  const setBrandingImage = async (orgId: string, kind: 'logo' | 'banner', file: File | null): Promise<Organization> => {
    const uploadId = file ? (await uploadFile(file, { purpose: kind === 'logo' ? 'org_logo' : 'org_banner', orgId })).uploadId : null;
    const body: Schema<'BrandingUpdate'> = kind === 'logo' ? { logoUploadId: uploadId } : { bannerUploadId: uploadId };
    const org = await call(api.PUT('/orgs/{orgId}/branding', { params: { path: { orgId } }, body }), { toast: `Failed to update ${kind}` });
    return remember(mapOrganization(org));
  };

  const setOrgLogo = (orgId: string, file: File | null): Promise<Organization> => setBrandingImage(orgId, 'logo', file);
  const setOrgBanner = (orgId: string, file: File | null): Promise<Organization> => setBrandingImage(orgId, 'banner', file);

  /** The user's working org (PATCH /me activeOrgId). */
  const setActiveOrg = async (orgId: string | null): Promise<void> => {
    const authStore = useAuthStore();
    if (!authStore.currentUser) return;
    await authStore.updateMyProfile({ activeOrgId: orgId });
  };

  const fetchOrgTournaments = async (orgId: string): Promise<void> => {
    const items = await collectPages((cursor) =>
      call(api.GET('/orgs/{orgId}/tournaments', { params: { path: { orgId }, query: { cursor, limit: 100 } } }), {
        toast: 'Failed to load org tournaments',
      }),
    );
    orgTournaments.value = items.map(mapTournament).sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  };

  /** Public org page tournaments, from the public read model. */
  const fetchPublicOrgTournaments = async (orgSlug: string): Promise<void> => {
    const page = await call(api.GET('/public/orgs/{orgSlug}/tournaments', { params: { path: { orgSlug } } }), {
      toast: false,
      quietStatuses: [404],
    }).catch((err: unknown) => {
      if ((err as { status?: number }).status === 404) return { items: [], nextCursor: null };
      throw err;
    });
    orgTournaments.value = page.items.map(mapPublicTournamentSummary).sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  };

  const fetchOrgMembers = async (orgId: string): Promise<OrganizationMember[]> => {
    const items = await collectPages((cursor) =>
      call(api.GET('/orgs/{orgId}/members', { params: { path: { orgId }, query: { cursor, limit: 100 } } }), {
        toast: 'Failed to load org members',
      }),
    );
    return items.map(mapOrgMember);
  };

  const addOrgSponsor = async (orgId: string, sponsorData: { name: string; website?: string }, logoFile: File): Promise<void> => {
    const { uploadId } = await uploadFile(logoFile, { purpose: 'org_sponsor_logo', orgId });
    await call(
      api.POST('/orgs/{orgId}/sponsors', {
        params: { path: { orgId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: sponsorData.name, website: sponsorData.website || undefined, logoUploadId: uploadId },
      }),
      { toast: 'Failed to add sponsor' },
    );
    await fetchOrgById(orgId);
  };

  const removeOrgSponsor = async (orgId: string, sponsorId: string): Promise<void> => {
    await call(api.DELETE('/orgs/{orgId}/sponsors/{sponsorId}', { params: { path: { orgId, sponsorId } } }), { toast: 'Failed to remove sponsor' });
    if (currentOrg.value?.id === orgId) {
      currentOrg.value = { ...currentOrg.value, sponsors: (currentOrg.value.sponsors ?? []).filter((s) => s.id !== sponsorId) };
    }
  };

  const reorderOrgSponsors = async (orgId: string, sponsors: OrgSponsor[]): Promise<void> => {
    const ordered = await call(
      api.PUT('/orgs/{orgId}/sponsors/order', { params: { path: { orgId } }, body: { sponsorIds: sponsors.map((s) => s.id) } }),
      { toast: 'Failed to reorder sponsors' },
    );
    if (currentOrg.value?.id === orgId) {
      currentOrg.value = { ...currentOrg.value, sponsors: ordered.map((s) => ({ ...s, logoPath: s.logoPath ?? '' })) };
    }
  };

  /** Adds an existing user by id or email. */
  /** 'invited' when the email has no account yet: the server stored a pending invite (spec 06 4.1). */
  const addOrgMember = async (orgId: string, member: string, role: OrgMemberRole | string): Promise<'added' | 'invited'> => {
    const memberRole: OrgMemberRole = role === 'admin' ? 'admin' : 'organizer';
    const body: Schema<'OrgMemberAdd'> = member.includes('@') ? { email: member, role: memberRole } : { userId: member, role: memberRole };
    const result = await call(
      api.POST('/orgs/{orgId}/members', { params: { path: { orgId }, header: { 'Idempotency-Key': newIdempotencyKey() } }, body }),
      { toast: 'Failed to add member' },
    );
    return 'status' in result && result.status === 'pending' ? 'invited' : 'added';
  };

  /** Live pending invites; the server lists them on the first page, to org and platform admins only. */
  const fetchOrgInvites = async (orgId: string): Promise<Schema<'OrgMemberInvite'>[]> => {
    const page = await call(api.GET('/orgs/{orgId}/members', { params: { path: { orgId }, query: { limit: 1 } } }), {
      toast: 'Failed to load pending invites',
    });
    return page.pendingInvites ?? [];
  };

  const removeOrgInvite = async (orgId: string, inviteId: string): Promise<void> => {
    await call(api.DELETE('/orgs/{orgId}/member-invites/{inviteId}', { params: { path: { orgId, inviteId } } }), {
      toast: 'Failed to remove invite',
    });
  };

  const removeOrgMember = async (orgId: string, userId: string): Promise<void> => {
    await call(api.DELETE('/orgs/{orgId}/members/{userId}', { params: { path: { orgId, userId } } }), { toast: 'Failed to remove member' });
  };

  return {
    myOrgs,
    currentOrg,
    orgTournaments,
    currentOrgMembers,
    loading,
    error,
    fetchMyOrgs,
    fetchOrgById,
    fetchOrgBySlug,
    createOrg,
    updateOrg,
    setOrgLogo,
    setOrgBanner,
    setActiveOrg,
    fetchOrgTournaments,
    fetchPublicOrgTournaments,
    fetchOrgMembers,
    addOrgMember,
    removeOrgMember,
    fetchOrgInvites,
    removeOrgInvite,
    addOrgSponsor,
    removeOrgSponsor,
    reorderOrgSponsors,
  };
});

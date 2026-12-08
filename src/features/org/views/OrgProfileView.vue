<script setup lang="ts">
import { onMounted, ref, computed } from 'vue';
import { useRoute } from 'vue-router';
import { useOrganizationsStore } from '@/stores/organizations';
import { useAuthStore } from '@/stores/auth';
import { useUserStore } from '@/stores/users';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import { useNotificationStore } from '@/stores/notifications';
import { useSuperAdminStore } from '@/stores/superAdmin';
import { api, call } from '@/services/api';
import type { Organization, OrganizationMember, OrgSponsor } from '@/types';
import type { Schema } from '@courtmastr/api-types';
import { validateBrandingFile } from '@/services/uploads';
import { orgMemberRoleLabel, sportLabel, tournamentStatusLabel } from '@/constants/statusLabels';
import PartnerKeysPanel from '@/features/org/components/PartnerKeysPanel.vue';
import PageHeader from '@/components/common/PageHeader.vue';
import BaseDialog from '@/components/common/BaseDialog.vue';

const orgStore = useOrganizationsStore();
const authStore = useAuthStore();
const userStore = useUserStore();
const notificationStore = useNotificationStore();
const superAdminStore = useSuperAdminStore();

const tab = ref('profile');
const org = ref<Organization | null>(null);
const members = ref<OrganizationMember[]>([]);
/** Pending invites for emails with no account yet (spec 06 4.1); org admins only. */
const invites = ref<Schema<'OrgMemberInvite'>[]>([]);

const showAddMemberDialog = ref(false);
const newMemberUserId = ref<string | null>(null);
const newMemberRole = ref('organizer');
const addingMember = ref(false);

// T-34: platform admins are not club staff, so they are not listed as members.
const enrichedMembers = computed(() => {
  return members.value
    .filter(m => !m.isPlatformAdmin)
    .map(m => {
      const u = userStore.users.find(user => user.id === m.uid);
      return {
        ...m,
        displayName: m.displayName || u?.displayName || 'Unknown User',
        email: m.email || u?.email || '',
      };
    });
});

// Scorekeeper and check-in accounts of the club's tournaments (T-34). Org admins and platform admins only.
interface VolunteerRow {
  key: string;
  displayName: string;
  role: 'scorekeeper' | 'checkin';
  tournamentName: string;
}
const volunteers = ref<VolunteerRow[]>([]);
const volunteersLoading = ref(false);
const VOLUNTEER_ROLE_LABEL: Record<VolunteerRow['role'], string> = { scorekeeper: 'Scorekeeper', checkin: 'Check-in' };

async function loadVolunteers(): Promise<void> {
  volunteers.value = [];
  if (!currentUserIsAdmin.value) return;
  volunteersLoading.value = true;
  try {
    const lists = await Promise.all(
      orgStore.orgTournaments.map(async (t) => {
        try {
          const page = await call(
            api.GET('/tournaments/{tournamentId}/members', { params: { path: { tournamentId: t.id }, query: { limit: 100 } } }),
            { toast: false },
          );
          return page.items
            .filter((m): m is typeof m & { role: VolunteerRow['role'] } => m.role === 'scorekeeper' || m.role === 'checkin')
            .map((m) => ({ key: `${t.id}:${m.userId}`, displayName: m.displayName || 'Unknown User', role: m.role, tournamentName: t.name }));
        } catch (err) {
          console.error(`Error loading volunteers of tournament ${t.id}:`, err);
          return [];
        }
      }),
    );
    volunteers.value = lists.flat().sort((a, b) => a.displayName.localeCompare(b.displayName));
  } finally {
    volunteersLoading.value = false;
  }
}

// Only org admins manage partner keys (the API grants org:admin only), so platform admins do not get the tab.
const canManagePartnerKeys = computed(() => Boolean(org.value && authStore.orgRole(org.value.id) === 'admin'));

// T-32: a platform admin picks the club to view. A link names it with ?orgId= (All Organizations > Profile), which
// wins over the viewer's own active org.
const route = useRoute();
const viewingOrgId = ref<string | null>(typeof route.query.orgId === 'string' && route.query.orgId ? route.query.orgId : null);
const clubOptions = computed(() => superAdminStore.allOrgs.map((o) => ({ title: o.name, value: o.id })));
function selectClub(orgId: string | null): void {
  if (!orgId || orgId === org.value?.id) return;
  viewingOrgId.value = orgId;
  if (tab.value === 'integrations') tab.value = 'profile';
  void loadOrg();
}

const currentUserIsAdmin = computed(() => {
  if (authStore.isSuperAdmin) return true;
  if (org.value && authStore.orgRole(org.value.id) === 'admin') return true;
  const currentUserId = authStore.currentUser?.id;
  const member = members.value.find(m => m.uid === currentUserId);
  return member?.role === 'admin';
});

const availableUsers = computed(() => {
  const memberIds = new Set(members.value.map(m => m.uid));
  return userStore.users
    .filter(u => !memberIds.has(u.id))
    .map(u => ({ title: `${u.displayName} (${u.email})`, value: u.id }));
});

// Form fields (profile tab) — slug is display-only, not editable; changing slug requires admin action
const form = ref({
  name: '',
  contactEmail: '',
  timezone: '',
  about: '',
  website: '',
  city: '',
  foundedYear: null as number | null,
  instagram: '',
  facebook: '',
  youtube: '',
  twitter: '',
});

// Logo / banner upload
const logoFile = ref<File | null>(null);
const bannerFile = ref<File | null>(null);
const logoFileError = ref<string | null>(null);
const bannerFileError = ref<string | null>(null);

function onLogoFileChange(files: File[] | File | null) {
  const file = Array.isArray(files) ? files[0] : files;
  logoFileError.value = null;
  if (file) {
    const err = validateBrandingFile(file);
    if (err) { logoFileError.value = err; logoFile.value = null; }
    else logoFile.value = file;
  } else {
    logoFile.value = null;
  }
}

function onBannerFileChange(files: File[] | File | null) {
  const file = Array.isArray(files) ? files[0] : files;
  bannerFileError.value = null;
  if (file) {
    const err = validateBrandingFile(file);
    if (err) { bannerFileError.value = err; bannerFile.value = null; }
    else bannerFile.value = file;
  } else {
    bannerFile.value = null;
  }
}

const { execute: executeLogoUpload, loading: logoUploading } = useAsyncOperation();
const { execute: executeBannerUpload, loading: bannerUploading } = useAsyncOperation();

function uploadLogo() {
  return executeLogoUpload(async () => {
    if (!org.value || !logoFile.value) return;
    org.value = await orgStore.setOrgLogo(org.value.id, logoFile.value);
    logoFile.value = null;
    notificationStore.showToast('success', 'Logo updated');
  });
}

function uploadBanner() {
  return executeBannerUpload(async () => {
    if (!org.value || !bannerFile.value) return;
    org.value = await orgStore.setOrgBanner(org.value.id, bannerFile.value);
    bannerFile.value = null;
    notificationStore.showToast('success', 'Banner updated');
  });
}

async function removeLogo() {
  if (!org.value) return;
  org.value = await orgStore.setOrgLogo(org.value.id, null);
  notificationStore.showToast('success', 'Logo removed');
}

async function removeBanner() {
  if (!org.value) return;
  org.value = await orgStore.setOrgBanner(org.value.id, null);
  notificationStore.showToast('success', 'Banner removed');
}

// Sponsor management (sponsors tab)
const sponsorDraft = ref({ name: '', website: '' });
const sponsorFile = ref<File | null>(null);
const sponsorFileError = ref<string | null>(null);
const sponsorList = computed<OrgSponsor[]>(() => org.value?.sponsors ?? []);
const { execute: executeSponsorAdd, loading: sponsorAdding } = useAsyncOperation();
const { execute: executeSponsorRemove, loading: sponsorRemoving } = useAsyncOperation();

function onSponsorFileChange(files: File[] | File | null) {
  const file = Array.isArray(files) ? files[0] : files;
  sponsorFileError.value = null;
  if (file) {
    const err = validateBrandingFile(file);
    if (err) {
      sponsorFileError.value = err;
      sponsorFile.value = null;
    } else {
      sponsorFile.value = file;
    }
  } else {
    sponsorFile.value = null;
  }
}

function addSponsor() {
  return executeSponsorAdd(async () => {
    if (!org.value || !sponsorFile.value || !sponsorDraft.value.name) return;
    await orgStore.addOrgSponsor(
      org.value.id,
      { name: sponsorDraft.value.name, website: sponsorDraft.value.website || undefined },
      sponsorFile.value
    );
    // Re-fetch so local org ref is updated
    org.value = await orgStore.fetchOrgById(org.value.id);
    sponsorDraft.value = { name: '', website: '' };
    sponsorFile.value = null;
    notificationStore.showToast('success', 'Sponsor added');
  });
}

function removeSponsor(sponsorId: string) {
  return executeSponsorRemove(async () => {
    if (!org.value) return;
    await orgStore.removeOrgSponsor(org.value.id, sponsorId);
    org.value = await orgStore.fetchOrgById(org.value.id);
    notificationStore.showToast('success', 'Sponsor removed');
  });
}

const { execute, loading } = useAsyncOperation();

function loadOrg() {
  return execute(async () => {
    if (authStore.isSuperAdmin && superAdminStore.allOrgs.length === 0) {
      await superAdminStore.fetchAllOrgs().catch((err: unknown) => console.error('Error loading clubs:', err));
    }
    const activeOrgId = viewingOrgId.value
      ?? authStore.currentUser?.activeOrgId
      ?? orgStore.currentOrg?.id
      ?? authStore.orgMemberships[0]?.orgId
      ?? (authStore.isSuperAdmin ? superAdminStore.allOrgs[0]?.id : undefined);
    if (!activeOrgId) return;
    viewingOrgId.value = activeOrgId;
    org.value = await orgStore.fetchOrgById(activeOrgId);
    if (org.value) {
      form.value = {
        name: org.value.name,
        contactEmail: org.value.contactEmail ?? '',
        timezone: org.value.timezone ?? '',
        about: org.value.about ?? '',
        website: org.value.website ?? '',
        city: org.value.city ?? '',
        foundedYear: org.value.foundedYear ?? null,
        instagram: org.value.socialLinks?.instagram ?? '',
        facebook: org.value.socialLinks?.facebook ?? '',
        youtube: org.value.socialLinks?.youtube ?? '',
        twitter: org.value.socialLinks?.twitter ?? '',
      };
      await Promise.all([
        orgStore.fetchOrgTournaments(activeOrgId),
        // The user directory is platform-admin only; org admins add members by email.
        authStore.isSuperAdmin ? userStore.fetchUsers() : Promise.resolve(),
      ]);
      await loadStaff();
      await loadVolunteers();
    }
  });
}

const { execute: executeSave, loading: saving } = useAsyncOperation();

function saveProfile() {
  return executeSave(async () => {
    if (!org.value) return;
    await orgStore.updateOrg(org.value.id, {
      name: form.value.name,
      contactEmail: form.value.contactEmail || null,
      timezone: form.value.timezone || null,
      about: form.value.about || null,
      website: form.value.website || null,
      city: form.value.city || null,
      foundedYear: form.value.foundedYear || null,
      socialLinks: {
        instagram: form.value.instagram || null,
        facebook: form.value.facebook || null,
        youtube: form.value.youtube || null,
        twitter: form.value.twitter || null,
      },
    });
    notificationStore.showToast('success', 'Organization profile saved');
  });
}

async function handleAddMember() {
  if (!newMemberUserId.value || !org.value) return;
  addingMember.value = true;
  try {
    const outcome = await orgStore.addOrgMember(org.value.id, newMemberUserId.value, newMemberRole.value);
    notificationStore.showToast('success', outcome === 'invited' ? 'Invite saved. Share the sign-in link with them.' : 'Member added successfully');
    showAddMemberDialog.value = false;
    newMemberUserId.value = null;
    newMemberRole.value = 'organizer';
    await loadStaff();
  } catch (e: unknown) {
    // The store surfaced the API's reason as a toast.
    console.error('Error adding org member:', e);
  } finally {
    addingMember.value = false;
  }
}

async function loadStaff(): Promise<void> {
  if (!org.value) return;
  // Members first: whether the caller is an org admin is read from them.
  members.value = await orgStore.fetchOrgMembers(org.value.id);
  invites.value = currentUserIsAdmin.value ? await orgStore.fetchOrgInvites(org.value.id) : [];
}

/** The plain sign-in address: no token, email or org id. The verified email is what grants access (spec 06 4.1). */
const signInLink = computed(() => `${window.location.origin}/login`);
async function copySignInLink(): Promise<void> {
  try {
    await navigator.clipboard.writeText(signInLink.value);
    notificationStore.showToast('success', 'Sign-in link copied');
  } catch (e: unknown) {
    console.error('Error copying sign-in link:', e);
    notificationStore.showToast('error', `Copy failed. The link is ${signInLink.value}`);
  }
}

const removingInvite = ref<Schema<'OrgMemberInvite'> | null>(null);
async function confirmRemoveInvite(): Promise<void> {
  if (!removingInvite.value || !org.value) return;
  removingBusy.value = true;
  try {
    await orgStore.removeOrgInvite(org.value.id, removingInvite.value.id);
    notificationStore.showToast('success', 'Invite removed');
    removingInvite.value = null;
    await loadStaff();
  } catch (e: unknown) {
    console.error('Error removing org invite:', e);
  } finally {
    removingBusy.value = false;
  }
}

// Remove a staff member (spec 06 6c). Nobody removes themselves here; the server also refuses the last admin.
const removingMember = ref<{ uid: string; displayName: string } | null>(null);
const removingBusy = ref(false);
async function confirmRemoveMember(): Promise<void> {
  if (!removingMember.value || !org.value) return;
  removingBusy.value = true;
  try {
    await orgStore.removeOrgMember(org.value.id, removingMember.value.uid);
    notificationStore.showToast('success', 'Staff member removed');
    removingMember.value = null;
    await loadStaff();
  } catch (e: unknown) {
    // The store surfaced the API's reason as a toast.
    console.error('Error removing org member:', e);
  } finally {
    removingBusy.value = false;
  }
}

/** Tinted chip with 700-shade text (R5): one status chip per tournament row (T-34). */
const statusChipClass = (status: string): string => {
  const map: Record<string, string> = {
    active: 'org-status--live',
    registration: 'org-status--open',
    completed: 'org-status--neutral',
    draft: 'org-status--neutral',
    cancelled: 'org-status--neutral',
  };
  return map[status] ?? 'org-status--neutral';
};

onMounted(loadOrg);
</script>

<template>
  <v-container
    v-if="loading"
    class="d-flex justify-center pa-8"
  >
    <v-progress-circular
      indeterminate
      color="primary"
    />
  </v-container>

  <v-container
    v-else-if="!org"
    class="pa-8 text-center"
  >
    <v-icon
      size="48"
      color="grey-lighten-1"
      class="mb-4"
    >
      mdi-office-building-off-outline
    </v-icon>
    <p class="text-body-1 text-medium-emphasis">
      {{ authStore.currentUser?.activeOrgId ? 'Organization not found.' : 'No organization linked to your account. Ask an admin to add you to an org.' }}
    </p>
  </v-container>

  <template v-else>
    <!-- Platform admin: which club is shown (T-32) -->
    <div
      v-if="authStore.isSuperAdmin"
      class="pa-4 pb-0"
    >
      <v-select
        :model-value="org.id"
        :items="clubOptions"
        label="Viewing club"
        hide-details
        class="org-club-picker mb-3"
        data-testid="org-club-picker"
        @update:model-value="selectClub"
      />
      <v-alert
        type="info"
        variant="tonal"
        density="compact"
        class="mb-4"
      >
        You are viewing {{ org.name }} as platform admin.
      </v-alert>
    </div>

    <div class="org-profile pa-4 pb-0">
      <PageHeader
        :title="org.name"
        :subtitle="org.slug ? `courtmastr.com/${org.slug}` : 'No slug set'"
      />
      <v-tabs
        v-model="tab"
        color="primary"
        show-arrows
      >
        <v-tab value="profile">
          Profile
        </v-tab>
        <v-tab
          value="branding"
          data-testid="org-tab-branding"
        >
          Branding
        </v-tab>
        <v-tab value="tournaments">
          Tournaments
        </v-tab>
        <v-tab
          value="members"
          data-testid="org-tab-staff"
        >
          Staff
        </v-tab>
        <v-tab value="sponsors">
          Sponsors
        </v-tab>
        <v-tab
          v-if="canManagePartnerKeys"
          value="integrations"
          data-testid="org-tab-integrations"
        >
          Partner keys
        </v-tab>
      </v-tabs>
    </div>

    <v-window
      v-model="tab"
      class="pa-4"
    >
      <!-- Profile tab -->
      <v-window-item value="profile">
        <v-card class="mb-4">
          <v-card-title class="text-body-1 font-weight-bold pa-4 pb-2">
            Organization Profile
          </v-card-title>
          <v-card-text>
            <v-row>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.name"
                  label="Organization Name"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  :model-value="org?.slug"
                  label="URL Slug"
                  :prefix="`courtmastr.com/`"
                  disabled
                  hint="Slug cannot be changed after creation"
                  persistent-hint
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.contactEmail"
                  label="Contact Email"
                  type="email"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.website"
                  label="Website URL"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-select
                  v-model="form.timezone"
                  label="Timezone"
                  :items="['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Anchorage','Pacific/Honolulu']"
                  clearable
                />
              </v-col>
              <v-col cols="12">
                <v-textarea
                  v-model="form.about"
                  label="About / Description"
                  rows="3"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.city"
                  label="City / Location"
                  placeholder="e.g. Chicago, IL"
                  hint="Shown as a chip on the public page"
                  persistent-hint
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model.number="form.foundedYear"
                  label="Founded Year"
                  type="number"
                  placeholder="e.g. 2018"
                  hint="Shows &quot;Est. YEAR&quot; and &quot;X Years Active&quot; stat on the public page"
                  persistent-hint
                />
              </v-col>
            </v-row>
          </v-card-text>
          <v-card-actions class="pa-4 pt-0">
            <v-spacer />
            <v-btn
              color="primary"
              :loading="saving"
              @click="saveProfile"
            >
              Save Profile
            </v-btn>
          </v-card-actions>
        </v-card>

        <v-card class="mb-4">
          <v-card-title class="text-body-1 font-weight-bold pa-4 pb-2">
            Social Links
          </v-card-title>
          <v-card-text>
            <v-row>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.instagram"
                  label="Instagram"
                  prepend-inner-icon="mdi-instagram"
                  placeholder="handle or full URL"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.facebook"
                  label="Facebook"
                  prepend-inner-icon="mdi-facebook"
                  placeholder="handle or full URL"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.youtube"
                  label="YouTube"
                  prepend-inner-icon="mdi-youtube"
                  placeholder="handle or full URL"
                />
              </v-col>
              <v-col
                cols="12"
                md="6"
              >
                <v-text-field
                  v-model="form.twitter"
                  label="X / Twitter"
                  prepend-inner-icon="mdi-twitter"
                  placeholder="handle or full URL"
                />
              </v-col>
            </v-row>
          </v-card-text>
          <v-card-actions class="pa-4 pt-0">
            <v-spacer />
            <v-btn
              color="primary"
              :loading="saving"
              @click="saveProfile"
            >
              Save Profile
            </v-btn>
          </v-card-actions>
        </v-card>
      </v-window-item>

      <!-- Branding tab (spec 06 6c) -->
      <v-window-item value="branding">
        <!-- Logo & Banner -->
        <v-card class="mb-4">
          <v-card-title class="text-body-1 font-weight-bold pa-4 pb-2">
            Logo &amp; Banner
          </v-card-title>
          <v-card-text>
            <v-row>
              <!-- Logo -->
              <v-col
                cols="12"
                md="6"
              >
                <p class="text-caption text-medium-emphasis mb-2">
                  Logo — shown in the hero circle (square image, min 200×200px, max 2 MB)
                </p>
                <div
                  v-if="org.logoUrl"
                  class="d-flex align-center ga-3 mb-3"
                >
                  <img
                    :src="org.logoUrl"
                    alt="Current logo"
                    style="width:64px;height:64px;object-fit:cover;border-radius:12px;border:1px solid var(--cm-line);"
                  >
                  <v-btn
                    size="small"
                    variant="tonal"
                    color="error"
                    prepend-icon="mdi-delete-outline"
                    @click="removeLogo"
                  >
                    Remove
                  </v-btn>
                </div>
                <v-file-input
                  label="Upload new logo"
                  accept="image/*"
                  prepend-icon=""
                  prepend-inner-icon="mdi-image-outline"
                  :error-messages="logoFileError ? [logoFileError] : []"
                  @update:model-value="onLogoFileChange"
                />
                <v-btn
                  v-if="logoFile"
                  color="primary"
                  size="small"
                  :loading="logoUploading"
                  class="mt-2"
                  @click="uploadLogo"
                >
                  Save Logo
                </v-btn>
              </v-col>

              <!-- Banner -->
              <v-col
                cols="12"
                md="6"
              >
                <p class="text-caption text-medium-emphasis mb-2">
                  Banner — shown behind the hero (wide image, min 1200×400px, max 2 MB)
                </p>
                <div
                  v-if="org.bannerUrl"
                  class="d-flex align-center ga-3 mb-3"
                >
                  <img
                    :src="org.bannerUrl"
                    alt="Current banner"
                    style="width:120px;height:40px;object-fit:cover;border-radius:8px;border:1px solid var(--cm-line);"
                  >
                  <v-btn
                    size="small"
                    variant="tonal"
                    color="error"
                    prepend-icon="mdi-delete-outline"
                    @click="removeBanner"
                  >
                    Remove
                  </v-btn>
                </div>
                <v-file-input
                  label="Upload new banner"
                  accept="image/*"
                  prepend-icon=""
                  prepend-inner-icon="mdi-panorama-outline"
                  :error-messages="bannerFileError ? [bannerFileError] : []"
                  @update:model-value="onBannerFileChange"
                />
                <v-btn
                  v-if="bannerFile"
                  color="primary"
                  size="small"
                  :loading="bannerUploading"
                  class="mt-2"
                  @click="uploadBanner"
                >
                  Save Banner
                </v-btn>
              </v-col>
            </v-row>
          </v-card-text>
        </v-card>
      </v-window-item>

      <!-- Tournaments tab -->
      <v-window-item value="tournaments">
        <v-card
          v-if="orgStore.orgTournaments.length === 0"
          class="text-center pa-8"
        >
          <p class="text-medium-emphasis">
            No tournaments linked to this organization yet.
          </p>
        </v-card>
        <div v-else>
          <div
            v-for="t in orgStore.orgTournaments"
            :key="t.id"
            class="org-row"
          >
            <div>
              <div class="font-weight-medium">
                {{ t.name }}
              </div>
              <div
                v-if="t.sport"
                class="text-caption text-medium-emphasis"
              >
                {{ sportLabel(t.sport) }}
              </div>
            </div>
            <div class="d-flex align-center ga-2">
              <v-chip
                :class="statusChipClass(t.status)"
                size="small"
                label
              >
                {{ tournamentStatusLabel(t.status) }}
              </v-chip>
              <v-btn
                variant="text"
                size="small"
                icon="mdi-arrow-right"
                :aria-label="`Open ${t.name}`"
                :to="`/tournaments/${t.id}`"
              />
            </div>
          </div>
        </div>
      </v-window-item>

      <v-window-item value="members">
        <div class="d-flex flex-wrap align-center justify-space-between ga-2 mb-4 mt-2 px-1">
          <h2 class="text-h6 mb-0">
            Staff
          </h2>
          <div
            v-if="currentUserIsAdmin"
            class="d-flex flex-wrap ga-2"
          >
            <v-btn
              variant="tonal"
              prepend-icon="mdi-link-variant"
              data-testid="org-staff-copy-link"
              @click="copySignInLink"
            >
              Copy sign-in link
            </v-btn>
            <v-btn
              color="primary"
              prepend-icon="mdi-account-plus"
              data-testid="org-staff-add"
              @click="showAddMemberDialog = true"
            >
              Add staff
            </v-btn>
          </div>
        </div>

        <v-card
          v-if="enrichedMembers.length === 0 && invites.length === 0"
          class="text-center pa-8"
        >
          <p class="text-medium-emphasis">
            No staff yet.
          </p>
        </v-card>
        <v-card v-else>
          <v-table data-testid="org-staff-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Role</th>
                <th class="org-staff-status">
                  Status
                </th>
                <th class="org-staff-joined">
                  Joined
                </th>
                <th
                  v-if="currentUserIsAdmin"
                  class="text-right"
                >
                  <span class="d-sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="m in enrichedMembers"
                :key="m.uid"
                data-testid="org-staff-row"
              >
                <td>
                  <div class="font-weight-medium">
                    {{ m.displayName }}
                  </div>
                  <div
                    v-if="m.email"
                    class="org-staff-email text-caption text-medium-emphasis"
                  >
                    {{ m.email }}
                  </div>
                </td>
                <td>
                  <v-chip :color="m.role === 'admin' ? 'primary' : undefined">
                    {{ orgMemberRoleLabel(m.role) }}
                  </v-chip>
                </td>
                <td class="org-staff-status">
                  <v-chip color="success">
                    Active
                  </v-chip>
                </td>
                <td class="org-staff-joined">
                  {{ m.joinedAt?.toLocaleDateString?.() ?? '—' }}
                </td>
                <td
                  v-if="currentUserIsAdmin"
                  class="text-right"
                >
                  <v-btn
                    v-if="m.uid !== authStore.currentUser?.id"
                    icon="mdi-account-remove-outline"
                    variant="text"
                    size="small"
                    class="org-staff-action"
                    :aria-label="`Remove ${m.displayName}`"
                    @click="removingMember = { uid: m.uid, displayName: m.displayName }"
                  />
                </td>
              </tr>
              <tr
                v-for="i in invites"
                :key="i.id"
                data-testid="org-invite-row"
              >
                <td>
                  <div class="font-weight-medium">
                    {{ i.email }}
                  </div>
                  <div class="text-caption text-medium-emphasis">
                    Joins on first sign-in with this email
                  </div>
                </td>
                <td>
                  <v-chip :color="i.role === 'admin' ? 'primary' : undefined">
                    {{ orgMemberRoleLabel(i.role) }}
                  </v-chip>
                  <!-- Phones drop the Status column (#303); a pending invite keeps its state under the role. -->
                  <v-chip
                    color="warning"
                    class="org-staff-status-inline mt-1"
                  >
                    Pending
                  </v-chip>
                </td>
                <td class="org-staff-status">
                  <v-chip color="warning">
                    Pending
                  </v-chip>
                </td>
                <td class="org-staff-joined text-medium-emphasis">
                  Expires {{ new Date(i.expiresAt).toLocaleDateString() }}
                </td>
                <td class="text-right">
                  <v-btn
                    icon="mdi-close"
                    variant="text"
                    size="small"
                    class="org-staff-action"
                    :aria-label="`Remove invite for ${i.email}`"
                    data-testid="org-invite-remove"
                    @click="removingInvite = i"
                  />
                </td>
              </tr>
            </tbody>
          </v-table>
        </v-card>

        <BaseDialog
          :model-value="removingMember !== null"
          title="Remove staff member"
          :loading="removingBusy"
          max-width="420"
          @update:model-value="(open: boolean) => { if (!open) removingMember = null; }"
          @confirm="confirmRemoveMember"
        >
          Remove {{ removingMember?.displayName }} from {{ org.name }}? They lose access to the club's tournaments.
        </BaseDialog>

        <BaseDialog
          :model-value="removingInvite !== null"
          title="Remove invite"
          :loading="removingBusy"
          max-width="420"
          @update:model-value="(open: boolean) => { if (!open) removingInvite = null; }"
          @confirm="confirmRemoveInvite"
        >
          Remove the pending invite for {{ removingInvite?.email }}? Signing in with that email will no longer add them.
        </BaseDialog>

        <template v-if="currentUserIsAdmin">
          <h3 class="text-h6 mb-3 mt-6 px-1">
            Tournament volunteers
          </h3>
          <v-skeleton-loader
            v-if="volunteersLoading"
            type="list-item-two-line@2"
          />
          <v-card
            v-else-if="volunteers.length === 0"
            class="text-center pa-6"
          >
            <p class="text-medium-emphasis mb-0">
              No volunteers have accounts. Volunteers can also use a PIN.
            </p>
          </v-card>
          <div v-else>
            <div
              v-for="v in volunteers"
              :key="v.key"
              data-testid="org-volunteer-row"
              class="org-row"
            >
              <div>
                <div class="font-weight-medium">
                  {{ v.displayName }}
                </div>
                <div class="text-caption text-medium-emphasis">
                  {{ v.tournamentName }}
                </div>
              </div>
              <v-chip
                size="small"
                label
              >
                {{ VOLUNTEER_ROLE_LABEL[v.role] }}
              </v-chip>
            </div>
          </div>
        </template>

        <v-dialog
          v-model="showAddMemberDialog"
          max-width="500"
        >
          <v-card>
            <v-card-title>Add staff</v-card-title>
            <v-card-text>
              <v-combobox
                v-model="newMemberUserId"
                :items="availableUsers"
                :return-object="false"
                label="Search User"
                placeholder="Type name or email"
                hint="Pick a user or enter an email. Someone without an account joins when they first sign in with it."
                item-title="title"
                item-value="value"
                variant="outlined"
                class="mb-4 mt-2"
              />
              <v-select
                v-model="newMemberRole"
                :items="[{ title: 'Organizer', value: 'organizer' }, { title: 'Club admin', value: 'admin' }]"
                label="Role"
                variant="outlined"
              />
            </v-card-text>
            <v-card-actions>
              <v-spacer />
              <v-btn
                variant="text"
                @click="showAddMemberDialog = false"
              >
                Cancel
              </v-btn>
              <v-btn
                color="primary"
                :loading="addingMember"
                :disabled="!newMemberUserId"
                @click="handleAddMember"
              >
                Add staff
              </v-btn>
            </v-card-actions>
          </v-card>
        </v-dialog>
      </v-window-item>

      <!-- Sponsors tab -->
      <v-window-item value="sponsors">
        <!-- Add sponsor form -->
        <v-card class="mb-4">
          <v-card-title class="text-body-1 font-weight-bold pa-4 pb-2">
            Add Sponsor
          </v-card-title>
          <v-card-text>
            <v-row>
              <v-col
                cols="12"
                md="5"
              >
                <v-text-field
                  v-model="sponsorDraft.name"
                  label="Sponsor Name *"
                  placeholder="e.g. Acme Sports"
                />
              </v-col>
              <v-col
                cols="12"
                md="4"
              >
                <v-text-field
                  v-model="sponsorDraft.website"
                  label="Website (optional)"
                  placeholder="https://..."
                />
              </v-col>
              <v-col
                cols="12"
                md="3"
              >
                <v-file-input
                  label="Logo *"
                  accept="image/*"
                  prepend-icon=""
                  prepend-inner-icon="mdi-image-outline"
                  :error-messages="sponsorFileError ? [sponsorFileError] : []"
                  hint="Image, max 2 MB"
                  persistent-hint
                  @update:model-value="onSponsorFileChange"
                />
              </v-col>
            </v-row>
          </v-card-text>
          <v-card-actions class="pa-4 pt-0">
            <v-spacer />
            <v-btn
              color="primary"
              :loading="sponsorAdding"
              :disabled="!sponsorDraft.name || !sponsorFile"
              prepend-icon="mdi-plus"
              @click="addSponsor"
            >
              Add Sponsor
            </v-btn>
          </v-card-actions>
        </v-card>

        <!-- Sponsor list -->
        <v-card>
          <v-card-title class="text-body-1 font-weight-bold pa-4 pb-2">
            Current Sponsors
            <v-chip
              size="small"
              class="ml-2"
            >
              {{ sponsorList.length }}
            </v-chip>
          </v-card-title>
          <v-card-text>
            <p
              v-if="!sponsorList.length"
              class="text-medium-emphasis text-body-2 py-4 text-center"
            >
              No sponsors yet. Add one above — they'll appear in an auto-scrolling carousel on your public page.
            </p>
            <div
              v-for="sponsor in [...sponsorList].sort((a, b) => a.displayOrder - b.displayOrder)"
              :key="sponsor.id"
              style="display:flex;align-items:center;gap:16px;padding:12px 0;border-bottom:1px solid var(--cm-line);"
            >
              <div
                style="width:80px;height:40px;background:var(--cm-neutral-tint);border-radius:8px;display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden;"
              >
                <img
                  :src="sponsor.logoUrl"
                  :alt="sponsor.name"
                  style="max-width:100%;max-height:100%;object-fit:contain;"
                >
              </div>
              <div style="flex:1;min-width:0;">
                <div style="font-size:14px;font-weight:600;">
                  {{ sponsor.name }}
                </div>
                <div
                  v-if="sponsor.website"
                  class="text-caption text-medium-emphasis"
                >
                  {{ sponsor.website }}
                </div>
              </div>
              <v-btn
                icon="mdi-delete-outline"
                :aria-label="`Remove sponsor ${sponsor.name}`"
                size="small"
                variant="text"
                color="error"
                :loading="sponsorRemoving"
                @click="removeSponsor(sponsor.id)"
              />
            </div>
          </v-card-text>
        </v-card>
      </v-window-item>

      <!-- Integrations tab (org admins only, #290) -->
      <v-window-item
        v-if="canManagePartnerKeys"
        value="integrations"
      >
        <PartnerKeysPanel
          :org-id="org.id"
          :partner-api="org.entitlements?.partnerApi === true"
          :suspended="org.suspended === true"
        />
      </v-window-item>
    </v-window>
  </template>
</template>

<style scoped>
/* Theme-aware list rows (spec 06 6c): surface background and the theme's border, in light and dark. */
.org-row {
  background: var(--cm-surface);
  border: 1px solid var(--cm-line);
  border-radius: 8px;
  padding: 12px 16px;
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

@media (max-width: 599.98px) {
  /* At 360px the Name, Role and Status columns did not fit and the role chip was cut (#303). */
  .org-staff-joined,
  .org-staff-status {
    display: none;
  }

  .org-staff-email {
    overflow-wrap: anywhere;
  }

  .org-staff-action {
    min-width: 44px;
    min-height: 44px;
  }
}

@media (min-width: 600px) {
  .org-staff-status-inline {
    display: none;
  }
}

.org-club-picker {
  max-width: 360px;
}

.org-status--live {
  background: var(--cm-live-tint);
  color: var(--cm-live);
}

.org-status--open {
  background: var(--cm-neutral-tint);
  color: var(--cm-ink);
}

.org-status--neutral {
  background: var(--cm-neutral-tint);
  color: var(--cm-muted);
}
</style>

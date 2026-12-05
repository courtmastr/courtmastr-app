<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useDisplay } from 'vuetify';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import AppNavigation from '@/components/navigation/AppNavigation.vue';
import BreadcrumbNavigation from '@/components/navigation/BreadcrumbNavigation.vue';
import GlobalSearch from '@/components/navigation/GlobalSearch.vue';
import BaseDialog from '@/components/common/BaseDialog.vue';
import BrandLogo from '@/components/common/BrandLogo.vue';
import PublicWebsiteFooter from '@/components/common/PublicWebsiteFooter.vue'
import SuperAdminBanner from '@/components/layout/SuperAdminBanner.vue';
import OrgSuspendedBanner from '@/components/layout/OrgSuspendedBanner.vue';
import { useI18n, type SupportedLocale } from '@/i18n';
import { useNavigationState } from '@/composables/useNavigationState';

const router = useRouter();
const route = useRoute();
const display = useDisplay();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();
const { locale, setLocale, t } = useI18n();

const { rail, collapseToRail, expandFromRail } = useNavigationState();
const drawer = ref(!display.smAndDown.value);

function toggleNav(): void {
  if (display.smAndDown.value) {
    drawer.value = !drawer.value;
  } else {
    if (rail.value) {
      expandFromRail();
    } else {
      collapseToRail();
    }
  }
}

const isAuthenticated = computed(() => authStore.isAuthenticated);
// Used for breadcrumbs, contextual nav, and search visibility (not sidebar — see AppNavigation v-if)
const isAuthenticatedAppRoute = computed(() =>
  isAuthenticated.value && route.meta.requiresAuth === true
);
const isSmallScreen = computed(() => display.smAndDown.value);
/** Under 600 px the signed-out header must fit one row (#255): compact buttons, no bug button for visitors. */
const isPhone = computed(() => display.xs.value);
const currentUser = computed(() => authStore.currentUser);
const unreadCount = computed(() => notificationStore.unreadCount);

// Determine when to show different navigation elements
const ROUTES_WITH_OWN_HEADER = new Set([
  'scoring-interface', 'match-list', 'tournament-checkin',
  // PageHeader with a context label replaces the breadcrumb row (redesign PR 3); other screens follow in their PRs.
  'match-control', 'tournament-courts', 'tournament-audit', 'overlay-links',
  'schedule-planner', 'match-live-view',
  'registration-management', 'participants', 'tournament-settings', 'tournament-leaderboard', 'category-leaderboard',
  'league-session', 'tournament-reports', 'tournament-categories', 'tournament-brackets', 'tournament-create',
]);
const showBreadcrumbs = computed(() => {
  // The scoring screen has its own one-line header with a back button (#244): every pixel goes to the score buttons.
  // Check-in and the match list have their own header with a back button too.
  return isAuthenticatedAppRoute.value && !['/', '/tournaments'].includes(route.path)
    && !ROUTES_WITH_OWN_HEADER.has(String(route.name ?? ''));
});

const isPublicMarketingRoute = computed(() =>
  route.meta.publicMarketingPage === true &&
  route.meta.overlayPage !== true &&
  route.meta.obsOverlay !== true &&
  route.meta.volunteerLayout !== true
);

const isPublicViewPage = computed(() => route.meta.publicViewPage === true);
// The rally pad shows no side nav and no global search for signed-in scorers, like the PIN kiosk (redesign PR 5b).
const isScoringPad = computed(() => route.meta.scoringPad === true);
// The side navigation. Public tournament and marketing pages are full-bleed for every viewer, staff included.
const showNavigation = computed(() =>
  isAuthenticated.value &&
  !isPublicViewPage.value &&
  !isPublicMarketingRoute.value &&
  !route.meta.overlayPage &&
  !route.meta.obsOverlay &&
  !route.meta.volunteerLayout &&
  !isScoringPad.value
);
// On desktop and tablet the side navigation is always on screen and carries the logo, so the app bar leaves it out.
const showAppBarLogo = computed(() => !showNavigation.value || isSmallScreen.value);

const showSearch = computed(() => {
  if (!isAuthenticatedAppRoute.value) return false;

  return (
    route.meta.overlayPage !== true &&
    route.meta.obsOverlay !== true &&
    route.meta.volunteerLayout !== true &&
    !isScoringPad.value
  );
});

const publicMarketingLinks = [
  { title: 'Home', to: '/' },
  { title: 'About', to: '/about' },
  { title: 'Pricing', to: '/pricing' },
  { title: 'Help', to: '/help' },
];

const showPublicMarketingNav = computed(() =>
  isPublicMarketingRoute.value &&
  !display.mdAndDown.value
);

const showPublicWebsiteFooter = computed(() =>
  isPublicMarketingRoute.value
);

const showLanguageToggle = computed(() =>
  route.meta.requiresAuth === false &&
  route.meta.publicViewPage !== true &&
  route.meta.overlayPage !== true &&
  route.meta.obsOverlay !== true &&
  route.meta.volunteerLayout !== true
);

const selectedPublicLocale = computed<SupportedLocale>({
  get: () => locale.value,
  set: (nextLocale) => setLocale(nextLocale),
});

const isActivePublicMarketingLink = (path: string): boolean => route.path === path;

// User menu items
const userMenuItems = computed(() => {
  if (!isAuthenticated.value) {
    return [
      { title: 'Login', icon: 'mdi-login', action: () => router.push('/login') },
      { title: 'Register', icon: 'mdi-account-plus', action: () => router.push('/register') },
    ];
  }

  return [
    authStore.isScorekeeper
      ? { title: 'My Tournaments', icon: 'mdi-view-dashboard', action: () => router.push('/tournaments') }
      : { title: 'My dashboard', icon: 'mdi-view-dashboard', action: () => router.push('/dashboard') },
    ...(route.params.tournamentId && authStore.isOrganizer
      ? [{
          title: 'Tournament Settings',
          icon: 'mdi-cog',
          action: () => router.push(`/tournaments/${route.params.tournamentId as string}/settings`),
        }]
      : []),
    { title: 'Account', icon: 'mdi-account-circle-outline', action: () => router.push('/profile') },
    { title: 'Help Center', icon: 'mdi-help-circle-outline', action: () => router.push('/help') },
    // Spec 06 6d: under 600 px the bug button leaves the bar and lives here, so the bar never overflows.
    ...(isPhone.value ? [{ title: 'Report a bug', icon: 'mdi-bug-outline', action: () => { showBugDialog.value = true; } }] : []),
    { divider: true },
    { title: 'Logout', icon: 'mdi-logout', action: handleLogout },
  ];
});

// Watch for auth changes to subscribe to notifications
watch(
  () => authStore.currentUser?.id,
  (userId) => {
    if (userId) {
      notificationStore.subscribeNotifications(userId);
    } else {
      notificationStore.unsubscribe();
    }
  },
  { immediate: true }
);

watch(
  () => display.smAndDown.value,
  (isSmallScreen, wasSmallScreen) => {
    if (isSmallScreen === wasSmallScreen) return;
    drawer.value = !isSmallScreen;
  }
);

async function handleLogout() {
  await authStore.signOut();
  router.push('/');
}

/** The user menu's role chip: an account with no staff role is a "Player" (never "Viewer"). */
const roleLabel = computed(() => {
  const role = currentUser.value?.role;
  if (!role || role === 'viewer' || role === 'player') return 'Player';
  return role.charAt(0).toUpperCase() + role.slice(1);
});

function getRoleBadgeColor(role: string): string {
  switch (role) {
    case 'admin':
      return 'error';
    case 'scorekeeper':
      return 'warning';
    case 'organizer':
      return 'success';
    default:
      return 'info';
  }
}

import { api, call, isApiError, newIdempotencyKey } from '@/services/api';
import { uploadFile } from '@/services/uploads';
import { logger } from '@/utils/logger';

const showBugDialog = ref(false);
const bugDescription = ref('');
const bugSubmitting = ref(false);
const screenshotFile = ref<File | null>(null);
const screenshotPreview = ref<string>('');
const fileInput = ref<HTMLInputElement | null>(null);
const maxFileSize = 5 * 1024 * 1024;
const acceptedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

function processFile(file: File | null | undefined) {
  if (!file) return;

  if (!acceptedTypes.includes(file.type)) {
    notificationStore.showToast('error', 'Please select an image file (JPEG, PNG, GIF, or WebP)');
    return;
  }

  if (file.size > maxFileSize) {
    notificationStore.showToast('error', 'File size must be less than 5MB');
    return;
  }

  screenshotFile.value = file;

  const reader = new FileReader();
  reader.onload = (e) => {
    screenshotPreview.value = e.target?.result as string;
  };
  reader.readAsDataURL(file);
}

function handleFileSelect(event: Event) {
  const input = event.target as HTMLInputElement;
  processFile(input.files?.[0]);
}

function handleFileDrop(event: DragEvent) {
  const file = event.dataTransfer?.files[0];
  processFile(file);
}

function removeScreenshot() {
  screenshotFile.value = null;
  screenshotPreview.value = '';
  if (fileInput.value) {
    fileInput.value.value = '';
  }
}

function triggerFileInput() {
  fileInput.value?.click();
}

/** Screenshots go through the upload flow (purpose bug_screenshot) and attach to the report by id. */
async function uploadScreenshot(): Promise<string | null> {
  if (!screenshotFile.value) return null;
  const { uploadId } = await uploadFile(screenshotFile.value, { purpose: 'bug_screenshot' });
  return uploadId;
}

async function submitBugReport() {
  if (!bugDescription.value.trim()) return;

  bugSubmitting.value = true;

  try {
    const screenshotUploadId = await uploadScreenshot();
    await call(
      api.POST('/bug-reports', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          description: bugDescription.value.trim(),
          pageUrl: window.location.href,
          browserInfo: navigator.userAgent.slice(0, 500),
          screenshotUploadId: screenshotUploadId ?? undefined,
        },
      }),
      { toast: false },
    );

    notificationStore.showToast('success', 'Bug report submitted! Thank you for your feedback.');
    showBugDialog.value = false;
    bugDescription.value = '';
    removeScreenshot();
  } catch (error) {
    logger.error('Error submitting bug report:', error);
    notificationStore.showToast(
      'error',
      isApiError(error) ? error.userMessage : error instanceof Error ? error.message : 'Failed to submit bug report. Please try again.'
    );
  } finally {
    bugSubmitting.value = false;
  }
}
</script>

<template>
  <v-layout>
    <a
      href="#main-content"
      class="skip-link"
    >Skip to main content</a>

    <!-- Main Navigation (Drawer) -->
    <AppNavigation
      v-if="showNavigation"
      v-model:drawer="drawer"
      :temporary="isSmallScreen"
      :permanent="!isSmallScreen"
      app
      width="280"
    />

    <!-- App Bar -->
    <v-app-bar
      v-if="!isPublicViewPage"
      elevation="0"
      class="app-bar"
    >
      <v-app-bar-nav-icon
        v-if="showNavigation"
        :ripple="false"
        aria-label="Toggle navigation"
        @click="toggleNav"
      />

      <v-toolbar-title>
        <router-link
          v-if="showAppBarLogo"
          to="/"
          class="text-decoration-none text-inherit d-flex align-center"
          data-testid="app-bar-logo"
        >
          <BrandLogo
            variant="lockup"
            :width="180"
            :height="36"
            alt="CourtMastr Logo"
            class-name="app-logo"
          />
        </router-link>
      </v-toolbar-title>

      <nav
        v-if="showPublicMarketingNav"
        class="public-marketing-nav mr-4"
        aria-label="Public marketing navigation"
      >
        <v-btn
          v-for="item in publicMarketingLinks"
          :key="item.to"
          :to="item.to"
          size="small"
          class="public-marketing-nav__item text-none"
          :variant="isActivePublicMarketingLink(item.to) ? 'flat' : 'text'"
          :color="isActivePublicMarketingLink(item.to) ? 'primary' : undefined"
          :aria-current="isActivePublicMarketingLink(item.to) ? 'page' : undefined"
        >
          {{ item.title }}
        </v-btn>
      </nav>

      <!-- Global Search -->
      <GlobalSearch
        v-if="showSearch"
        class="mx-4 flex-grow-1"
      />

      <v-spacer v-else />

      <v-btn-toggle
        v-if="showLanguageToggle"
        v-model="selectedPublicLocale"
        mandatory
        density="compact"
        variant="outlined"
        class="app-language-toggle mr-2"
        aria-label="Language selector"
      >
        <v-btn
          value="en"
          size="small"
        >
          {{ t('common.englishShort') }}
        </v-btn>
        <v-btn
          value="es"
          size="small"
        >
          {{ t('common.spanishShort') }}
        </v-btn>
      </v-btn-toggle>

      <!-- Bug Report Button -->
      <v-tooltip
        v-if="!isPhone"
        text="Report a Bug"
        location="bottom"
      >
        <template #activator="{ props }">
          <v-btn
            icon
            variant="text"
            color="grey-darken-1"
            class="mr-2"
            v-bind="props"
            :ripple="false"
            aria-label="Report a bug"
            @click="showBugDialog = true"
          >
            <v-icon
              icon="mdi-bug-outline"
              size="20"
            />
          </v-btn>
        </template>
      </v-tooltip>

      <!-- Notifications -->
      <v-btn
        v-if="isAuthenticated"
        icon
        variant="text"
        class="mr-2"
        :aria-label="unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'"
      >
        <v-badge
          :content="unreadCount"
          :model-value="unreadCount > 0"
          color="error"
        >
          <v-icon
            icon="mdi-bell"
            size="20"
          />
        </v-badge>
        <v-menu activator="parent">
          <v-card
            min-width="320"
            max-width="400"
            class="notification-menu"
            elevation="8"
          >
            <v-card-title class="d-flex align-center pa-4">
              <span class="text-h6">Notifications</span>
              <v-spacer />
              <v-btn
                v-if="unreadCount > 0"
                size="small"
                variant="text"
                color="primary"
                @click="notificationStore.markAllAsRead(currentUser?.id || '')"
              >
                Mark all read
              </v-btn>
            </v-card-title>
            <v-divider />
            <v-list
              v-if="notificationStore.recentNotifications.length > 0"
              class="py-0"
            >
              <v-list-item
                v-for="notification in notificationStore.recentNotifications"
                :key="notification.id"
                :class="{ 'notification-unread': !notification.read }"
                class="notification-item"
                @click="notificationStore.markAsRead(notification.id)"
              >
                <v-list-item-title class="text-subtitle-2">
                  {{ notification.title }}
                </v-list-item-title>
                <v-list-item-subtitle class="text-caption">
                  {{ notification.message }}
                </v-list-item-subtitle>
              </v-list-item>
            </v-list>
            <v-card-text
              v-else
              class="text-center text-grey py-8"
            >
              <v-icon
                icon="mdi-bell"
                size="48"
                class="mb-2 text-grey-lighten-1"
              />
              <div>No notifications</div>
            </v-card-text>
          </v-card>
        </v-menu>
      </v-btn>

      <!-- User Menu -->
      <v-menu>
        <template #activator="{ props }">
          <v-btn
            v-if="isAuthenticated"
            v-bind="props"
            icon
            variant="text"
            aria-label="Open user menu"
          >
            <v-avatar
              color="primary"
              size="36"
            >
              <span class="text-subtitle-2">{{ currentUser?.displayName?.charAt(0) || 'U' }}</span>
            </v-avatar>
          </v-btn>
          <div
            v-else-if="!route.meta.publicViewPage"
            class="auth-buttons"
          >
            <v-btn
              variant="text"
              to="/login"
              class="text-none"
              :size="isPhone ? 'small' : 'default'"
            >
              {{ t('common.login') }}
            </v-btn>
            <v-btn
              color="primary"
              to="/register"
              class="text-none"
              elevation="0"
              :size="isPhone ? 'small' : 'default'"
            >
              {{ t('common.register') }}
            </v-btn>
          </div>
        </template>

        <v-card
          v-if="isAuthenticated"
          min-width="240"
          elevation="8"
          class="user-menu"
        >
          <v-list class="py-2">
            <v-list-item class="user-info-item">
              <template #prepend>
                <v-avatar
                  color="primary"
                  size="40"
                >
                  <span>{{ currentUser?.displayName?.charAt(0) || 'U' }}</span>
                </v-avatar>
              </template>
              <v-list-item-title class="text-subtitle-1 font-weight-medium">
                {{ currentUser?.displayName }}
              </v-list-item-title>
              <v-list-item-subtitle>
                <v-chip
                  size="x-small"
                  :color="getRoleBadgeColor(currentUser?.role || 'viewer')"
                  label
                >
                  {{ roleLabel }}
                </v-chip>
              </v-list-item-subtitle>
            </v-list-item>
            <v-divider class="my-2" />
            <template
              v-for="(item, index) in userMenuItems"
              :key="index"
            >
              <v-divider
                v-if="item.divider"
                class="my-2"
              />
              <v-list-item
                v-else
                :title="item.title"
                class="menu-item"
                @click="item.action"
              >
                <template #prepend>
                  <v-icon
                    :icon="item.icon"
                    size="20"
                    class="mr-4 text-grey-darken-1"
                  />
                </template>
              </v-list-item>
            </template>
          </v-list>
        </v-card>
      </v-menu>
    </v-app-bar>

    <!-- Main Content -->
    <v-main
      id="main-content"
      class="app-main"
    >
      <SuperAdminBanner />
      <OrgSuspendedBanner />
      <v-container
        fluid
        class="app-main__content"
        :class="{ 'app-main__content--bare': isPublicViewPage }"
      >
        <!-- Breadcrumb Navigation -->
        <BreadcrumbNavigation v-if="showBreadcrumbs" />
        
        <!-- Page content -->
        <section class="app-route-frame">
          <router-view />
        </section>
      </v-container>

      <PublicWebsiteFooter v-if="showPublicWebsiteFooter" />
    </v-main>

    <!-- Bug Report Dialog -->
    <BaseDialog
      v-model="showBugDialog"
      title="Report a Bug"
      max-width="600"
      :loading="bugSubmitting"
      @cancel="showBugDialog = false"
    >
      <p class="text-body-2 text-grey-darken-1 mb-4">
        Found an issue? Let us know so we can fix it.
      </p>

      <v-textarea
        v-model="bugDescription"
        label="Describe the issue *"
        placeholder="What happened? What did you expect to happen?"
        variant="outlined"
        rows="4"
        auto-grow
        class="mb-4"
      />

      <!-- Screenshot Upload -->
      <div class="screenshot-section">
        <label class="text-subtitle-2 mb-2 d-block">Screenshot (optional)</label>

        <!-- Hidden File Input -->
        <input
          ref="fileInput"
          type="file"
          accept="image/jpeg,image/png,image/gif,image/webp"
          class="d-none"
          @change="handleFileSelect"
        >

        <!-- Upload Area or Preview -->
        <v-fade-transition>
          <div
            v-if="!screenshotPreview"
            key="upload"
          >
            <v-card
              variant="outlined"
              class="upload-area pa-6 text-center cursor-pointer"
              :ripple="false"
              role="button"
              tabindex="0"
              aria-label="Upload screenshot - click or drag and drop an image"
              @click="triggerFileInput"
              @keydown.enter.prevent="triggerFileInput"
              @keydown.space.prevent="triggerFileInput"
              @dragover.prevent
              @drop.prevent="handleFileDrop"
            >
              <v-icon
                icon="mdi-camera"
                size="48"
                color="grey-lighten-1"
                class="mb-2"
              />
              <div class="text-body-2 text-grey-darken-1">
                Click to upload or drag and drop
              </div>
              <div class="text-caption text-grey mt-1">
                JPEG, PNG, GIF, WebP (max 5MB)
              </div>
            </v-card>
          </div>

          <div
            v-else
            key="preview"
            class="preview-container"
          >
            <v-card
              variant="outlined"
              class="preview-card"
            >
              <v-img
                :src="screenshotPreview"
                height="200"
                cover
                class="rounded"
              />
              <v-btn
                icon="mdi-close"
                size="small"
                color="error"
                variant="flat"
                class="remove-btn"
                aria-label="Remove screenshot"
                @click="removeScreenshot"
              />
            </v-card>
          </div>
        </v-fade-transition>
      </div>

      <template #actions>
        <v-spacer />
        <v-btn
          variant="text"
          @click="showBugDialog = false"
        >
          Cancel
        </v-btn>
        <v-btn
          color="primary"
          variant="elevated"
          :loading="bugSubmitting"
          :disabled="!bugDescription.trim()"
          @click="submitBugReport"
        >
          Submit Report
        </v-btn>
      </template>
    </BaseDialog>
  </v-layout>
</template>

<style scoped lang="scss">
@use '@/styles/variables.scss' as *;

.skip-link {
  position: absolute;
  top: -100%;
  left: 16px;
  z-index: 9999;
  background: white;
  color: #4F46E5;
  padding: 8px 16px;
  border-radius: 4px;
  font-weight: 600;
  text-decoration: none;
}
.skip-link:focus {
  top: 16px;
}

.app-bar {
  border-bottom: 1px solid $border-light;
  box-shadow: $shadow-sm;
  background: rgb(var(--v-theme-surface)) !important;
}

.app-main {
  display: flex;
  flex-direction: column;
  min-height: calc(100vh - 64px);
  background: $background;
}

.app-main__content {
  flex: 1 0 auto;
  width: min(100%, 1540px);
  margin: 0 auto;
  padding-inline: clamp(12px, 2.2vw, 28px);
}
.app-main__content--bare {
  padding-inline: 0 !important;
  width: 100% !important;
  max-width: 100% !important;
}

.app-route-frame {
  min-height: calc(100dvh - 132px);
}

.app-logo {
  height: 36px;
  width: auto;
  transition: transform 0.2s ease;
  
  &:hover {
    transform: scale(1.05);
  }
}

.app-title {
  font-weight: $font-weight-bold;
  font-size: $font-size-lg;
  color: $primary-base;
}

.text-inherit {
  color: inherit;
}

.search-wrapper {
  flex: 0 1 500px;
  max-width: 500px;
  margin: 0 $spacing-lg;
}

.auth-buttons {
  display: flex;
  gap: $spacing-sm;
  align-items: center;
}

.app-language-toggle {
  min-width: 112px;
}

.app-language-toggle :deep(.v-btn) {
  min-width: 48px;
  text-transform: none;
  letter-spacing: 0.02em;
  font-weight: 600;
}

@media (max-width: 599px) {
  .app-bar :deep(.v-toolbar-title) {
    flex: 0 0 auto;
    margin-inline-start: 8px;
  }

  .app-logo {
    height: 30px;
    max-width: 120px;
  }

  .app-language-toggle {
    min-width: 0;
    margin-right: 4px !important;
  }

  // 44px tap target on phones (#303); 36px was under R4.
  .app-language-toggle :deep(.v-btn) {
    min-width: 44px;
    padding-inline: 6px;
  }

  .auth-buttons {
    gap: 2px;
    padding-right: 4px;
  }
}

.public-marketing-nav {
  display: flex;
  align-items: center;
  gap: 6px;
}

.public-marketing-nav__item {
  font-weight: 600;
  letter-spacing: 0.01em;
  border-radius: 999px;
  padding-inline: 14px;
}

// Notification Menu
.notification-menu {
  border-radius: $border-radius-md;
  overflow: hidden;
}

.notification-item {
  transition: $transition-base;
  
  &:hover {
    background-color: color-mix(in srgb, $primary-base 4%, transparent);
  }
}

.notification-unread {
  background-color: color-mix(in srgb, $primary-base 8%, transparent);
}

// User Menu
.user-menu {
  border-radius: $border-radius-md;
  overflow: hidden;
}

.user-info-item {
  background-color: color-mix(in srgb, $primary-base 4%, transparent);
}

.menu-item {
  transition: $transition-base;
  
  &:hover {
    background-color: color-mix(in srgb, $primary-base 4%, transparent);
  }
}

// Screenshot Upload Styles
.screenshot-section {
  margin-top: $spacing-md;
}

.upload-area {
  border: 2px dashed color-mix(in srgb, $primary-base 30%, transparent);
  border-radius: $border-radius-md;
  transition: $transition-base;
  cursor: pointer;

  &:hover {
    border-color: $primary-base;
    background-color: color-mix(in srgb, $primary-base 4%, transparent);
  }
}

.preview-container {
  position: relative;
}

.preview-card {
  position: relative;
  overflow: hidden;

  .remove-btn {
    position: absolute;
    top: $spacing-sm;
    right: $spacing-sm;
    z-index: 1;
  }
}
</style>

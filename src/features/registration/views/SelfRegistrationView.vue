<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import { useRegistrationStore } from '@/stores/registrations';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { PLAYER_IDENTITY_V2 } from '@/config/featureFlags';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import { usePlayerCandidatePicker } from '@/composables/usePlayerCandidatePicker';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import { mapPublicTournament } from '@/services/apiMappers';
import BrandIconBadge from '@/components/common/BrandIconBadge.vue';
import PlayerCandidateSuggestions from '@/components/players/PlayerCandidateSuggestions.vue';
import { logger } from '@/utils/logger';
import type { Category, Tournament } from '@/types';

const route = useRoute();
const tournamentStore = useTournamentStore();
const registrationStore = useRegistrationStore();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();

/** What the form needs of a category: the staff view or the public read model. */
type RegistrableCategory = Pick<Category, 'id' | 'name' | 'type'>;

const tournamentId = computed(() => route.params.tournamentId as string);
// A player has no staff role, so the tournament usually comes from the public read model (no settings there).
const publicTournament = ref<Tournament | null>(null);
const publicCategories = ref<RegistrableCategory[]>([]);
const staffTournament = computed(() =>
  tournamentStore.currentTournament?.id === tournamentId.value ? tournamentStore.currentTournament : null
);
const tournament = computed(() => staffTournament.value ?? publicTournament.value);
const categories = computed<RegistrableCategory[]>(() =>
  staffTournament.value ? tournamentStore.categories : publicCategories.value
);

usePublicPageMetadata({
  title: 'Tournament Registration',
  description: 'Register for this CourtMastr tournament and reserve your event categories.',
  canonicalPath: `/tournaments/${tournamentId.value}/register`,
  noIndex: true,
});

const { loading, execute } = useAsyncOperation<void>();
const submitted = ref(false);
/** Whether the server put any of the new registrations on the approval queue. */
const pendingApproval = ref(false);

// Form
const firstName = ref('');
const lastName = ref('');
const email = ref('');
const phone = ref('');
const selectedCategories = ref<string[]>([]);
const partnerName = ref('');
const partnerEmail = ref('');
const {
  candidates,
  selectedCandidate,
  isLoading: candidatesLoading,
  search: searchCandidates,
  selectExisting,
  selectCreateNew,
  reset: resetCandidates,
} = usePlayerCandidatePicker();
const {
  candidates: partnerCandidates,
  selectedCandidate: partnerSelectedCandidate,
  isLoading: partnerCandidatesLoading,
  search: searchPartnerCandidates,
  selectExisting: selectExistingPartner,
  selectCreateNew: selectCreateNewPartner,
  reset: resetPartnerCandidates,
} = usePlayerCandidatePicker();

const isRegistrationOpen = computed(() => {
  if (!tournament.value) return false;
  if (tournament.value.status !== 'registration') return false;
  // The public read model has no settings: the server enforces allowSelfRegistration on submit.
  return staffTournament.value ? staffTournament.value.settings.allowSelfRegistration : true;
});

const doublesCategories = computed(() => {
  return selectedCategories.value.filter((catId) => {
    const cat = categories.value.find((c) => c.id === catId);
    return cat?.type === 'doubles' || cat?.type === 'mixed_doubles';
  });
});

const needsPartner = computed(() => doublesCategories.value.length > 0);

const loadPublicTournament = async (): Promise<void> => {
  const slug = await resolveSlugForTournamentId(tournamentId.value);
  if (!slug) return;
  const result = await fetchPublicTournament(slug);
  if (result.kind !== 'fresh') return;
  publicTournament.value = mapPublicTournament(result.data);
  publicCategories.value = result.data.categories.map((c) => ({ id: c.id, name: c.name, type: c.type ?? 'singles' }));
};

/** Set when neither view of the tournament could be read: the page shows a message instead of a spinner. */
const loadFailed = ref(false);

/** Staff of this tournament can read the staff view (settings included); everyone else uses the public read model. */
const hasStaffRole = (): boolean =>
  authStore.isSuperAdmin || authStore.tournamentRole(tournamentId.value) !== null || authStore.orgMemberships.some((o) => o.role === 'admin');

onMounted(async () => {
  if (hasStaffRole()) {
    try {
      await tournamentStore.fetchTournament(tournamentId.value);
      return;
    } catch (err) {
      // An org admin of another club has no rights here: fall through to the public view.
      logger.warn('Tournament details unavailable for self-registration, using the public view', err);
    }
  }
  try {
    await loadPublicTournament();
  } catch (publicErr) {
    logger.error('Error loading the public tournament for self-registration:', publicErr);
  }
  if (!tournament.value) loadFailed.value = true;
});

function parseFullName(value: string): { firstName: string; lastName: string } | null {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  const [firstName, ...lastNameParts] = parts;
  return {
    firstName,
    lastName: lastNameParts.join(' '),
  };
}

async function searchPrimaryPlayerCandidates(): Promise<void> {
  if (!PLAYER_IDENTITY_V2) return;

  const normalizedFirstName = firstName.value.trim();
  const normalizedLastName = lastName.value.trim();
  const normalizedEmail = email.value.trim();
  const normalizedPhone = phone.value.trim();

  if (!normalizedFirstName || !normalizedLastName || (!normalizedEmail && !normalizedPhone)) {
    resetCandidates();
    return;
  }

  await searchCandidates({
    firstName: normalizedFirstName,
    lastName: normalizedLastName,
    email: normalizedEmail || null,
    phone: normalizedPhone || null,
    userId: authStore.currentUser?.id ?? null,
  });
}

async function searchPartnerPlayerCandidates(): Promise<void> {
  if (!PLAYER_IDENTITY_V2 || !needsPartner.value) return;

  const parsedName = parseFullName(partnerName.value);
  const normalizedEmail = partnerEmail.value.trim();

  if (!parsedName || !normalizedEmail) {
    resetPartnerCandidates();
    return;
  }

  await searchPartnerCandidates({
    firstName: parsedName.firstName,
    lastName: parsedName.lastName,
    email: normalizedEmail,
  });
}

async function submitRegistration() {
  await execute(
    async () => {
      // O19: the signed-in caller is the primary player; the server links their profile. One category per call.
      const parsedPartnerName = needsPartner.value && partnerName.value ? parseFullName(partnerName.value) : null;
      const partner = parsedPartnerName
        ? {
            firstName: parsedPartnerName.firstName,
            lastName: parsedPartnerName.lastName || parsedPartnerName.firstName,
            email: partnerEmail.value.trim() || undefined,
          }
        : undefined;

      for (const categoryId of selectedCategories.value) {
        const category = categories.value.find((c) => c.id === categoryId);
        const isDoubles = category?.type === 'doubles' || category?.type === 'mixed_doubles';
        const registration = await registrationStore.selfRegister(tournamentId.value, {
          categoryId,
          partner: isDoubles ? partner : undefined,
        });
        if (registration.status === 'pending') pendingApproval.value = true;
      }

      submitted.value = true;
      resetCandidates();
      resetPartnerCandidates();
      notificationStore.showToast('success', 'Registration submitted successfully!');
    },
    {
      onError: (err) => {
        logger.error('Error submitting registration:', err);
        notificationStore.showToast('error', 'Failed to submit registration');
      }
    },
    'Failed to submit registration'
  );
}

function formatDate(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}
</script>

<template>
  <v-container>
    <v-row justify="center">
      <v-col
        cols="12"
        md="8"
        lg="6"
      >
        <!-- Tournament Info -->
        <v-card
          v-if="tournament"
          class="mb-4"
        >
          <v-card-title class="text-h5">
            {{ tournament.name }}
          </v-card-title>
          <v-card-subtitle>
            {{ formatDate(tournament.startDate) }}
            <span v-if="tournament.location"> | {{ tournament.location }}</span>
          </v-card-subtitle>
          <v-card-text v-if="tournament.description">
            {{ tournament.description }}
          </v-card-text>
        </v-card>

        <!-- Registration Closed -->
        <v-card
          v-if="tournament && !isRegistrationOpen"
          class="registration-closed mb-4"
          elevation="0"
        >
          <v-card-text class="pa-5 pa-sm-6">
            <div class="d-flex flex-column flex-sm-row ga-4 align-sm-center">
              <BrandIconBadge
                icon="mdi-calendar-remove-outline"
                tone="secondary"
                :size="52"
                :icon-size="24"
              />
              <div class="flex-grow-1">
                <h2 class="text-h6 font-weight-bold mb-1">
                  Registration is currently closed
                </h2>
                <p class="text-body-2 text-medium-emphasis mb-0">
                  Entries are no longer being accepted for this event. You can still follow live progress and check in if enabled.
                </p>
              </div>
            </div>

            <div class="d-flex flex-wrap ga-2 mt-5">
              <v-btn
                color="primary"
                :to="`/tournaments/${tournamentId}/schedule`"
              >
                View Schedule
              </v-btn>
              <v-btn
                variant="outlined"
                :to="`/tournaments/${tournamentId}/bracket`"
              >
                View Bracket
              </v-btn>
              <v-btn
                v-if="tournament.settings.allowSelfRegistration"
                variant="text"
                :to="`/tournaments/${tournamentId}/self-checkin`"
              >
                Self Check-In
              </v-btn>
            </div>
          </v-card-text>
        </v-card>

        <!-- Success Message -->
        <v-card
          v-else-if="submitted"
          class="text-center py-8"
        >
          <v-icon
            size="64"
            color="success"
          >
            mdi-check-circle
          </v-icon>
          <h2 class="text-h5 font-weight-bold mt-4">
            Registration Submitted!
          </h2>
          <p class="text-body-1 text-grey mt-2">
            {{ pendingApproval
              ? 'Your registration is pending approval. You will be notified once approved.'
              : 'Your registration has been confirmed.' }}
          </p>
          <v-btn
            color="primary"
            class="mt-4"
            :to="`/tournaments/${tournamentId}/bracket`"
          >
            View Tournament
          </v-btn>
        </v-card>

        <!-- Registration Form -->
        <v-card v-else-if="isRegistrationOpen">
          <v-card-title>Register for Tournament</v-card-title>
          <v-card-text>
            <v-form @submit.prevent="submitRegistration">
              <h3 class="text-subtitle-1 font-weight-bold mb-3">
                Your Information
              </h3>

              <v-row>
                <v-col cols="6">
                  <v-text-field
                    v-model="firstName"
                    label="First Name"
                    required
                  />
                </v-col>
                <v-col cols="6">
                  <v-text-field
                    v-model="lastName"
                    label="Last Name"
                    required
                  />
                </v-col>
              </v-row>

              <v-text-field
                v-model="email"
                label="Email"
                type="email"
                required
                @blur="searchPrimaryPlayerCandidates"
              />

              <v-text-field
                v-model="phone"
                label="Phone (optional)"
                @blur="searchPrimaryPlayerCandidates"
              />
              <PlayerCandidateSuggestions
                v-if="PLAYER_IDENTITY_V2 && (candidatesLoading || candidates.length > 0)"
                :candidates="candidates"
                :selected-player-id="selectedCandidate"
                :is-loading="candidatesLoading"
                class="mb-4"
                @select-existing="selectExisting"
                @create-new="selectCreateNew"
              />

              <v-divider class="my-4" />

              <h3 class="text-subtitle-1 font-weight-bold mb-3">
                Select Categories
              </h3>

              <v-checkbox
                v-for="category in categories"
                :key="category.id"
                v-model="selectedCategories"
                :value="category.id"
                :label="category.name"
                hide-details
                density="compact"
              />

              <template v-if="needsPartner">
                <v-divider class="my-4" />

                <h3 class="text-subtitle-1 font-weight-bold mb-3">
                  Partner Information
                </h3>
                <p class="text-body-2 text-grey mb-4">
                  You selected doubles categories. Please provide your partner's information.
                </p>

                <v-text-field
                  v-model="partnerName"
                  label="Partner's Full Name"
                  required
                  @blur="searchPartnerPlayerCandidates"
                />

                <v-text-field
                  v-model="partnerEmail"
                  label="Partner's Email (optional)"
                  type="email"
                  @blur="searchPartnerPlayerCandidates"
                />
                <PlayerCandidateSuggestions
                  v-if="PLAYER_IDENTITY_V2 && (partnerCandidatesLoading || partnerCandidates.length > 0)"
                  :candidates="partnerCandidates"
                  :selected-player-id="partnerSelectedCandidate"
                  :is-loading="partnerCandidatesLoading"
                  class="mb-4"
                  @select-existing="selectExistingPartner"
                  @create-new="selectCreateNewPartner"
                />
              </template>

              <v-btn
                type="submit"
                color="primary"
                size="large"
                block
                class="mt-6"
                :loading="loading"
                :disabled="!firstName || !lastName || !email || selectedCategories.length === 0"
              >
                Submit Registration
              </v-btn>
            </v-form>
          </v-card-text>
        </v-card>

        <!-- Not available: private, not published, or not found -->
        <v-card
          v-else-if="loadFailed"
          class="text-center py-8"
        >
          <v-card-text>
            <h2 class="text-h6 font-weight-bold mb-2">
              Registration is not available
            </h2>
            <p class="text-body-2 text-medium-emphasis mb-4">
              This tournament is private, not published yet, or does not exist.
            </p>
            <v-btn
              color="primary"
              to="/tournaments"
            >
              Back to tournaments
            </v-btn>
          </v-card-text>
        </v-card>

        <!-- Loading -->
        <v-card
          v-else
          class="text-center py-8"
        >
          <v-progress-circular
            indeterminate
            color="primary"
          />
        </v-card>
      </v-col>
    </v-row>
  </v-container>
</template>

<style scoped>
.registration-closed {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.08);
  border-radius: 20px;
  background:
    linear-gradient(136deg, rgba(var(--v-theme-surface), 0.96) 0%, rgba(247, 251, 255, 0.95) 54%, rgba(246, 252, 246, 0.94) 100%);
}
</style>

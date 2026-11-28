<script setup lang="ts">
import { ref, computed, onMounted, reactive } from 'vue';
import { useRoute } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import { useRegistrationStore } from '@/stores/registrations';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { useAsyncOperation } from '@/composables/useAsyncOperation';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import { isApiErrorWith } from '@/services/api';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import { mapPublicTournament } from '@/services/apiMappers';
import BrandIconBadge from '@/components/common/BrandIconBadge.vue';
import { logger } from '@/utils/logger';
import { formatMatchDay } from '@/utils/dateTime';
import type { Category, Tournament } from '@/types';

const route = useRoute();
const tournamentStore = useTournamentStore();
const registrationStore = useRegistrationStore();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();

/** What the form needs of a category: the staff view or the public read model. */
type RegistrableCategory = Pick<Category, 'id' | 'name' | 'type'>;

/** The partner named for one doubles event. */
interface PartnerInput {
  name: string;
  email: string;
}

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
/** The event names of the entries sent, for the success page. */
const submittedEventNames = ref<string[]>([]);
/** Set after a submit attempt, so field errors show only once the player has tried. */
const attempted = ref(false);

// The server takes the player's name and email from the signed-in profile (O19): they are shown, not sent.
const nameParts = computed(() => {
  const parts = (authStore.currentUser?.displayName ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? '', last: parts.slice(1).join(' ') };
});
const firstName = computed(() => nameParts.value.first);
const lastName = computed(() => nameParts.value.last);
const email = computed(() => authStore.currentUser?.email ?? '');

const selectedCategories = ref<string[]>([]);
/** One partner per doubles event, keyed by category ID. */
const partners = reactive<Record<string, PartnerInput>>({});

/**
 * Events the server said need a partner (422 PARTNER_REQUIRED) although the form had them as singles: the public
 * read model can lack a category's type, and the server counts every non-singles event as a pairs event (Item 22).
 */
const pairedByServer = ref<string[]>([]);
/** A partner error the server returned, per category, shown until a partner is named. */
const partnerServerErrors = reactive<Record<string, string>>({});
/** Events already entered by an earlier, partly failed submit: never sent twice. */
const sentCategoryIds = ref<string[]>([]);
const sentEventNames = ref<string[]>([]);

const isDoublesCategory = (category: RegistrableCategory | undefined): boolean =>
  category?.type === 'doubles' || category?.type === 'mixed_doubles' || (category ? pairedByServer.value.includes(category.id) : false);

const partnerFor = (categoryId: string): PartnerInput => {
  if (!partners[categoryId]) partners[categoryId] = { name: '', email: '' };
  return partners[categoryId];
};

const isSelected = (categoryId: string): boolean => selectedCategories.value.includes(categoryId);

const isRegistrationOpen = computed(() => {
  if (!tournament.value) return false;
  if (tournament.value.status !== 'registration') return false;
  // The public read model has no settings: the server enforces allowSelfRegistration on submit.
  return staffTournament.value ? staffTournament.value.settings.allowSelfRegistration : true;
});

const categoryError = computed(() =>
  attempted.value && selectedCategories.value.length === 0 ? 'Choose at least one event.' : ''
);

const partnerError = (categoryId: string): string => {
  if (partnerFor(categoryId).name.trim()) return '';
  return partnerServerErrors[categoryId] ?? (attempted.value ? "Enter your partner's name." : '');
};

const formProblem = computed((): boolean => {
  if (selectedCategories.value.length === 0) return true;
  return selectedCategories.value.some((id) => {
    const category = categories.value.find((c) => c.id === id);
    return isDoublesCategory(category) && !partnerFor(id).name.trim();
  });
});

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

const parseFullName = (value: string): { firstName: string; lastName: string } | null => {
  const parts = value.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const [first, ...rest] = parts;
  return { firstName: first, lastName: rest.join(' ') };
};

const partnerPayload = (categoryId: string): { firstName: string; lastName: string; email?: string } | undefined => {
  const input = partnerFor(categoryId);
  const parsed = parseFullName(input.name);
  if (!parsed) return undefined;
  return {
    firstName: parsed.firstName,
    lastName: parsed.lastName || parsed.firstName,
    email: input.email.trim() || undefined,
  };
};

const submitRegistration = async (): Promise<void> => {
  attempted.value = true;
  if (formProblem.value) return;
  try {
    await execute(
      async () => {
        // O19: the signed-in caller is the primary player; the server links their profile. One category per call.
        for (const categoryId of selectedCategories.value) {
          if (sentCategoryIds.value.includes(categoryId)) continue;
          const category = categories.value.find((c) => c.id === categoryId);
          const eventName = category?.name ?? 'This event';
          try {
            const registration = await registrationStore.selfRegister(tournamentId.value, {
              categoryId,
              partner: isDoublesCategory(category) ? partnerPayload(categoryId) : undefined,
            });
            if (registration.status === 'pending') pendingApproval.value = true;
          } catch (err) {
            if (!isApiErrorWith(err, { code: 'PARTNER_REQUIRED' })) throw err;
            // A pairs event: show the partner fields with the reason, and let the player send again.
            if (!pairedByServer.value.includes(categoryId)) pairedByServer.value = [...pairedByServer.value, categoryId];
            partnerServerErrors[categoryId] = `${eventName} is for pairs. Enter your partner's name.`;
            notificationStore.showToast('error', `Add your partner for ${eventName}, then send your entry again.`);
            return;
          }
          sentCategoryIds.value = [...sentCategoryIds.value, categoryId];
          sentEventNames.value = [...sentEventNames.value, eventName];
        }

        submittedEventNames.value = sentEventNames.value;
        submitted.value = true;
        notificationStore.showToast('success', 'Entry sent.');
      },
      {
        onError: (err) => {
          logger.error('Error submitting registration:', err);
          notificationStore.showToast('error', 'Could not send your entry. Try again.');
        }
      },
      'Could not send your entry'
    );
  } catch (err) {
    // Already logged and shown by onError above; caught here so it is not an unhandled component error.
    logger.debug('Self-registration submit failed:', err);
  }
};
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
            {{ formatMatchDay(tournament.startDate) }}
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
          data-testid="self-registration-success"
        >
          <v-icon
            size="64"
            color="success"
          >
            mdi-check-circle
          </v-icon>
          <h2 class="text-h5 font-weight-bold mt-4">
            Entry sent
          </h2>
          <ul class="self-registration__events text-body-1 mt-3">
            <li
              v-for="name in submittedEventNames"
              :key="name"
            >
              {{ name }}
            </li>
          </ul>
          <p class="text-body-1 text-medium-emphasis mt-2">
            {{ pendingApproval
              ? 'The organizer will confirm your entry.'
              : 'Your entry is confirmed.' }}
          </p>
          <v-btn
            color="primary"
            class="mt-4"
            to="/dashboard"
          >
            My dashboard
          </v-btn>
        </v-card>

        <!-- Registration Form -->
        <v-card v-else-if="isRegistrationOpen">
          <v-card-title>Enter this tournament</v-card-title>
          <v-card-text>
            <v-form @submit.prevent="submitRegistration">
              <h3 class="text-subtitle-1 font-weight-bold mb-3">
                Your details
              </h3>

              <v-row>
                <v-col
                  cols="12"
                  sm="6"
                >
                  <v-text-field
                    :model-value="firstName"
                    label="First name"
                    variant="outlined"
                    readonly
                    hint="From your account"
                    persistent-hint
                  />
                </v-col>
                <v-col
                  cols="12"
                  sm="6"
                >
                  <v-text-field
                    :model-value="lastName"
                    label="Last name"
                    variant="outlined"
                    readonly
                    hint="From your account"
                    persistent-hint
                  />
                </v-col>
              </v-row>

              <v-text-field
                :model-value="email"
                label="Email"
                type="email"
                variant="outlined"
                readonly
                hint="From your account"
                persistent-hint
                class="mt-2"
              />

              <v-divider class="my-4" />

              <h3 class="text-subtitle-1 font-weight-bold mb-1">
                Events
              </h3>
              <p
                v-if="categoryError"
                class="text-body-2 text-error mb-2"
                role="alert"
              >
                {{ categoryError }}
              </p>

              <div
                v-for="category in categories"
                :key="category.id"
                class="self-registration__event"
              >
                <v-checkbox
                  v-model="selectedCategories"
                  :value="category.id"
                  :label="category.name"
                  hide-details
                  density="comfortable"
                />
                <div
                  v-if="isDoublesCategory(category) && isSelected(category.id)"
                  class="self-registration__partner"
                >
                  <v-text-field
                    v-model="partnerFor(category.id).name"
                    label="Partner's name"
                    variant="outlined"
                    :error-messages="partnerError(category.id)"
                  />
                  <v-text-field
                    v-model="partnerFor(category.id).email"
                    label="Partner's email (optional)"
                    type="email"
                    variant="outlined"
                    hint="Your partner gets the entry on their account if the email matches."
                    persistent-hint
                  />
                </div>
              </div>

              <v-btn
                type="submit"
                color="primary"
                size="large"
                block
                class="mt-6"
                :loading="loading"
              >
                Submit entry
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
  background: rgb(var(--v-theme-surface));
}

.self-registration__partner {
  display: grid;
  gap: 8px;
  padding: 8px 0 16px 40px;
}

.self-registration__events {
  list-style: none;
  padding: 0;
}

@media (max-width: 600px) {
  .self-registration__partner {
    padding-left: 0;
  }
}
</style>

<script setup lang="ts">
import { ref, computed, toRaw } from 'vue';
import { useRouter } from 'vue-router';
import { useTournamentStore } from '@/stores/tournaments';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { CATEGORY_TEMPLATES, CATEGORY_TYPE_LABELS, CATEGORY_GENDER_LABELS, SCORING_PRESETS, type TournamentFormat, type TournamentSettings } from '@/types';
import {
  DEFAULT_RANKING_PRESET,
  DEFAULT_RANKING_PROGRESSION,
} from '@courtmastr/domain';
import { logger } from '@/utils/logger';

const categoryTypeItems = Object.entries(CATEGORY_TYPE_LABELS).map(([value, title]) => ({ value, title }));
const categoryGenderItems = Object.entries(CATEGORY_GENDER_LABELS).map(([value, title]) => ({ value, title }));

const router = useRouter();
const tournamentStore = useTournamentStore();
const authStore = useAuthStore();
const notificationStore = useNotificationStore();

// Form state
const currentStep = ref(1);
const loading = ref(false);

// Basic info
const name = ref('');
const description = ref('');
const location = ref('');
const startDate = ref('');
const endDate = ref('');
const registrationDeadline = ref('');

// Tournament format is configured later at category level
const DEFAULT_TOURNAMENT_FORMAT: TournamentFormat = 'single_elimination';
const selectedCategories = ref<string[]>([]);
const customCategories = ref<{ name: string; type: string; gender: string }[]>([]);

// Tournament settings
const settings = ref<TournamentSettings>({
  minRestTimeMinutes: 15,
  matchDurationMinutes: 30,
  allowSelfRegistration: true,
  requireApproval: true,
  // Badminton scoring defaults
  gamesPerMatch: 3,
  pointsToWin: 21,
  mustWinBy: 2,
  maxPoints: 30,
  rankingPresetDefault: DEFAULT_RANKING_PRESET,
  progressionModeDefault: DEFAULT_RANKING_PROGRESSION,
});

// Scoring format (#304): asked in Settings, applied to the badminton scoring fields above.
const SCORING_FORMAT_OPTIONS = [
  { title: '3 games to 21, rally point (BWF)', value: 'badminton_standard' },
  { title: '1 game to 21, rally point', value: 'badminton_single_game' },
  { title: '3 games to 15, rally point', value: 'badminton_short' },
];
const scoringFormat = ref('badminton_standard');
const applyScoringFormat = (key: string): void => {
  const preset = SCORING_PRESETS[key];
  if (!preset) return;
  scoringFormat.value = key;
  settings.value = {
    ...settings.value,
    gamesPerMatch: preset.gamesPerMatch,
    pointsToWin: preset.pointsToWin,
    mustWinBy: preset.mustWinBy,
    maxPoints: preset.maxPoints,
  };
};

// Courts
const courts = ref<{ name: string; number: number }[]>([
  { name: 'Court 1', number: 1 },
]);

const categoryOptions = CATEGORY_TEMPLATES.map((cat, index) => ({
  value: index.toString(),
  title: cat.name,
  subtitle: `${cat.type} - ${cat.gender}`,
}));

const steps = [
  { title: 'Basic Info', icon: 'mdi-information' },
  { title: 'Categories', icon: 'mdi-tag-multiple' },
  { title: 'Courts', icon: 'mdi-grid' },
  { title: 'Settings', icon: 'mdi-cog' },
];

const endDateError = computed(() => {
  if (!startDate.value || !endDate.value) return '';
  const start = new Date(startDate.value);
  const end = new Date(endDate.value);
  if (end < start) {
    return 'End date must be on or after the start date.';
  }
  return '';
});

const registrationDeadlineError = computed(() => {
  if (!startDate.value || !registrationDeadline.value) return '';
  const start = new Date(startDate.value);
  const deadline = new Date(registrationDeadline.value);
  if (deadline > start) {
    return 'Registration deadline must be before start date';
  }
  return '';
});

const dateError = computed(() => {
  if (endDateError.value) {
    return endDateError.value;
  }

  if (registrationDeadlineError.value) {
    return registrationDeadlineError.value;
  }

  return '';
});


const endDateErrorMessages = computed(() => {
  return endDateError.value ? [endDateError.value] : [];
});

const registrationDeadlineErrorMessages = computed(() => {
  return registrationDeadlineError.value ? [registrationDeadlineError.value] : [];
});

const isStep1Valid = computed(() => {
  return name.value.length >= 3 && startDate.value && endDate.value && !dateError.value;
});

const isStep2Valid = computed(() => {
  return selectedCategories.value.length > 0 || customCategories.value.length > 0;
});

const isStep3Valid = computed(() => {
  return courts.value.length > 0;
});

const canContinue = computed(() => {
  if (currentStep.value === 1) return isStep1Valid.value;
  if (currentStep.value === 2) return isStep2Valid.value;
  if (currentStep.value === 3) return isStep3Valid.value;
  return true;
});

const continueDisabledReason = computed(() => {
  if (currentStep.value === 1 && !isStep1Valid.value) {
    return 'Complete basic info before continuing.';
  }
  if (currentStep.value === 2 && !isStep2Valid.value) {
    return 'Add at least one category to continue.';
  }
  if (currentStep.value === 3 && !isStep3Valid.value) {
    return 'Add at least one court before continuing.';
  }
  return '';
});

function addCourt() {
  const nextNumber = courts.value.length + 1;
  courts.value.push({ name: `Court ${nextNumber}`, number: nextNumber });
}

function removeCourt(index: number) {
  courts.value.splice(index, 1);
  // Renumber courts
  courts.value.forEach((court, i) => {
    court.number = i + 1;
    if (court.name.startsWith('Court ')) {
      court.name = `Court ${i + 1}`;
    }
  });
}

function addCustomCategory() {
  customCategories.value.push({
    name: '',
    type: 'singles',
    gender: 'open',
  });
}

function removeCustomCategory(index: number) {
  customCategories.value.splice(index, 1);
}

// A failed submit keeps what it saved (QA-01): the retry reuses this draft and adds only the missing pieces.
const draftTournamentId = ref<string | null>(null);
const savedParts = new Set<string>();

async function createTournament() {
  if (!authStore.currentUser) {
    logger.debug('[createTournament] No current user, aborting');
    return;
  }

  if (loading.value) {
    logger.debug('[createTournament] Already loading, aborting');
    return;
  }

  // Validate required fields
  logger.debug('[createTournament] Validating fields:', {
    name: name.value, 
    startDate: startDate.value, 
    endDate: endDate.value,
    selectedCategories: selectedCategories.value,
    customCategories: customCategories.value
  });
  
  if (!name.value || !startDate.value || !endDate.value) {
    logger.debug('[createTournament] Missing required fields');
    notificationStore.showToast('error', 'Please fill in all required fields');
    loading.value = false;
    return;
  }

  // Validate that at least one category is selected
  if (selectedCategories.value.length === 0 && customCategories.value.filter(c => c.name).length === 0) {
    logger.debug('[createTournament] No categories selected');
    notificationStore.showToast('error', 'Please select at least one category');
    loading.value = false;
    return;
  }

  loading.value = true;

  // A slow save keeps the button busy: unlocking it mid-save let a second click create a second tournament (QA-01).
  const timeoutId = setTimeout(() => {
    logger.error('[createTournament] Tournament creation is taking long');
    notificationStore.showToast('info', 'Still saving the tournament. Please wait.');
  }, 15000);

  try {
    logger.debug('[createTournament] Starting tournament creation...');

    // Create tournament
    logger.debug('[createTournament] About to call tournamentStore.createTournament...');
    logger.debug('[createTournament] Data:', {
      name: name.value,
      sport: 'badminton',
      format: DEFAULT_TOURNAMENT_FORMAT,
      status: 'draft',
      startDate: startDate.value,
      endDate: endDate.value,
      createdBy: authStore.currentUser?.id,
    });
    
    // Build tournament data, omitting undefined/null values
    // Use toRaw to convert Vue proxies to plain objects for Firestore
    // Append time strings to force local-time parsing (bare "YYYY-MM-DD" parses as UTC midnight)
    const startDateObj = new Date(startDate.value + 'T00:00:00');
    const endDateObj = new Date(endDate.value + 'T23:59:59');

    if (isNaN(startDateObj.getTime()) || isNaN(endDateObj.getTime())) {
      throw new Error('Invalid date format');
    }

    const tournamentData: any = {
      name: name.value,
      sport: 'badminton',
      format: DEFAULT_TOURNAMENT_FORMAT,
      status: 'draft',
      startDate: startDateObj,
      endDate: endDateObj,
      settings: { ...toRaw(settings.value) },
      createdBy: authStore.currentUser.id,
      organizerIds: [authStore.currentUser.id],
    };

    // Only add optional fields if they have values
    if (description.value) {
      tournamentData.description = description.value;
    }
    if (location.value) {
      tournamentData.location = location.value;
    }
    if (registrationDeadline.value) {
      tournamentData.registrationDeadline = new Date(registrationDeadline.value);
    }

    logger.debug('[createTournament] About to call store...');
    const startTime = Date.now();
    const tournamentId = draftTournamentId.value ?? await tournamentStore.createTournament(tournamentData);
    draftTournamentId.value = tournamentId;
    logger.debug(`[createTournament] Store call completed in ${Date.now() - startTime}ms`);
    logger.debug('[createTournament] Tournament created:', tournamentId);

    // Add selected predefined categories
    logger.debug('[createTournament] Adding categories... selectedCategories:', selectedCategories.value);
    if (selectedCategories.value.length === 0) {
      logger.debug('[createTournament] WARNING: No categories selected!');
    }

    // One write at a time: parallel creates condition on the same tournament item and cancel each other
    // (409 CONCURRENT_MODIFICATION), which left a draft with some categories and no courts (QA-01).
    const saveOnce = async (key: string, save: () => Promise<unknown>): Promise<void> => {
      if (savedParts.has(key)) return;
      await save();
      savedParts.add(key);
    };
    for (const index of selectedCategories.value) {
      const template = CATEGORY_TEMPLATES[parseInt(index)];
      await saveOnce(`category:${template.name}`, () => tournamentStore.addCategory(tournamentId, { ...template, status: 'setup' }));
    }
    for (const customCat of customCategories.value.filter((cat) => cat.name)) {
      await saveOnce(`custom:${customCat.name}|${customCat.type}|${customCat.gender}`, () => tournamentStore.addCategory(tournamentId, {
        name: customCat.name,
        type: customCat.type as 'singles' | 'doubles' | 'mixed_doubles',
        gender: customCat.gender as 'men' | 'women' | 'mixed' | 'open',
        ageGroup: 'open',
        format: DEFAULT_TOURNAMENT_FORMAT,
        seedingEnabled: true,
        status: 'setup',
      }));
    }
    logger.debug('[createTournament] Categories added');

    for (const court of courts.value) {
      await saveOnce(`court:${court.number}`, () => tournamentStore.addCourt(tournamentId, {
        name: court.name,
        number: court.number,
        status: 'available',
      }));
    }
    logger.debug('[createTournament] Courts added');

    // The creator's organizer membership exists only on the server until /me is read again; without it the
    // router guard sends them away with "That page is for tournament staff." (T-11).
    try {
      await authStore.refreshMe();
    } catch (refreshError) {
      logger.error('[createTournament] Could not refresh memberships after creating the tournament:', refreshError);
    }

    logger.debug('[createTournament] Showing success toast and navigating...');
    notificationStore.showToast('success', 'Tournament created.');
    await router.push(`/tournaments/${tournamentId}`);
    logger.debug('[createTournament] Navigation complete');
    clearTimeout(timeoutId);
  } catch (error: any) {
    logger.error('[createTournament] Error creating tournament:', error);
    clearTimeout(timeoutId);
    const errorMessage = error?.message || error?.toString() || 'Unknown error';
    notificationStore.showToast(
      'error',
      draftTournamentId.value
        ? `The tournament draft is saved but setup is incomplete: ${errorMessage}. Press Create again to add the rest.`
        : `Failed to create tournament: ${errorMessage}`,
    );
  } finally {
    logger.debug('[createTournament] Finally block - setting loading to false');
    loading.value = false;
  }
}

function nextStep() {
  if (currentStep.value < steps.length) {
    currentStep.value++;
  }
}

function prevStep() {
  if (currentStep.value > 1) {
    currentStep.value--;
  }
}

async function handleSubmit() {
  logger.debug(`[handleSubmit] Called, currentStep: ${currentStep.value}, steps.length: ${steps.length}, loading: ${loading.value}`);
  
  // Prevent double submission
  if (loading.value) {
    logger.debug('[handleSubmit] Already loading, ignoring duplicate submit');
    return;
  }

  if (currentStep.value < steps.length) {
    logger.debug('[handleSubmit] Advancing to next step');
    nextStep();
    return;
  }

  logger.debug('[handleSubmit] On final step, calling createTournament');
  try {
    await createTournament();
    logger.debug('[handleSubmit] createTournament completed');
  } catch (err) {
    logger.error('[handleSubmit] Failed to create tournament:', err);
  }
  logger.debug('[handleSubmit] Finished');
}
</script>

<template>
  <v-container>
    <v-row justify="center">
      <v-col
        cols="12"
        lg="8"
      >
        <!-- Header -->
        <div class="d-flex align-center mb-6">
          <v-btn
            icon="mdi-arrow-left"
            variant="text"
            aria-label="Back to tournament list"
            @click="router.back()"
          />
          <div class="ml-2">
            <h1 class="text-h5 font-weight-bold">
              Create Tournament
            </h1>
            <p class="text-body-2 text-grey">
              Set up a new badminton tournament
            </p>
          </div>
        </div>

        <!-- Stepper -->
        <form @submit.prevent="handleSubmit">
          <v-stepper
            v-model="currentStep"
            alt-labels
            class="create-stepper"
          >
            <v-stepper-header>
              <template
                v-for="(step, index) in steps"
                :key="index"
              >
                <v-stepper-item
                  :value="index + 1"
                  :title="step.title"
                  :icon="step.icon"
                  :complete="currentStep > index + 1"
                />
                <v-divider v-if="index < steps.length - 1" />
              </template>
            </v-stepper-header>

            <v-stepper-window>
              <!-- Step 1: Basic Info -->
              <v-stepper-window-item :value="1">
                <v-card flat>
                  <v-card-text>
                    <v-text-field
                      v-model="name"
                      data-testid="tournament-name"
                      label="Tournament Name"
                      placeholder="e.g., Summer Badminton Championship 2024"
                      required
                    />

                    <v-textarea
                      v-model="description"
                      data-testid="tournament-description"
                      label="Description"
                      placeholder="Brief description of the tournament..."
                      rows="3"
                    />

                    <v-text-field
                      v-model="location"
                      data-testid="tournament-location"
                      label="Location"
                      placeholder="e.g., City Sports Complex"
                      prepend-inner-icon="mdi-map-marker"
                    />

                    <v-row>
                      <v-col
                        cols="12"
                        md="6"
                      >
                        <v-text-field
                          v-model="startDate"
                          data-testid="tournament-start-date"
                          label="Start Date"
                          type="date"
                          required
                        />
                      </v-col>
                      <v-col
                        cols="12"
                        md="6"
                      >
                        <v-text-field
                          v-model="endDate"
                          data-testid="tournament-end-date"
                          label="End Date"
                          type="date"
                          :error-messages="endDateErrorMessages"
                          required
                        />
                      </v-col>
                    </v-row>

                    <v-text-field
                      v-model="registrationDeadline"
                      data-testid="tournament-registration-deadline"
                      label="Registration Deadline (Optional)"
                      type="date"
                      :error-messages="registrationDeadlineErrorMessages"
                    />

                    <!-- Each date error shows once, under its own field (#304). -->
                  </v-card-text>
                </v-card>
              </v-stepper-window-item>

              <!-- Step 2: Categories -->
              <v-stepper-window-item :value="2">
                <v-card flat>
                  <v-card-text>
                    <h3 class="text-subtitle-1 font-weight-bold mb-4">
                      Select Categories
                    </h3>

                    <v-checkbox
                      v-for="option in categoryOptions"
                      :key="option.value"
                      v-model="selectedCategories"
                      :value="option.value"
                      :label="option.title"
                      hide-details
                      density="compact"
                    />

                    <v-divider class="my-4" />

                    <h3 class="text-subtitle-1 font-weight-bold mb-4">
                      Custom Categories
                    </h3>

                    <v-row
                      v-for="(cat, index) in customCategories"
                      :key="index"
                      align="center"
                    >
                      <v-col cols="5">
                        <v-text-field
                          v-model="cat.name"
                          label="Category Name"
                          placeholder="e.g., Under 18 Singles"
                          density="compact"
                          hide-details
                        />
                      </v-col>
                      <v-col cols="3">
                        <v-select
                          v-model="cat.type"
                          :items="categoryTypeItems"
                          item-title="title"
                          item-value="value"
                          label="Type"
                          density="compact"
                          hide-details
                        />
                      </v-col>
                      <v-col cols="3">
                        <v-select
                          v-model="cat.gender"
                          :items="categoryGenderItems"
                          item-title="title"
                          item-value="value"
                          label="Gender"
                          density="compact"
                          hide-details
                        />
                      </v-col>
                      <v-col cols="1">
                        <v-btn
                          icon="mdi-delete"
                          variant="text"
                          color="error"
                          size="small"
                          type="button"
                          :aria-label="`Remove custom category ${index + 1}`"
                          @click="removeCustomCategory(index)"
                        />
                      </v-col>
                    </v-row>

                    <v-btn
                      variant="outlined"
                      prepend-icon="mdi-plus"
                      class="mt-4"
                      type="button"
                      @click="addCustomCategory"
                    >
                      Add Custom Category
                    </v-btn>
                  </v-card-text>
                </v-card>
              </v-stepper-window-item>

              <!-- Step 3: Courts -->
              <v-stepper-window-item :value="3">
                <v-card flat>
                  <v-card-text>
                    <h3 class="text-subtitle-1 font-weight-bold mb-4">
                      Courts
                    </h3>

                    <v-row
                      v-for="(court, index) in courts"
                      :key="index"
                      align="center"
                    >
                      <v-col cols="2">
                        <v-text-field
                          v-model.number="court.number"
                          label="Number"
                          type="number"
                          density="compact"
                          hide-details
                        />
                      </v-col>
                      <v-col cols="9">
                        <v-text-field
                          v-model="court.name"
                          label="Court Name"
                          density="compact"
                          hide-details
                        />
                      </v-col>
                      <v-col cols="1">
                        <v-btn
                          icon="mdi-delete"
                          variant="text"
                          color="error"
                          size="small"
                          type="button"
                          :disabled="courts.length === 1"
                          :aria-label="`Remove court ${index + 1}`"
                          @click="removeCourt(index)"
                        />
                      </v-col>
                    </v-row>

                    <v-btn
                      variant="outlined"
                      prepend-icon="mdi-plus"
                      class="mt-4"
                      type="button"
                      @click="addCourt"
                    >
                      Add Court
                    </v-btn>
                  </v-card-text>
                </v-card>
              </v-stepper-window-item>

              <!-- Step 4: Settings -->
              <v-stepper-window-item :value="4">
                <v-card flat>
                  <v-card-text>
                    <h3 class="text-subtitle-1 font-weight-bold mb-4">
                      Tournament Settings
                    </h3>

                    <v-row>
                      <v-col cols="12">
                        <v-select
                          :model-value="scoringFormat"
                          :items="SCORING_FORMAT_OPTIONS"
                          label="Scoring format"
                          hint="You can change it in tournament settings until scoring starts"
                          persistent-hint
                          data-testid="tournament-scoring-format"
                          @update:model-value="applyScoringFormat"
                        />
                      </v-col>
                      <v-col
                        cols="12"
                        md="6"
                      >
                        <v-text-field
                          v-model.number="settings.minRestTimeMinutes"
                          label="Minimum Rest Time (minutes)"
                          type="number"
                          min="5"
                          max="60"
                          hint="Time between matches for the same player"
                          persistent-hint
                        />
                      </v-col>
                      <v-col
                        cols="12"
                        md="6"
                      >
                        <v-text-field
                          v-model.number="settings.matchDurationMinutes"
                          label="Estimated Match Duration (minutes)"
                          type="number"
                          min="15"
                          max="90"
                          hint="Used for scheduling"
                          persistent-hint
                        />
                      </v-col>
                    </v-row>

                    <v-switch
                      v-model="settings.allowSelfRegistration"
                      label="Allow Self-Registration"
                      hint="Players can register themselves for the tournament"
                      persistent-hint
                      color="primary"
                    />

                    <v-switch
                      v-model="settings.requireApproval"
                      label="Require Admin Approval"
                      hint="Registrations must be approved before being confirmed"
                      persistent-hint
                      color="primary"
                      :disabled="!settings.allowSelfRegistration"
                    />
                  </v-card-text>
                </v-card>
              </v-stepper-window-item>
            </v-stepper-window>

            <!-- Navigation -->
            <v-card-actions class="pa-4 action-bar">
              <v-btn
                v-if="currentStep > 1"
                variant="text"
                type="button"
                @click="prevStep"
              >
                Back
              </v-btn>
              <v-spacer />
              <span
                v-if="currentStep === 2 && continueDisabledReason"
                class="text-body-2 text-medium-emphasis mr-3"
                data-testid="continue-hint"
              >
                {{ continueDisabledReason }}
              </span>
              <v-tooltip
                v-if="currentStep < steps.length"
                :text="continueDisabledReason"
                location="top"
                :disabled="!continueDisabledReason"
              >
                <template #activator="{ props: tooltipProps }">
                  <span v-bind="tooltipProps">
                    <v-btn
                      color="primary"
                      type="button"
                      :disabled="!canContinue"
                      @click="nextStep"
                    >
                      Continue
                    </v-btn>
                  </span>
                </template>
              </v-tooltip>
              <v-btn
                v-else
                color="primary"
                :loading="loading"
                type="submit"
              >
                Create Tournament
              </v-btn>
            </v-card-actions>
          </v-stepper>
        </form>
      </v-col>
    </v-row>
  </v-container>
</template>

<style scoped>
/* Phone: four step labels do not fit side by side, so only the current step shows its label. */
@media (max-width: 599px) {
  .create-stepper :deep(.v-stepper-item:not(.v-stepper-item--selected) .v-stepper-item__content) {
    display: none;
  }
}

.action-bar {
  position: sticky;
  bottom: 0;
  z-index: 2;
  background: rgb(var(--v-theme-surface));
  border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
</style>

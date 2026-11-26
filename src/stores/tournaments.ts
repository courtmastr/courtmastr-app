// Tournament Store — tournaments, settings, lifecycle, members, categories, courts, levels and branding on the
// CourtMastr API (ADR-001 E8). Bracket, schedule and match operations at the end of this file still use Firestore
// until E8 part 2 moves them (see docs/migration/E8_BACKEND_SPLIT.md).
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  db,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  increment,
  Timestamp,
  httpsCallable,
  functions,
} from '@/services/firebase';
import { api, call, collectPages, newIdempotencyKey, toIso, volunteerAuth, type Schema } from '@/services/api';
import { mapCategory, mapCourt, mapTournament } from '@/services/apiMappers';
import { uploadFile } from '@/services/uploads';
import { useMatchScheduler } from '@/composables/useMatchScheduler';
import { useBracketGenerator } from '@/composables/useBracketGenerator';
import { useAuditStore } from '@/stores/audit';
import { useAuthStore } from '@/stores/auth';
import { useOrganizationsStore } from '@/stores/organizations';
import { getTournamentStateIndex } from '@/guards/tournamentState';
import type {
  Tournament,
  TournamentStatus,
  TournamentLifecycleState,
  TournamentSettings,
  TournamentSponsor,
  TournamentVolunteerAccess,
  TournamentVolunteerAccessEntry,
  Category,
  Court,
  Match,
  LevelDefinition,
  LevelEliminationFormat,
  LevelingMode,
  QualifierCutMode,
  VolunteerRole,
} from '@/types';
import { logger } from '@/utils/logger';

const USE_CLOUD_BRACKETS = true; // set to true to test cloud-side bracket generation
const USE_CLOUD_FUNCTION_FOR_SCHEDULE = false;

/** A member of the tournament team (GET /tournaments/{id}/members). */
export interface TournamentTeamMember {
  userId: string;
  displayName?: string;
  role: Schema<'TournamentMemberRole'>;
  isOwner: boolean;
  addedAt?: Date;
}

export interface TournamentBrandingSave {
  /** A new logo to upload, or null to keep the current one. */
  logoFile: File | null;
  removeLogo: boolean;
  /** The sponsors in display order. New sponsors carry a client id that is not on the server yet. */
  sponsors: TournamentSponsor[];
  sponsorLogoFiles: Record<string, File | null | undefined>;
}

const TOURNAMENT_UPDATE_FIELDS = [
  'name', 'description', 'sport', 'format', 'startDate', 'endDate', 'registrationDeadline', 'location', 'timezone',
  'maxParticipants', 'slug',
] as const;

const CATEGORY_FIELDS = [
  'name', 'type', 'gender', 'ageGroup', 'format', 'maxParticipants', 'minParticipants', 'minGamesGuaranteed',
  'seedingEnabled', 'scoringOverrideEnabled', 'scoringConfig', 'eliminationScoringEnabled', 'eliminationScoringConfig',
  'poolGroupCount', 'poolQualifiersPerGroup', 'qualifierCount', 'qualifierCutMode', 'teamsPerPool', 'poolSeedingMethod',
  'levelingEnabled', 'rankingPresetOverride', 'progressionModeOverride', 'order',
] as const;

/** Category fields the API does not accept null for: a null from a form means "leave unchanged". */
const NON_NULLABLE_CATEGORY_FIELDS = new Set<string>([
  'name', 'type', 'gender', 'ageGroup', 'format', 'maxParticipants', 'minParticipants', 'minGamesGuaranteed',
  'seedingEnabled', 'scoringOverrideEnabled', 'eliminationScoringEnabled', 'order', 'status',
]);

const SETTINGS_FIELDS = [
  'minRestTimeMinutes', 'matchDurationMinutes', 'bufferMinutes', 'allowSelfRegistration', 'requireApproval',
  'autoAssignEnabled', 'autoStartEnabled', 'autoReadyLeadMinutes', 'emergencyScheduleBufferMinutes',
  'autoAssignDueWindowMinutes', 'gamesPerMatch', 'pointsToWin', 'mustWinBy', 'maxPoints', 'rankingPresetDefault',
  'progressionModeDefault',
] as const;

const pick = (source: object, fields: readonly string[], dropNull: ReadonlySet<string> = new Set()): Record<string, unknown> => {
  const values = source as Record<string, unknown>;
  const body: Record<string, unknown> = {};
  for (const field of fields) {
    const value = values[field];
    if (value === undefined) continue;
    if (value === null && dropNull.has(field)) continue;
    body[field] = value instanceof Date ? toIso(value) : value;
  }
  return body;
};

const mapVolunteerEntry = (entry: Schema<'TournamentVolunteerAccessEntry'> | undefined): TournamentVolunteerAccessEntry | undefined =>
  entry
    ? {
        enabled: entry.enabled,
        pinRevision: entry.pinRevision,
        updatedBy: entry.updatedBy,
        updatedAt: entry.updatedAt ? new Date(entry.updatedAt) : undefined,
      }
    : undefined;

export const useTournamentStore = defineStore('tournaments', () => {
  // State
  const tournaments = ref<Tournament[]>([]);
  const currentTournament = ref<Tournament | null>(null);
  const categories = ref<Category[]>([]);
  const courts = ref<Court[]>([]);
  const members = ref<TournamentTeamMember[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  // Getters
  const activeTournaments = computed(() =>
    tournaments.value.filter((t) => t.status === 'active')
  );

  const draftTournaments = computed(() =>
    tournaments.value.filter((t) => t.status === 'draft')
  );

  const registrationOpenTournaments = computed(() =>
    tournaments.value.filter((t) => t.status === 'registration')
  );

  const availableCourts = computed(() =>
    courts.value.filter((c) => c.status === 'available')
  );

  const patchTournament = (tournamentId: string, patch: Partial<Tournament>): void => {
    tournaments.value = tournaments.value.map((t) => (t.id === tournamentId ? { ...t, ...patch } : t));
    if (currentTournament.value?.id === tournamentId) {
      currentTournament.value = { ...currentTournament.value, ...patch };
    }
  };

  /** Keeps the fields the API does not carry on the Tournament resource (members, volunteer access). */
  const rememberTournament = (next: Tournament): Tournament => {
    const previous = currentTournament.value?.id === next.id ? currentTournament.value : null;
    const merged: Tournament = previous
      ? { ...next, organizerIds: previous.organizerIds, volunteerAccess: previous.volunteerAccess }
      : next;
    patchTournament(next.id, merged);
    return merged;
  };

  // Tournaments ------------------------------------------------------------------------------------------------

  /** The tournaments the caller may see; scoped to the org a platform admin is viewing. */
  async function fetchTournaments(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const authStore = useAuthStore();
      const orgsStore = useOrganizationsStore();
      // A platform admin viewing an org sees that org's tournaments.
      const scopedOrgId = authStore.isSuperAdmin ? orgsStore.currentOrg?.id ?? null : null;
      const items = await collectPages((cursor) =>
        scopedOrgId
          ? call(api.GET('/orgs/{orgId}/tournaments', { params: { path: { orgId: scopedOrgId }, query: { cursor, limit: 100 } } }), {
              toast: 'Failed to load tournaments',
            })
          : call(api.GET('/tournaments', { params: { query: { cursor, limit: 100 } } }), { toast: 'Failed to load tournaments' }),
      );
      tournaments.value = items
        .map(mapTournament)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    } catch (err) {
      logger.error('Error fetching tournaments:', err);
      error.value = 'Failed to load tournaments';
    } finally {
      loading.value = false;
    }
  }

  /** Lists are REST with refetch on navigation (ADR-001 4.5). */
  function subscribeTournaments(): void {
    void fetchTournaments();
  }

  async function fetchTournamentMembers(tournamentId: string): Promise<TournamentTeamMember[]> {
    const items = await collectPages((cursor) =>
      call(api.GET('/tournaments/{tournamentId}/members', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), {
        toast: false,
      }),
    );
    const mapped = items.map((m): TournamentTeamMember => ({
      userId: m.userId,
      displayName: m.displayName,
      role: m.role,
      isOwner: m.isOwner ?? false,
      addedAt: m.addedAt ? new Date(m.addedAt) : undefined,
    }));
    if (currentTournament.value?.id === tournamentId) {
      members.value = mapped;
      patchTournament(tournamentId, { organizerIds: mapped.filter((m) => m.role === 'organizer').map((m) => m.userId) });
    }
    return mapped;
  }

  /** The tournament with its categories and courts. Team members load when the caller may manage the tournament. */
  async function fetchTournament(tournamentId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const tournament = mapTournament(
        await call(api.GET('/tournaments/{tournamentId}', { params: { path: { tournamentId } } }), { toast: 'Failed to load tournament' }),
      );
      const keep = currentTournament.value?.id === tournamentId ? currentTournament.value : null;
      currentTournament.value = keep
        ? { ...tournament, organizerIds: keep.organizerIds, volunteerAccess: keep.volunteerAccess }
        : tournament;
      if (keep === null) members.value = [];

      const [categoryItems, courtItems] = await Promise.all([
        collectPages((cursor) =>
          call(api.GET('/tournaments/{tournamentId}/categories', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), {
            toast: 'Failed to load categories',
          }),
        ),
        collectPages((cursor) =>
          call(api.GET('/tournaments/{tournamentId}/courts', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), {
            toast: 'Failed to load courts',
          }),
        ),
      ]);
      categories.value = categoryItems.map(mapCategory);
      courts.value = courtItems.map(mapCourt).sort((a, b) => a.number - b.number);

      const authStore = useAuthStore();
      if (authStore.canManageTournament(tournamentId, tournament.orgId)) {
        await fetchTournamentMembers(tournamentId).catch((err: unknown) => logger.warn('Could not load tournament members', err));
      }
    } catch (err) {
      logger.error('Error fetching tournament:', err);
      error.value = 'Failed to load tournament';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  /**
   * Volunteer mode has no staff token: the tournament header comes from the session description, and the
   * categories (and courts for scorekeepers) from the routes a volunteer session may read.
   */
  async function loadVolunteerTournament(
    tournamentId: string,
    session: { sessionToken: string; role: VolunteerRole; tournamentName?: string; slug?: string },
  ): Promise<void> {
    const headers = volunteerAuth(session.sessionToken);
    const now = new Date();
    if (currentTournament.value?.id !== tournamentId) {
      currentTournament.value = {
        id: tournamentId,
        name: session.tournamentName ?? `Tournament ${tournamentId}`,
        slug: session.slug,
        sport: 'badminton',
        format: 'single_elimination',
        status: 'active',
        startDate: now,
        endDate: now,
        settings: {
          minRestTimeMinutes: 0,
          matchDurationMinutes: 0,
          allowSelfRegistration: false,
          requireApproval: false,
          gamesPerMatch: 3,
          pointsToWin: 21,
          mustWinBy: 2,
          maxPoints: 30,
        },
        createdBy: '',
        createdAt: now,
        updatedAt: now,
      };
      members.value = [];
    }
    const categoryItems = await collectPages((cursor) =>
      call(api.GET('/tournaments/{tournamentId}/categories', { params: { path: { tournamentId }, query: { cursor, limit: 100 } }, headers }), {
        toast: false,
      }),
    );
    categories.value = categoryItems.map(mapCategory);
    if (session.role === 'scorekeeper') {
      const courtItems = await collectPages((cursor) =>
        call(api.GET('/tournaments/{tournamentId}/courts', { params: { path: { tournamentId }, query: { cursor, limit: 100 } }, headers }), {
          toast: false,
        }),
      );
      courts.value = courtItems.map(mapCourt).sort((a, b) => a.number - b.number);
    }
  }

  /** No Firestore stream any more: fetch once. Live match data arrives over /ws in E8 part 2. */
  function subscribeTournament(tournamentId: string): void {
    void fetchTournament(tournamentId).catch((err: unknown) => logger.error('Error loading tournament:', err));
  }

  const resolveOrgIdForCreate = (requested?: string): string | null => {
    if (requested) return requested;
    const orgsStore = useOrganizationsStore();
    const authStore = useAuthStore();
    return orgsStore.currentOrg?.id ?? authStore.currentUser?.activeOrgId ?? authStore.orgMemberships[0]?.orgId ?? null;
  };

  /** Creates the tournament in the caller's org; the creator becomes its owner organizer on the server. */
  async function createTournament(
    tournamentData: Omit<Tournament, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<string> {
    loading.value = true;
    error.value = null;
    try {
      const orgId = resolveOrgIdForCreate(tournamentData.orgId);
      if (!orgId) throw new Error('Select an organization before creating a tournament');
      const body = {
        ...pick(tournamentData, TOURNAMENT_UPDATE_FIELDS),
        orgId,
        settings: pick(tournamentData.settings ?? {}, SETTINGS_FIELDS),
      } as Schema<'TournamentCreate'>;
      const created = await call(
        api.POST('/tournaments', { params: { header: { 'Idempotency-Key': newIdempotencyKey() } }, body }),
        { toast: false },
      );
      const tournament = mapTournament(created);
      tournaments.value = [tournament, ...tournaments.value.filter((t) => t.id !== tournament.id)];
      return tournament.id;
    } catch (err) {
      logger.error('Error creating tournament:', err);
      error.value = 'Failed to create tournament';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function transitionState(
    tournamentId: string,
    to: TournamentLifecycleState,
    status?: TournamentStatus,
  ): Promise<Tournament> {
    const current = tournaments.value.find((t) => t.id === tournamentId) ?? currentTournament.value;
    const fromState = current?.id === tournamentId ? current.state : undefined;
    const unlock = fromState !== undefined && getTournamentStateIndex(to) < getTournamentStateIndex(fromState);
    const updated = await call(
      api.POST('/tournaments/{tournamentId}/state-transitions', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { to, status, unlock },
      }),
      { toast: 'Failed to change tournament state' },
    );
    return rememberTournament(mapTournament(updated));
  }

  /**
   * Applies a partial update, routed to the API resource that owns each field: profile fields to PATCH, settings
   * to PATCH /settings, state to a state transition. Organizers, volunteer access, logo and sponsors have their own
   * actions and are ignored here.
   */
  async function updateTournament(
    tournamentId: string,
    updates: Partial<Tournament>
  ): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const profile = pick(updates, TOURNAMENT_UPDATE_FIELDS);
      if (Object.keys(profile).length > 0) {
        const updated = await call(
          api.PATCH('/tournaments/{tournamentId}', {
            params: { path: { tournamentId } },
            body: profile as Schema<'TournamentUpdate'>,
          }),
          { toast: 'Failed to update tournament' },
        );
        rememberTournament(mapTournament(updated));
      }

      if (updates.settings) {
        const settingsBody = pick(updates.settings, SETTINGS_FIELDS);
        if (Object.keys(settingsBody).length > 0) {
          const settings = await call(
            api.PATCH('/tournaments/{tournamentId}/settings', {
              params: { path: { tournamentId } },
              body: settingsBody as Schema<'TournamentSettingsUpdate'>,
            }),
            { toast: 'Failed to update tournament settings' },
          );
          patchTournament(tournamentId, { settings: { ...(settings as TournamentSettings) } });
        }
      }

      if (updates.state) {
        await transitionState(tournamentId, updates.state, updates.status);
      } else if (updates.status) {
        logger.warn('Tournament status changes go through state transitions; pass `state` with `status`.');
      }
    } catch (err) {
      logger.error('Error updating tournament:', err);
      error.value = 'Failed to update tournament';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  /** The coarse status follows the lifecycle state on the server; this maps a status to its state. */
  async function updateTournamentStatus(
    tournamentId: string,
    status: TournamentStatus
  ): Promise<void> {
    const stateForStatus: Record<TournamentStatus, TournamentLifecycleState> = {
      draft: 'DRAFT',
      registration: 'REG_OPEN',
      active: 'LIVE',
      completed: 'COMPLETED',
      cancelled: 'COMPLETED',
    };
    await transitionState(tournamentId, stateForStatus[status], status);
  }

  async function deleteTournament(tournamentId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        }),
        { toast: false },
      );
      tournaments.value = tournaments.value.filter((t) => t.id !== tournamentId);
      if (currentTournament.value?.id === tournamentId) {
        currentTournament.value = null;
      }
    } catch (err) {
      logger.error('Error deleting tournament:', err);
      error.value = 'Failed to delete tournament';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  // Team ---------------------------------------------------------------------------------------------------------

  /** Adds a tournament member by user id or email (organizer by default). */
  async function addTournamentMember(
    tournamentId: string,
    member: string,
    role: Schema<'TournamentMemberRole'> = 'organizer',
  ): Promise<void> {
    const body: Schema<'TournamentMemberAdd'> = member.includes('@') ? { email: member, role } : { userId: member, role };
    await call(
      api.POST('/tournaments/{tournamentId}/members', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body,
      }),
      { toast: 'Failed to add team member' },
    );
    await fetchTournamentMembers(tournamentId);
  }

  async function removeTournamentMember(tournamentId: string, userId: string): Promise<void> {
    await call(api.DELETE('/tournaments/{tournamentId}/members/{userId}', { params: { path: { tournamentId, userId } } }), {
      toast: 'Failed to remove team member',
    });
    await fetchTournamentMembers(tournamentId);
  }

  const addOrganizer = (tournamentId: string, userId: string): Promise<void> => addTournamentMember(tournamentId, userId, 'organizer');
  const removeOrganizer = (tournamentId: string, userId: string): Promise<void> => removeTournamentMember(tournamentId, userId);

  // Volunteer access ---------------------------------------------------------------------------------------------

  async function fetchVolunteerAccess(tournamentId: string): Promise<TournamentVolunteerAccess> {
    const access = await call(api.GET('/tournaments/{tournamentId}/volunteer-access', { params: { path: { tournamentId } } }), {
      toast: 'Failed to load volunteer access',
    });
    const mapped: TournamentVolunteerAccess = {
      checkin: mapVolunteerEntry(access.checkin),
      scorekeeper: mapVolunteerEntry(access.scorekeeper),
    };
    patchTournament(tournamentId, { volunteerAccess: mapped });
    return mapped;
  }

  /**
   * Sets (pin), generates (generate) or toggles (enabled) a volunteer PIN. The server returns a generated PIN once;
   * PINs cannot be revealed later.
   */
  async function setVolunteerPin(
    tournamentId: string,
    role: VolunteerRole,
    update: { enabled: boolean; pin?: string; generate?: boolean },
  ): Promise<{ access: TournamentVolunteerAccessEntry; pin?: string }> {
    const result = await call(
      api.PUT('/tournaments/{tournamentId}/volunteer-access/{role}', {
        params: { path: { tournamentId, role }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { enabled: update.enabled, pin: update.pin || undefined, generate: update.generate ?? false },
      }),
      { toast: 'Failed to save volunteer PIN' },
    );
    const access = mapVolunteerEntry(result.access) as TournamentVolunteerAccessEntry;
    const existing = currentTournament.value?.id === tournamentId ? currentTournament.value.volunteerAccess ?? {} : {};
    patchTournament(tournamentId, { volunteerAccess: { ...existing, [role]: access } });
    return { access, pin: result.pin };
  }

  async function revokeVolunteerSessions(tournamentId: string, role: VolunteerRole): Promise<void> {
    await call(
      api.DELETE('/tournaments/{tournamentId}/volunteer-access/{role}/sessions', { params: { path: { tournamentId, role } } }),
      { toast: 'Failed to revoke volunteer sessions' },
    );
    await fetchVolunteerAccess(tournamentId);
  }

  // Branding -----------------------------------------------------------------------------------------------------

  /** Uploads and attaches the logo and sponsor logos, then reconciles the sponsor list with the server. */
  async function saveTournamentBranding(tournamentId: string, draft: TournamentBrandingSave): Promise<Tournament> {
    if (draft.logoFile) {
      const { uploadId } = await uploadFile(draft.logoFile, { purpose: 'tournament_logo', tournamentId });
      await call(api.PUT('/tournaments/{tournamentId}/branding', { params: { path: { tournamentId } }, body: { logoUploadId: uploadId } }), {
        toast: 'Failed to update tournament logo',
      });
    } else if (draft.removeLogo) {
      await call(api.PUT('/tournaments/{tournamentId}/branding', { params: { path: { tournamentId } }, body: { logoUploadId: null } }), {
        toast: 'Failed to remove tournament logo',
      });
    }

    const currentSponsors = currentTournament.value?.id === tournamentId ? currentTournament.value.sponsors ?? [] : [];
    const original = new Map(
      currentSponsors.filter((s): s is TournamentSponsor => typeof s !== 'string').map((s) => [s.id, s] as const),
    );
    const keptIds = new Set(draft.sponsors.map((s) => s.id));
    for (const sponsorId of original.keys()) {
      if (!keptIds.has(sponsorId)) {
        await call(api.DELETE('/tournaments/{tournamentId}/sponsors/{sponsorId}', { params: { path: { tournamentId, sponsorId } } }), {
          toast: 'Failed to remove sponsor',
        });
      }
    }

    const orderedIds: string[] = [];
    for (const sponsor of draft.sponsors) {
      const file = draft.sponsorLogoFiles[sponsor.id];
      const logoUploadId = file ? (await uploadFile(file, { purpose: 'tournament_sponsor_logo', tournamentId })).uploadId : undefined;
      const previous = original.get(sponsor.id);
      if (!previous) {
        if (!logoUploadId) throw new Error(`Sponsor "${sponsor.name}" needs a logo`);
        const created = await call(
          api.POST('/tournaments/{tournamentId}/sponsors', {
            params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
            body: { name: sponsor.name, website: sponsor.website || undefined, logoUploadId },
          }),
          { toast: 'Failed to add sponsor' },
        );
        orderedIds.push(created.id);
        continue;
      }
      orderedIds.push(sponsor.id);
      const changed = logoUploadId !== undefined || previous.name !== sponsor.name || (previous.website ?? '') !== (sponsor.website ?? '');
      if (changed) {
        await call(
          api.PATCH('/tournaments/{tournamentId}/sponsors/{sponsorId}', {
            params: { path: { tournamentId, sponsorId: sponsor.id } },
            body: { name: sponsor.name, website: sponsor.website || undefined, logoUploadId },
          }),
          { toast: 'Failed to update sponsor' },
        );
      }
    }

    if (orderedIds.length > 1) {
      await call(
        api.PUT('/tournaments/{tournamentId}/sponsors/order', { params: { path: { tournamentId } }, body: { sponsorIds: orderedIds } }),
        { toast: 'Failed to reorder sponsors' },
      );
    }

    const refreshed = mapTournament(
      await call(api.GET('/tournaments/{tournamentId}', { params: { path: { tournamentId } } }), { toast: 'Failed to reload tournament' }),
    );
    return rememberTournament(refreshed);
  }

  // Categories ---------------------------------------------------------------------------------------------------

  const rememberCategory = (category: Category): Category => {
    const index = categories.value.findIndex((c) => c.id === category.id);
    categories.value = index === -1
      ? [...categories.value, category]
      : categories.value.map((c) => (c.id === category.id ? category : c));
    return category;
  };

  async function addCategory(
    tournamentId: string,
    categoryData: Omit<Category, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'>
  ): Promise<string> {
    try {
      const body = pick(categoryData, CATEGORY_FIELDS, NON_NULLABLE_CATEGORY_FIELDS) as Schema<'CategoryCreate'>;
      const created = await call(
        api.POST('/tournaments/{tournamentId}/categories', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body,
        }),
        { toast: false },
      );
      return rememberCategory(mapCategory(created)).id;
    } catch (err) {
      logger.error('Error adding category:', err);
      throw err;
    }
  }

  async function updateCategory(
    tournamentId: string,
    categoryId: string,
    updates: Partial<Category>
  ): Promise<void> {
    try {
      const body = pick(updates, [...CATEGORY_FIELDS, 'status'], NON_NULLABLE_CATEGORY_FIELDS) as Schema<'CategoryUpdate'>;
      if (Object.keys(body).length === 0) return;
      const updated = await call(
        api.PATCH('/tournaments/{tournamentId}/categories/{categoryId}', { params: { path: { tournamentId, categoryId } }, body }),
        { toast: false },
      );
      rememberCategory(mapCategory(updated));
    } catch (err) {
      logger.error('Error updating category:', err);
      throw err;
    }
  }

  async function deleteCategory(tournamentId: string, categoryId: string): Promise<void> {
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}/categories/{categoryId}', {
          params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        }),
        { toast: false },
      );
      categories.value = categories.value.filter((c) => c.id !== categoryId);
    } catch (err) {
      logger.error('Error deleting category:', err);
      throw err;
    }
  }

  async function toggleCategoryCheckin(
    tournamentId: string,
    categoryId: string,
    open: boolean
  ): Promise<void> {
    try {
      const updated = await call(
        api.PUT('/tournaments/{tournamentId}/categories/{categoryId}/check-in-window', {
          params: { path: { tournamentId, categoryId } },
          body: { open },
        }),
        { toast: false },
      );
      rememberCategory(mapCategory(updated));
    } catch (err) {
      logger.error('Error toggling category check-in:', err);
      throw err;
    }
  }

  async function fetchCategoryLevels(
    tournamentId: string,
    categoryId: string
  ): Promise<LevelDefinition[]> {
    const levels = await call(
      api.GET('/tournaments/{tournamentId}/categories/{categoryId}/levels', { params: { path: { tournamentId, categoryId } } }),
      { toast: 'Failed to load levels' },
    );
    return levels
      .map((level): LevelDefinition => ({
        id: level.id,
        name: level.name,
        order: level.order,
        eliminationFormat: level.eliminationFormat,
        participantCount: level.participantCount,
        stageId: level.stageId === null || level.stageId === undefined ? level.stageId : Number(level.stageId),
        createdAt: level.createdAt ? new Date(level.createdAt) : new Date(),
        updatedAt: level.updatedAt ? new Date(level.updatedAt) : new Date(),
      }))
      .sort((a, b) => a.order - b.order);
  }

  // Courts -------------------------------------------------------------------------------------------------------

  const rememberCourt = (court: Court): Court => {
    const index = courts.value.findIndex((c) => c.id === court.id);
    courts.value = index === -1 ? [...courts.value, court] : courts.value.map((c) => (c.id === court.id ? court : c));
    return court;
  };

  async function addCourt(
    tournamentId: string,
    courtData: Omit<Court, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'>
  ): Promise<string> {
    try {
      const created = await call(
        api.POST('/tournaments/{tournamentId}/courts', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: { name: courtData.name, number: courtData.number },
        }),
        { toast: false },
      );
      return rememberCourt(mapCourt(created)).id;
    } catch (err) {
      logger.error('Error adding court:', err);
      throw err;
    }
  }

  /** Name and number only; status changes go through maintenance and release. */
  async function updateCourt(
    tournamentId: string,
    courtId: string,
    updates: Partial<Court>
  ): Promise<void> {
    try {
      const body: Schema<'CourtUpdate'> = {};
      if (updates.name !== undefined) body.name = updates.name;
      if (updates.number !== undefined) body.number = updates.number;
      if (Object.keys(body).length > 0) {
        const updated = await call(
          api.PATCH('/tournaments/{tournamentId}/courts/{courtId}', { params: { path: { tournamentId, courtId } }, body }),
          { toast: false },
        );
        rememberCourt(mapCourt(updated));
      }
      if (updates.status === 'maintenance') await setCourtMaintenance(tournamentId, courtId);
      else if (updates.status === 'available') await restoreCourtFromMaintenance(tournamentId, courtId);
    } catch (err) {
      logger.error('Error updating court:', err);
      throw err;
    }
  }

  /** The server moves any match on the court back to the queue. */
  async function setCourtMaintenance(
    tournamentId: string,
    courtId: string,
    reason?: string
  ): Promise<{ reassignedMatches: Array<{ matchId: string; oldCourtId: string; newCourtId: string; newCourtName: string }> }> {
    try {
      const updated = await call(
        api.PUT('/tournaments/{tournamentId}/courts/{courtId}/maintenance', {
          params: { path: { tournamentId, courtId } },
          body: { reason: reason || undefined },
        }),
        { toast: false },
      );
      rememberCourt(mapCourt(updated));
      return { reassignedMatches: [] };
    } catch (err) {
      logger.error('Error setting court to maintenance:', err);
      throw err;
    }
  }

  async function restoreCourtFromMaintenance(
    tournamentId: string,
    courtId: string
  ): Promise<void> {
    try {
      const updated = await call(
        api.DELETE('/tournaments/{tournamentId}/courts/{courtId}/maintenance', { params: { path: { tournamentId, courtId } } }),
        { toast: false },
      );
      rememberCourt(mapCourt(updated));
    } catch (err) {
      logger.error('Error restoring court from maintenance:', err);
      throw err;
    }
  }

  async function releaseCourtManual(
    tournamentId: string,
    courtId: string
  ): Promise<void> {
    const updated = await call(
      api.POST('/tournaments/{tournamentId}/courts/{courtId}/release', {
        params: { path: { tournamentId, courtId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
      }),
      { toast: 'Failed to release court' },
    );
    rememberCourt(mapCourt(updated));
  }

  async function deleteCourt(tournamentId: string, courtId: string): Promise<void> {
    try {
      await call(api.DELETE('/tournaments/{tournamentId}/courts/{courtId}', { params: { path: { tournamentId, courtId } } }), {
        toast: false,
      });
      courts.value = courts.value.filter((c) => c.id !== courtId);
    } catch (err) {
      logger.error('Error deleting court:', err);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // LEGACY FIRESTORE (E8 part 2): bracket, schedule, queue and match-to-court operations. They read and write the
  // Firestore match collections and move to the API with the match/scoring migration.
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Assign a match to a court manually
   */
  async function assignMatchToCourt(
    tournamentId: string,
    matchId: string,
    courtId: string,
    categoryId: string,
    levelId?: string
  ): Promise<void> {
    const asDate = (value: unknown): Date | null => {
      if (value instanceof Date) return value;
      if (value instanceof Timestamp) return value.toDate();
      return null;
    };

    // 1. Check if court is available
    const courtDoc = await getDoc(doc(db, `tournaments/${tournamentId}/courts`, courtId));
    if (!courtDoc.exists()) {
      throw new Error('Court not found');
    }

    const courtData = courtDoc.data();
    if (courtData.status === 'in_use' && courtData.currentMatchId !== matchId) {
      throw new Error(`Court ${courtData.name} is already in use by another match!`);
    }

    const matchScoresPath = levelId
      ? `tournaments/${tournamentId}/categories/${categoryId}/levels/${levelId}/match_scores`
      : `tournaments/${tournamentId}/categories/${categoryId}/match_scores`;
    const matchPath = levelId
      ? `tournaments/${tournamentId}/categories/${categoryId}/levels/${levelId}/match`
      : `tournaments/${tournamentId}/categories/${categoryId}/match`;

    const [matchScoresDoc, matchDoc] = await Promise.all([
      getDoc(doc(db, matchScoresPath, matchId)),
      getDoc(doc(db, matchPath, matchId)),
    ]);

    const scoreData = matchScoresDoc.exists() ? matchScoresDoc.data() : {};
    const bracketData = matchDoc.exists() ? matchDoc.data() : {};
    const plannedStartAt = asDate(scoreData.plannedStartAt) ?? asDate(scoreData.scheduledTime);
    const isPublished = scoreData.scheduleStatus === 'published' || Boolean(scoreData.publishedAt);
    const participant1Id = scoreData.participant1Id ?? bracketData.participant1Id;
    const participant2Id = scoreData.participant2Id ?? bracketData.participant2Id;

    if (!plannedStartAt) {
      throw new Error('Blocked: Not scheduled');
    }
    if (!isPublished) {
      throw new Error('Blocked: Not published');
    }
    if (!participant1Id || !participant2Id) {
      throw new Error('Blocked: Players not checked-in');
    }

    const registrationChecks = await Promise.all([
      getDoc(doc(db, `tournaments/${tournamentId}/registrations`, participant1Id)),
      getDoc(doc(db, `tournaments/${tournamentId}/registrations`, participant2Id)),
    ]);
    const allCheckedIn = registrationChecks.every((registrationDoc) => {
      if (!registrationDoc.exists()) return false;
      const registrationData = registrationDoc.data();
      return registrationData.status === 'checked_in' || registrationData.isCheckedIn === true;
    });
    if (!allCheckedIn) {
      throw new Error('Blocked: Players not checked-in');
    }

    const batch = writeBatch(db);

    // Update match_scores
    batch.set(
      doc(db, matchScoresPath, matchId),
      {
        tournamentId,
        courtId,
        status: 'in_progress',
        startedAt: serverTimestamp(),
        assignedAt: serverTimestamp(),
        queuePosition: null,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );

    // Update court
    batch.update(doc(db, `tournaments/${tournamentId}/courts`, courtId), {
      status: 'in_use',
      currentMatchId: matchId,
      assignedMatchId: matchId,
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
  }

  /**
   * Get next match in queue
   */
  async function getNextQueuedMatch(
    tournamentId: string,
    categoryId?: string
  ): Promise<Match | null> {
    const asDate = (value: unknown): Date | null => {
      if (value instanceof Date) return value;
      if (value instanceof Timestamp) return value.toDate();
      return null;
    };

    const resolveCategoryIds = async (): Promise<string[]> => {
      if (categoryId) return [categoryId];
      if (categories.value.length > 0) return categories.value.map((category) => category.id);

      const categorySnap = await getDocs(collection(db, `tournaments/${tournamentId}/categories`));
      return categorySnap.docs.map((docSnap) => docSnap.id);
    };

    const categoryIds = await resolveCategoryIds();
    if (categoryIds.length === 0) return null;

    interface QueueCandidate {
      id: string;
      categoryId: string;
      data: Record<string, unknown>;
    }

    const candidateResults = await Promise.all(
      categoryIds.map(async (scopedCategoryId) => {
        const scopedQuery = query(
          collection(db, `tournaments/${tournamentId}/categories/${scopedCategoryId}/match_scores`),
          where('status', '==', 'scheduled'),
          where('courtId', '==', null),
          orderBy('queuePosition', 'asc'),
          limit(1)
        );
        const snapshot = await getDocs(scopedQuery);
        if (snapshot.empty) return null;
        const matchDoc = snapshot.docs[0];
        return {
          id: matchDoc.id,
          categoryId: scopedCategoryId,
          data: matchDoc.data(),
        } as QueueCandidate;
      })
    );

    const candidates = candidateResults.filter((item): item is QueueCandidate => item !== null);
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const queueA = Number(a.data.queuePosition ?? Number.MAX_SAFE_INTEGER);
      const queueB = Number(b.data.queuePosition ?? Number.MAX_SAFE_INTEGER);
      if (queueA !== queueB) return queueA - queueB;

      const plannedA = asDate(a.data.plannedStartAt)?.getTime()
        ?? asDate(a.data.scheduledTime)?.getTime()
        ?? Number.MAX_SAFE_INTEGER;
      const plannedB = asDate(b.data.plannedStartAt)?.getTime()
        ?? asDate(b.data.scheduledTime)?.getTime()
        ?? Number.MAX_SAFE_INTEGER;
      return plannedA - plannedB;
    });

    const next = candidates[0];
    return {
      id: next.id,
      categoryId: next.categoryId,
      ...(next.data as Record<string, unknown>),
    } as Match;
  }

  // Reset schedule for categories - clears court/time assignments for matches that haven't started
  // Accepts array of category IDs or 'all' for all categories
  async function resetScheduleForCategory(
    tournamentId: string,
    categoryIds: string[] | 'all'
  ): Promise<{ resetCount: number; skippedCount: number; releasedCourts: string[] }> {
    let resetCount = 0;
    let skippedCount = 0;
    const releasedCourts: string[] = [];
    const courtsToRelease = new Set<string>();

    try {
      const categoryIdsToReset = categoryIds === 'all'
        ? categories.value.map((category) => category.id)
        : categoryIds;

      for (const categoryId of categoryIdsToReset) {
        const matchesQuery = query(
          collection(db, `tournaments/${tournamentId}/categories/${categoryId}/match_scores`)
        );

        const matchesSnapshot = await getDocs(matchesQuery);

        // Reset each match — skip in-progress / completed / walkover (Bug F fix)
        const skipStatuses = new Set(['in_progress', 'completed', 'walkover']);
        for (const matchDoc of matchesSnapshot.docs) {
          const matchData = matchDoc.data();

          if (skipStatuses.has(matchData.status)) {
            skippedCount++;
            continue;
          }

          // Track courts that need to be released
          if (matchData.courtId) {
            courtsToRelease.add(matchData.courtId);
          }

          // Clear court, scheduled time, and planned time assignments
          await updateDoc(matchDoc.ref, {
            courtId: null,
            scheduledTime: null,
            sequence: null,
            plannedStartAt: null,
            plannedEndAt: null,
            scheduleVersion: null,
            scheduleStatus: null,
            updatedAt: serverTimestamp(),
          });
          resetCount++;
        }
      }

      // Release all affected courts back to available
      for (const courtId of courtsToRelease) {
        await updateDoc(
          doc(db, `tournaments/${tournamentId}/courts`, courtId),
          {
            status: 'available',
            currentMatchId: null,
            updatedAt: serverTimestamp(),
          }
        );
        const court = courts.value.find((c) => c.id === courtId);
        if (court) {
          releasedCourts.push(court.name);
        }
      }

      return { resetCount, skippedCount, releasedCourts };
    } catch (err) {
      logger.error('Error resetting schedule for category:', err);
      throw err;
    }
  }

  // Helper to execute bracket operation (generate or regenerate) with cloud/local branching
  async function executeBracketOperation(
    tournamentId: string,
    categoryId: string,
    options: {
      grandFinal?: 'simple' | 'double' | 'none';
      consolationFinal?: boolean;
    },
    preOperation?: () => Promise<void>
  ): Promise<{ success: boolean; matchCount: number }> {
    const bracketGen = useBracketGenerator();
    loading.value = true;
    error.value = null;

    try {
      if (preOperation) {
        await preOperation();
      }

      if (USE_CLOUD_BRACKETS) {
        const generateBracketFn = httpsCallable<object, { success: boolean; matchCount: number }>(functions, 'generateBracket');
        const res = await generateBracketFn({ tournamentId, categoryId, ...options });
        return { success: true, matchCount: res.data.matchCount ?? 0 };
      } else {
        const result = await bracketGen.generateBracket(tournamentId, categoryId, options);
        return result;
      }
    } catch (err) {
      logger.error('Error executing bracket operation:', err);
      error.value = err instanceof Error ? err.message : 'Failed to execute bracket operation';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function generateBracket(
    tournamentId: string,
    categoryId: string,
    options: {
      grandFinal?: 'simple' | 'double' | 'none';
      consolationFinal?: boolean;
    } = {}
  ): Promise<{ success: boolean; matchCount: number }> {
    const result = await executeBracketOperation(tournamentId, categoryId, options);
    if (result.success) {
      const category = categories.value.find((c) => c.id === categoryId);
      const auditStore = useAuditStore();
      await auditStore.logBracketGenerated(tournamentId, categoryId, category?.name || categoryId);
    }
    return result;
  }

  async function generatePoolEliminationBracket(
    tournamentId: string,
    categoryId: string,
    options: {
      consolationFinal?: boolean;
      /** Pre-sorted advancing registration IDs from AdvanceToEliminationDialog. */
      advancingRegistrationIds: string[];
      /** Bracket format chosen by the director. */
      eliminationFormat?: 'single_elimination' | 'double_elimination';
      /** Number of qualifiers (for audit/display). */
      qualifierCount?: number;
      /** Cut mode used (for audit/display). */
      qualifierCutMode?: QualifierCutMode;
    }
  ): Promise<{ success: boolean; matchCount: number }> {
    const bracketGen = useBracketGenerator();
    loading.value = true;
    error.value = null;

    try {
      if (options.advancingRegistrationIds.length < 2) {
        throw new Error('Pool qualifier order is required to generate elimination stage.');
      }

      let result: { success: boolean; matchCount: number };
      if (USE_CLOUD_BRACKETS) {
        const fn = httpsCallable<object, { success: boolean; matchCount: number }>(functions, 'generateEliminationFromPool');
        const res = await fn({
          tournamentId,
          categoryId,
          consolationFinal: options.consolationFinal,
          precomputedQualifierRegistrationIds: options.advancingRegistrationIds,
          eliminationFormat: options.eliminationFormat,
        });
        result = { success: true, matchCount: res.data.matchCount ?? 0 };
      } else {
        result = await bracketGen.generateEliminationFromPool(tournamentId, categoryId, {
          consolationFinal: options.consolationFinal,
          precomputedQualifierRegistrationIds: options.advancingRegistrationIds,
          eliminationFormat: options.eliminationFormat,
        });
      }

      // Persist cut metadata so it can be displayed later
      if (options.qualifierCount !== undefined || options.qualifierCutMode !== undefined) {
        await setDoc(
          doc(db, 'tournaments', tournamentId, 'categories', categoryId),
          {
            ...(options.qualifierCount !== undefined ? { qualifierCount: options.qualifierCount } : {}),
            ...(options.qualifierCutMode !== undefined ? { qualifierCutMode: options.qualifierCutMode } : {}),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }

      const category = categories.value.find((c) => c.id === categoryId);
      const auditStore = useAuditStore();
      await auditStore.logBracketGenerated(
        tournamentId,
        categoryId,
        `${category?.name || categoryId} (Elimination Stage)`
      );
      return result;
    } catch (err) {
      logger.error('Error generating elimination from pool:', err);
      error.value = err instanceof Error ? err.message : 'Failed to generate elimination stage';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function generateCategoryLevels(
    tournamentId: string,
    categoryId: string,
    payload: {
      mode: LevelingMode;
      recommendedMode: LevelingMode;
      levelNames: string[];
      eliminationFormats: LevelEliminationFormat[];
      assignments: Array<{
        registrationId: string;
        levelIndex: number;
        participantName: string;
        poolId: string;
        poolLabel: string;
        poolRank: number;
        globalRank: number;
        overridden: boolean;
      }>;
      globalBands?: number[];
      poolMappings?: Array<{
        poolId: string;
        rank1LevelId: string;
        rank2LevelId: string;
        rank3PlusLevelId: string;
      }>;
    }
  ): Promise<{ success: boolean; levelsGenerated: number }> {
    const bracketGen = useBracketGenerator();
    const auditStore = useAuditStore();
    loading.value = true;
    error.value = null;

    try {
      const levelNames = payload.levelNames
        .map((name) => name.trim())
        .filter((name) => name.length > 0);

      if (levelNames.length < 2 || levelNames.length > 5) {
        throw new Error('Level count must be between 2 and 5');
      }

      const levelDocs = levelNames.map((name, index) => ({
        id: `level-${index + 1}`,
        name,
        order: index + 1,
        eliminationFormat: payload.eliminationFormats[index] || 'single_elimination',
      }));

      const levelByIndex = new Map(levelDocs.map((level, index) => [index, level]));
      const assignmentRows = payload.assignments
        .map((assignment) => {
          const level = levelByIndex.get(assignment.levelIndex);
          if (!level) return null;
          return {
            ...assignment,
            levelId: level.id,
            levelName: level.name,
          };
        })
        .filter((assignment): assignment is NonNullable<typeof assignment> => assignment !== null);

      if (assignmentRows.length === 0) {
        throw new Error('No assignments available to generate levels');
      }

      const existingLevelSnap = await getDocs(
        collection(db, `tournaments/${tournamentId}/categories/${categoryId}/levels`)
      );
      const existingAssignmentSnap = await getDocs(
        collection(db, `tournaments/${tournamentId}/categories/${categoryId}/level_assignments`)
      );

      const resetBatch = writeBatch(db);
      existingLevelSnap.docs.forEach((docSnap) => resetBatch.delete(docSnap.ref));
      existingAssignmentSnap.docs.forEach((docSnap) => resetBatch.delete(docSnap.ref));
      await resetBatch.commit();

      const now = serverTimestamp();
      const configBatch = writeBatch(db);

      for (const level of levelDocs) {
        configBatch.set(
          doc(db, `tournaments/${tournamentId}/categories/${categoryId}/levels`, level.id),
          {
            name: level.name,
            order: level.order,
            eliminationFormat: level.eliminationFormat,
            participantCount: assignmentRows.filter((row) => row.levelId === level.id).length,
            stageId: null,
            createdAt: now,
            updatedAt: now,
          }
        );
      }

      for (const assignment of assignmentRows) {
        configBatch.set(
          doc(db, `tournaments/${tournamentId}/categories/${categoryId}/level_assignments`, assignment.registrationId),
          {
            registrationId: assignment.registrationId,
            levelId: assignment.levelId,
            levelName: assignment.levelName,
            sourceMode: payload.mode,
            poolId: assignment.poolId,
            poolLabel: assignment.poolLabel,
            poolRank: assignment.poolRank,
            globalRank: assignment.globalRank,
            levelSeed: null,
            overridden: assignment.overridden,
            createdAt: now,
            updatedAt: now,
          }
        );
      }

      configBatch.set(
        doc(db, `tournaments/${tournamentId}/categories/${categoryId}/level_generation`, 'config'),
        {
          mode: payload.mode,
          levelCount: levelDocs.length,
          levelNames: levelDocs.map((level) => level.name),
          recommendedMode: payload.recommendedMode,
          poolMappings: payload.poolMappings || [],
          globalBands: payload.globalBands || [],
          createdBy: 'admin',
          createdAt: now,
          updatedAt: now,
        }
      );

      configBatch.set(
        doc(db, 'tournaments', tournamentId, 'categories', categoryId),
        {
          levelingEnabled: true,
          levelingStatus: 'configured',
          selectedLevelMode: payload.mode,
          recommendedLevelMode: payload.recommendedMode,
          levelCount: levelDocs.length,
          levelsVersion: increment(1),
          poolPhase: 'elimination',
          updatedAt: now,
        },
        { merge: true }
      );

      await configBatch.commit();

      for (const level of levelDocs) {
        const levelParticipants = assignmentRows
          .filter((assignment) => assignment.levelId === level.id)
          .sort((a, b) => a.globalRank - b.globalRank)
          .map((assignment) => assignment.registrationId);

        if (levelParticipants.length < 2) {
          continue;
        }

        let levelResult: { success: boolean; stageId: number; matchCount: number };
        if (USE_CLOUD_BRACKETS) {
          const fn = httpsCallable<object, { success: boolean; stageId: number; matchCount: number }>(functions, 'generateLevelBracket');
          const res = await fn({
            tournamentId,
            categoryId,
            levelId: level.id,
            levelName: level.name,
            orderedRegistrationIds: levelParticipants,
            eliminationFormat: level.eliminationFormat,
          });
          levelResult = res.data;
        } else {
          levelResult = await bracketGen.generateLevelBracket(
            tournamentId,
            categoryId,
            level.id,
            level.name,
            levelParticipants,
            level.eliminationFormat
          );
        }

        await setDoc(
          doc(db, `tournaments/${tournamentId}/categories/${categoryId}/levels`, level.id),
          {
            stageId: levelResult.stageId,
            participantCount: levelParticipants.length,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );

        await auditStore.logBracketGenerated(
          tournamentId,
          categoryId,
          `${level.name} (${level.eliminationFormat})`
        );
      }

      for (const assignment of assignmentRows.filter((item) => item.overridden)) {
        await auditStore.logAudit(
          tournamentId,
          'seeding_updated',
          {
            categoryId,
            registrationId: assignment.registrationId,
            participantName: assignment.participantName,
            levelName: assignment.levelName,
            note: 'Manual level override',
          },
          { targetId: assignment.registrationId, targetType: 'registration' }
        );
      }

      await setDoc(
        doc(db, 'tournaments', tournamentId, 'categories', categoryId),
        {
          levelingStatus: 'generated',
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );

      return { success: true, levelsGenerated: levelDocs.length };
    } catch (err) {
      logger.error('Error generating category levels:', err);
      error.value = err instanceof Error ? err.message : 'Failed to generate levels';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function regenerateBracket(
    tournamentId: string,
    categoryId: string,
    options: {
      grandFinal?: 'simple' | 'double' | 'none';
      consolationFinal?: boolean;
    } = {}
  ): Promise<{ success: boolean; matchCount: number }> {
    const bracketGen = useBracketGenerator();
    const result = await executeBracketOperation(tournamentId, categoryId, options, async () => {
      if (USE_CLOUD_BRACKETS) {
        const deleteFn = httpsCallable(functions, 'deleteBracket');
        await deleteFn({ tournamentId, categoryId });
      } else {
        await bracketGen.deleteBracket(tournamentId, categoryId);
      }
    });
    if (result.success) {
      const category = categories.value.find((c) => c.id === categoryId);
      const auditStore = useAuditStore();
      await auditStore.logBracketRegenerated(tournamentId, categoryId, category?.name || categoryId);
    }
    return result;
  }

  /**
   * Regenerate pools for a pool_to_elimination category.
   * Deletes existing pool stage (all matches/groups/stages) then runs generateBracket
   * to create fresh pool assignments. Only allowed before schedule is published.
   */
  async function regeneratePools(
    tournamentId: string,
    categoryId: string
  ): Promise<{ success: boolean; matchCount: number }> {
    const bracketGen = useBracketGenerator();
    loading.value = true;
    error.value = null;
    try {
      // Step 1: Delete the existing pool stage completely
      if (USE_CLOUD_BRACKETS) {
        const deleteFn = httpsCallable(functions, 'deleteBracket');
        await deleteFn({ tournamentId, categoryId });
      } else {
        await bracketGen.deleteBracket(tournamentId, categoryId);
      }

      // Step 2: Clear all derived pool state from the category document.
      // This MUST happen before generateBracket() so no stale state survives
      // a regeneration. poolCompletedAt being non-null would ghost the category
      // into the 'levels' phase even with no pool matches present.
      await updateDoc(
        doc(db, `tournaments/${tournamentId}/categories`, categoryId),
        {
          poolCompletedAt: null,
          levelingStatus: null,
          levelingEnabled: null,
          levelCount: null,
          levelsVersion: null,
          poolPhase: 'pool',
          eliminationStageId: null,
          updatedAt: serverTimestamp(),
        }
      );

      // Step 3: Regenerate fresh pools
      const result = USE_CLOUD_BRACKETS
        ? await (async () => {
            const fn = httpsCallable<object, { success: boolean; matchCount: number }>(functions, 'generateBracket');
            const res = await fn({ tournamentId, categoryId });
            return { success: true, matchCount: res.data.matchCount ?? 0 };
          })()
        : await bracketGen.generateBracket(tournamentId, categoryId);
      const category = categories.value.find((c) => c.id === categoryId);
      const auditStore = useAuditStore();
      await auditStore.logBracketGenerated(
        tournamentId,
        categoryId,
        `${category?.name || categoryId} (Pools Regenerated)`
      );
      return result;
    } catch (err) {
      logger.error('Error regenerating pools:', err);
      error.value = err instanceof Error ? err.message : 'Failed to regenerate pools';
      throw err;
    } finally {
      loading.value = false;
    }
  }

  async function generateSchedule(
    tournamentId: string,
    options: {
      categoryId: string;
      levelId?: string;
      courtIds?: string[];
      startTime?: Date;
    }
  ): Promise<{
    scheduled: number;
    unscheduled: number;
    unscheduledDetails?: Array<{ matchId: string; reason?: string; details?: Record<string, unknown> }>;
    stats?: {
      totalMatches: number;
      scheduledCount: number;
      unscheduledCount: number;
      courtUtilization: number;
      estimatedDuration: number;
    };
  }> {
    if (USE_CLOUD_FUNCTION_FOR_SCHEDULE) {
      loading.value = true;
      error.value = null;
      try {
        const generateScheduleFn = httpsCallable(functions, 'generateSchedule');
        await generateScheduleFn({ tournamentId, ...options });
        return { scheduled: 0, unscheduled: 0 };
      } catch (err) {
        logger.error('Error generating schedule:', err);
        error.value = err instanceof Error ? err.message : 'Failed to generate schedule';
        throw err;
      } finally {
        loading.value = false;
      }
    } else {
      const scheduler = useMatchScheduler();
      try {
        const result = await scheduler.scheduleMatches(tournamentId, {
          categoryId: options.categoryId,
          levelId: options.levelId,
          courtIds: options.courtIds,
          startTime: options.startTime,
          respectDependencies: true,
        });
        return {
          scheduled: result.stats.scheduledCount,
          unscheduled: result.stats.unscheduledCount,
          unscheduledDetails: result.unscheduled,
          stats: result.stats,
        };
      } catch (err) {
        logger.error('Error generating schedule:', err);
        error.value = scheduler.error.value || 'Failed to generate schedule';
        throw err;
      }
    }
  }

  async function clearSchedule(
    tournamentId: string,
    categoryId: string,
    levelId?: string
  ): Promise<{ cleared: number }> {
    const scheduler = useMatchScheduler();
    return await scheduler.clearSchedule(tournamentId, categoryId, levelId);
  }

  // Update match schedule (court + time) without marking court as in_use
  // Used by auto-schedule to pre-assign courts and times for future matches
  async function updateMatchSchedule(
    tournamentId: string,
    matchId: string,
    categoryId: string,
    courtId: string,
    scheduledTime: Date
  ): Promise<void> {
    try {
      await setDoc(
        doc(db, `tournaments/${tournamentId}/categories/${categoryId}/match_scores`, matchId),
        {
          courtId,
          scheduledTime: Timestamp.fromDate(scheduledTime),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
    } catch (err) {
      logger.error('Error updating match schedule:', err);
      throw err;
    }
  }

  /** Kept for the super-admin org switch: there is no list stream to stop, so clear the list for a refetch. */
  function unsubscribeTournaments(): void {
    tournaments.value = [];
  }

  function unsubscribeAll(): void {
    // Nothing to tear down: tournaments, categories and courts are fetched, not streamed.
  }

  function clearCurrentTournament(): void {
    currentTournament.value = null;
    categories.value = [];
    courts.value = [];
    members.value = [];
  }

  return {
    // State
    tournaments,
    currentTournament,
    categories,
    courts,
    members,
    loading,
    error,
    // Getters
    activeTournaments,
    draftTournaments,
    registrationOpenTournaments,
    availableCourts,
    // Actions
    fetchTournaments,
    unsubscribeTournaments,
    subscribeTournaments,
    fetchTournament,
    subscribeTournament,
    fetchTournamentMembers,
    loadVolunteerTournament,
    createTournament,
    updateTournament,
    transitionState,
    updateTournamentStatus,
    deleteTournament,
    addTournamentMember,
    removeTournamentMember,
    addOrganizer,
    removeOrganizer,
    fetchVolunteerAccess,
    setVolunteerPin,
    revokeVolunteerSessions,
    saveTournamentBranding,
    addCategory,
    updateCategory,
    deleteCategory,
    toggleCategoryCheckin,
    addCourt,
    updateCourt,
    deleteCourt,
    setCourtMaintenance,
    restoreCourtFromMaintenance,
    resetScheduleForCategory,
    assignMatchToCourt,
    releaseCourtManual,
    getNextQueuedMatch,
    generateBracket,
    generatePoolEliminationBracket,
    fetchCategoryLevels,
    generateCategoryLevels,
    regenerateBracket,
    regeneratePools,
    generateSchedule,
    clearSchedule,
    updateMatchSchedule,
    unsubscribeAll,
    clearCurrentTournament,
  };
});

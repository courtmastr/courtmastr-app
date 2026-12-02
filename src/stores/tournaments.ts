// Tournament Store — tournaments, settings, lifecycle, members, categories, courts, levels and branding on the
// CourtMastr API (ADR-001 E8). Brackets live in useBracketStore, matches in useMatchStore, scoring in useScoringStore,
// court assignment and the queue in useCourtQueueStore, and schedules in useMatchScheduleStore.
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, collectPages, newIdempotencyKey, toIso, volunteerAuth, type Schema } from '@/services/api';
import { mapCategory, mapCourt, mapTournament } from '@/services/apiMappers';
import { uploadFile } from '@/services/uploads';
import { useAuthStore } from '@/stores/auth';
import { useOrganizationsStore } from '@/stores/organizations';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { getTournamentStateIndex } from '@/guards/tournamentState';
import type {
  Tournament,
  TournamentStatus,
  TournamentLifecycleState,
  TournamentSettings,
  ScoringConfig,
  TournamentSponsor,
  TournamentVolunteerAccess,
  TournamentVolunteerAccessEntry,
  Category,
  Court,
  LevelDefinition,
  VolunteerRole,
} from '@/types';
import { logger } from '@/utils/logger';

/** GET /tournaments rebuilds the whole visible list on every page, so the app loads it in as few pages as it can. */
export const TOURNAMENTS_PAGE = 1000;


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
  'minRestTimeMinutes', 'matchDurationMinutes', 'bufferMinutes', 'allowSelfRegistration', 'requireApproval', 'allowSelfCheckIn', 'requireCheckIn',
  'autoAssignEnabled', 'autoStartEnabled', 'autoReadyLeadMinutes', 'emergencyScheduleBufferMinutes',
  'autoAssignDueWindowMinutes', 'autoAssignHeldMatchIds', 'gamesPerMatch', 'pointsToWin', 'mustWinBy', 'maxPoints', 'rankingPresetDefault',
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
          : call(api.GET('/tournaments', { params: { query: { cursor, limit: TOURNAMENTS_PAGE } } }), { toast: 'Failed to load tournaments' }),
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
    // A PIN volunteer has no staff token: the staff read would answer 401 and raise a toast (#246).
    if (!useAuthStore().isAuthenticated) {
      const session = useVolunteerAccessStore().currentSession;
      if (session?.tournamentId === tournamentId) {
        await loadVolunteerTournament(tournamentId, session);
        return;
      }
    }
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
    session: { sessionToken: string; role: VolunteerRole; tournamentName?: string; slug?: string; scoring?: ScoringConfig },
  ): Promise<void> {
    const headers = volunteerAuth(session.sessionToken);
    const now = new Date();
    // The session's scoring decides when a game is won; without it the badminton defaults stand in.
    const scoring = session.scoring ?? { gamesPerMatch: 3, pointsToWin: 21, mustWinBy: 2, maxPoints: 30 };
    if (currentTournament.value?.id === tournamentId && session.scoring) {
      currentTournament.value = {
        ...currentTournament.value,
        settings: { ...currentTournament.value.settings, ...scoring },
      };
    }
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
          gamesPerMatch: scoring.gamesPerMatch,
          pointsToWin: scoring.pointsToWin,
          mustWinBy: scoring.mustWinBy,
          maxPoints: scoring.maxPoints,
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
        ...(tournamentData.kind ? { kind: tournamentData.kind } : {}),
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
      { toast: 'Could not change the tournament state' },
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
      joinCode: access.joinCode ?? null,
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

  /** The org venue a tournament plays at (spec 03). Its own venue has the tournament's id; an org venue's courts change only
   *  through the venue routes, which the tournament routes refuse with VENUE_SHARED. */
  const orgVenueOf = (tournamentId: string): { orgId: string; venueId: string } | null => {
    const t = currentTournament.value;
    return t?.id === tournamentId && t.orgId && t.venueId && t.venueId !== tournamentId ? { orgId: t.orgId, venueId: t.venueId } : null;
  };

  /** A venue court as this tournament sees it; the venue view has no match on it, so keep the one already known. */
  const venueCourtFor = (tournamentId: string, c: Schema<'VenueCourt'>): Court => ({
    id: c.id,
    tournamentId,
    name: c.name,
    number: c.number,
    status: c.status,
    currentMatchId: courts.value.find((known) => known.id === c.id)?.currentMatchId,
    createdAt: new Date(c.createdAt),
    updatedAt: new Date(c.updatedAt),
  });

  async function addCourt(
    tournamentId: string,
    courtData: Omit<Court, 'id' | 'tournamentId' | 'createdAt' | 'updatedAt'>
  ): Promise<string> {
    try {
      const body = { name: courtData.name, number: courtData.number };
      const header = { 'Idempotency-Key': newIdempotencyKey() };
      const venue = orgVenueOf(tournamentId);
      if (venue) {
        const created = await call(api.POST('/orgs/{orgId}/venues/{venueId}/courts', { params: { path: venue, header }, body }), { toast: false });
        return rememberCourt(venueCourtFor(tournamentId, created)).id;
      }
      const created = await call(api.POST('/tournaments/{tournamentId}/courts', { params: { path: { tournamentId }, header }, body }), { toast: false });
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
        const venue = orgVenueOf(tournamentId);
        if (venue) {
          const updated = await call(api.PATCH('/orgs/{orgId}/venues/{venueId}/courts/{courtId}', { params: { path: { ...venue, courtId } }, body }), { toast: false });
          rememberCourt(venueCourtFor(tournamentId, updated));
        } else {
          const updated = await call(api.PATCH('/tournaments/{tournamentId}/courts/{courtId}', { params: { path: { tournamentId, courtId } }, body }), { toast: false });
          rememberCourt(mapCourt(updated));
        }
      }
      if (updates.status === 'maintenance') await setCourtMaintenance(tournamentId, courtId);
      else if (updates.status === 'available') await restoreCourtFromMaintenance(tournamentId, courtId);
    } catch (err) {
      logger.error('Error updating court:', err);
      throw err;
    }
  }

  /** Stores the dragged order as court numbers 1 to n (spec 06 6b), through the venue route at an org venue. */
  async function reorderCourts(tournamentId: string, courtIds: string[]): Promise<void> {
    try {
      const body = { courtIds };
      const venue = orgVenueOf(tournamentId);
      const numbered = venue
        ? (await call(api.PUT('/orgs/{orgId}/venues/{venueId}/courts/order', { params: { path: venue }, body }), { toast: false })).map((c) => venueCourtFor(tournamentId, c))
        : (await call(api.PUT('/tournaments/{tournamentId}/courts/order', { params: { path: { tournamentId } }, body }), { toast: false })).map(mapCourt);
      courts.value = numbered.sort((a, b) => a.number - b.number);
    } catch (err) {
      logger.error('Error reordering courts:', err);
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
      const venue = orgVenueOf(tournamentId);
      if (venue) await call(api.DELETE('/orgs/{orgId}/venues/{venueId}/courts/{courtId}', { params: { path: { ...venue, courtId } } }), { toast: false });
      else await call(api.DELETE('/tournaments/{tournamentId}/courts/{courtId}', { params: { path: { tournamentId, courtId } } }), { toast: false });
      courts.value = courts.value.filter((c) => c.id !== courtId);
    } catch (err) {
      logger.error('Error deleting court:', err);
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
    reorderCourts,
    deleteCourt,
    setCourtMaintenance,
    restoreCourtFromMaintenance,
    releaseCourtManual,
    fetchCategoryLevels,
    unsubscribeAll,
    clearCurrentTournament,
  };
});

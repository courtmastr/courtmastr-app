// Registration Store — tournament players and registrations on the CourtMastr API (ADR-001 E8): CRUD, approval,
// check-in (staff or volunteer session), no-show, seeds, payment and bib numbers. The server writes the audit trail.
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { api, call, collectPages, isApiError, newIdempotencyKey, volunteerAuth, type Schema } from '@/services/api';
import { mapPlayer, mapRegistration } from '@/services/apiMappers';
import type { Registration, RegistrationStatus, Player } from '@/types';
import { useAuthStore } from '@/stores/auth';
import { useVolunteerAccessStore } from '@/stores/volunteerAccess';
import { logger } from '@/utils/logger';
import { playerFullName } from '@/utils/participantNames';
import { formatCheckInDateKey } from '@courtmastr/domain';

type PaymentStatus = 'unpaid' | 'paid' | 'partial' | 'refunded';

export interface SelfRegistrationInput {
  categoryId: string;
  partner?: { firstName: string; lastName: string; email?: string; phone?: string };
  teamName?: string;
}

const teamNameOf = (main: Player | undefined, partner: Player | undefined): string | undefined =>
  main && partner ? `${playerFullName(main)} / ${playerFullName(partner)}` : undefined;

export const useRegistrationStore = defineStore('registrations', () => {
  // State
  const registrations = ref<Registration[]>([]);
  const players = ref<Player[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  /** The tournament the lists above belong to. */
  const loadedTournamentId = ref<string | null>(null);
  /** People counter for a volunteer desk, which cannot list the roster (SEC-08): counts only, from the kiosk search. */
  const checkInSummary = ref<Schema<'KioskCheckInSummary'> | null>(null);

  // Getters
  const pendingRegistrations = computed(() =>
    registrations.value.filter((r) => r.status === 'pending')
  );

  const approvedRegistrations = computed(() =>
    registrations.value.filter((r) => r.status === 'approved')
  );

  const checkedInRegistrations = computed(() =>
    registrations.value.filter((r) => r.status === 'checked_in')
  );

  const registrationsByCategory = computed(() => {
    const grouped: Record<string, Registration[]> = {};
    for (const reg of registrations.value) {
      if (!grouped[reg.categoryId]) {
        grouped[reg.categoryId] = [];
      }
      grouped[reg.categoryId].push(reg);
    }
    return grouped;
  });

  /** A check-in volunteer session for this tournament, used when no staff user is signed in. */
  const volunteerHeaders = (tournamentId: string): { Authorization: string } | undefined => {
    const authStore = useAuthStore();
    if (authStore.isAuthenticated) return undefined;
    const token = useVolunteerAccessStore().tokenFor(tournamentId, 'checkin');
    return token ? volunteerAuth(token) : undefined;
  };

  /**
   * Background roster loads: a refusal is expected for roles the spec does not let list them (scorekeepers on
   * players, players and visitors on both). The server decides; the client stays quiet and shows an empty list (#246).
   */
  const QUIET_REFUSALS = [401, 403] as const;
  const isQuietRefusal = (err: unknown): boolean =>
    isApiError(err) && (QUIET_REFUSALS as readonly number[]).includes(err.status);

  const remember = (registration: Registration): Registration => {
    const index = registrations.value.findIndex((r) => r.id === registration.id);
    if (index === -1) registrations.value = [registration, ...registrations.value];
    else registrations.value.splice(index, 1, registration);
    return registration;
  };

  const rememberPlayer = (player: Player): Player => {
    const index = players.value.findIndex((p) => p.id === player.id);
    if (index === -1) players.value = [...players.value, player];
    else players.value.splice(index, 1, player);
    return player;
  };

  // Registrations ------------------------------------------------------------------------------------------------

  /**
   * After a volunteer check-in or undo, keeps the search-row registration (keyed and named from the kiosk projection)
   * and takes only the check-in state from the server, because a volunteer cannot read the players behind it.
   */
  const rememberCheckIn = (updated: Registration, volunteer: boolean): void => {
    const existing = registrations.value.find((r) => r.id === updated.id);
    if (!volunteer || !existing) {
      remember(updated);
      return;
    }
    remember({
      ...existing,
      status: updated.status,
      isCheckedIn: updated.isCheckedIn,
      checkedInAt: updated.checkedInAt,
      dailyCheckIns: updated.dailyCheckIns,
    });
  };

  /**
   * Volunteer desks cannot list registrations (SEC-08), so they search the kiosk projection instead. Each candidate
   * becomes a registration row keyed by its registration id (no player ids) and named by its display name; one
   * check-in covers the whole registration. Staff sessions keep the full list and do not call this.
   */
  async function searchCheckInCandidates(
    tournamentId: string,
    query: string,
    categories: readonly { id: string; name: string }[],
  ): Promise<void> {
    const q = query.trim();
    if (q.length < 2) return;
    const headers = volunteerHeaders(tournamentId);
    try {
      const result = await call(
        api.GET('/tournaments/{tournamentId}/kiosk/check-in-candidates', {
          params: { path: { tournamentId }, query: { q: q.slice(0, 60) } },
          headers,
        }),
        { toast: 'Failed to search participants' },
      );
      if (result.checkInSummary) checkInSummary.value = result.checkInSummary;
      const todayKey = formatCheckInDateKey(new Date());
      for (const candidate of result.items) {
        remember({
          id: candidate.registrationId,
          tournamentId,
          categoryId: categories.find((c) => c.name === candidate.categoryName)?.id ?? candidate.categoryName ?? '',
          participantType: candidate.participants.length > 1 ? 'team' : 'player',
          playerId: candidate.registrationId,
          teamName: candidate.displayName,
          status: 'approved',
          isCheckedIn: candidate.checkedIn,
          dailyCheckIns: candidate.checkedIn ? { [todayKey]: { checkedInAt: new Date(), source: 'volunteer' } } : undefined,
          registeredBy: '',
          registeredAt: new Date(),
        });
      }
    } catch (err) {
      logger.error('Error searching check-in candidates:', err);
      throw err;
    }
  }


  /** The volunteer desk's header counter: the kiosk search without a query returns only the counts (item 26). */
  async function fetchCheckInSummary(tournamentId: string): Promise<void> {
    try {
      const result = await call(
        api.GET('/tournaments/{tournamentId}/kiosk/check-in-candidates', {
          params: { path: { tournamentId } },
          headers: volunteerHeaders(tournamentId),
        }),
        { toast: false },
      );
      checkInSummary.value = result.checkInSummary ?? null;
    } catch (err) {
      logger.error('Error loading the check-in counter:', err);
      throw err;
    }
  }

  async function fetchRegistrations(tournamentId: string, categoryId?: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      if (volunteerHeaders(tournamentId)) {
        // Volunteer sessions cannot list registrations (SEC-08); the kiosk search covers lookups. Match responses
        // carry participant names (#241) for roles that cannot list them.
        registrations.value = [];
        return;
      }
      const items = await collectPages((cursor) =>
        call(
          api.GET('/tournaments/{tournamentId}/registrations', {
            params: { path: { tournamentId }, query: { cursor, limit: 100, categoryId } },
          }),
          { toast: 'Failed to load registrations', quietStatuses: QUIET_REFUSALS },
        ),
      );
      loadedTournamentId.value = tournamentId;
      registrations.value = items
        .map(mapRegistration)
        .sort((a, b) => b.registeredAt.getTime() - a.registeredAt.getTime());
    } catch (err) {
      if (isQuietRefusal(err)) {
        registrations.value = [];
        return;
      }
      logger.error('Error fetching registrations:', err);
      error.value = 'Failed to load registrations';
    } finally {
      loading.value = false;
    }
  }

  /** Lists are REST with refetch on navigation (ADR-001 4.5). */
  function subscribeRegistrations(tournamentId: string, categoryId?: string): void {
    void fetchRegistrations(tournamentId, categoryId);
  }

  async function createRegistration(
    tournamentId: string,
    registrationData: Omit<Registration, 'id' | 'registeredAt' | 'approvedAt' | 'approvedBy'>
  ): Promise<string> {
    try {
      if (!registrationData.playerId) throw new Error('A registration needs a player');
      const status = registrationData.status === 'pending' ? 'pending' : 'approved';
      const body: Schema<'RegistrationCreate'> = {
        categoryId: registrationData.categoryId,
        participantType: registrationData.participantType,
        playerId: registrationData.playerId,
        partnerPlayerId: registrationData.partnerPlayerId || undefined,
        teamName: registrationData.teamName || undefined,
        seed: registrationData.seed ?? undefined,
        bibNumber: registrationData.bibNumber ?? undefined,
        paymentStatus: registrationData.paymentStatus,
        paymentNote: registrationData.paymentNote || undefined,
        status,
      };
      const created = await call(
        api.POST('/tournaments/{tournamentId}/registrations', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body,
        }),
        { toast: false },
      );
      return remember(mapRegistration(created)).id;
    } catch (err) {
      logger.error('Error creating registration:', err);
      throw err;
    }
  }

  /** O19 self-registration: the signed-in caller becomes the primary player, one category per call. */
  async function selfRegister(tournamentId: string, input: SelfRegistrationInput): Promise<Registration> {
    const created = await call(
      api.POST('/tournaments/{tournamentId}/self-registrations', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { categoryId: input.categoryId, partner: input.partner, teamName: input.teamName || undefined },
      }),
      { toast: false },
    );
    return mapRegistration(created);
  }

  const registrationAction = async (
    tournamentId: string,
    registrationId: string,
    action: 'approve' | 'reject' | 'withdraw' | 'reinstate',
  ): Promise<void> => {
    const params = { path: { tournamentId, registrationId }, header: { 'Idempotency-Key': newIdempotencyKey() } };
    const toast = `Failed to ${action} registration`;
    const updated = action === 'approve'
      ? await call(api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/approve', { params }), { toast })
      : action === 'reject'
        ? await call(api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/reject', { params, body: {} }), { toast })
        : action === 'withdraw'
          ? await call(api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/withdraw', { params, body: {} }), { toast })
          : await call(api.POST('/tournaments/{tournamentId}/registrations/{registrationId}/reinstate', { params }), { toast });
    remember(mapRegistration(updated));
  };

  /** Status changes are commands on the API; this maps a target status to its command. */
  async function updateRegistrationStatus(
    tournamentId: string,
    registrationId: string,
    status: RegistrationStatus,
  ): Promise<void> {
    const current = registrations.value.find((r) => r.id === registrationId);
    switch (status) {
      case 'approved':
        if (current?.status === 'withdrawn' || current?.status === 'rejected') await registrationAction(tournamentId, registrationId, 'reinstate');
        else if (current?.status === 'checked_in') await undoCheckInRegistration(tournamentId, registrationId);
        else if (current?.status === 'no_show') await undoNoShowRegistration(tournamentId, registrationId);
        else await registrationAction(tournamentId, registrationId, 'approve');
        return;
      case 'rejected':
        await registrationAction(tournamentId, registrationId, 'reject');
        return;
      case 'withdrawn':
        await registrationAction(tournamentId, registrationId, 'withdraw');
        return;
      case 'checked_in':
        await checkInRegistration(tournamentId, registrationId);
        return;
      case 'no_show':
        await markNoShowRegistration(tournamentId, registrationId);
        return;
      default:
        throw new Error(`Cannot set registration status to ${status}`);
    }
  }

  async function approveRegistration(tournamentId: string, registrationId: string): Promise<void> {
    await registrationAction(tournamentId, registrationId, 'approve');
  }

  async function rejectRegistration(tournamentId: string, registrationId: string): Promise<void> {
    await registrationAction(tournamentId, registrationId, 'reject');
  }

  async function withdrawRegistration(tournamentId: string, registrationId: string): Promise<void> {
    await registrationAction(tournamentId, registrationId, 'withdraw');
  }

  async function reinstateRegistration(tournamentId: string, registrationId: string): Promise<void> {
    await registrationAction(tournamentId, registrationId, 'reinstate');
  }

  /** Checks in the whole registration, or one participant of a doubles team; the server tracks day presence. */
  async function checkInRegistration(
    tournamentId: string,
    registrationId: string,
    participantId?: string,
  ): Promise<void> {
    const headers = volunteerHeaders(tournamentId);
    const updated = await call(
      api.PUT('/tournaments/{tournamentId}/registrations/{registrationId}/check-in', {
        params: { path: { tournamentId, registrationId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: participantId ? { participantIds: [participantId] } : {},
        headers,
      }),
      { toast: false },
    );
    rememberCheckIn(mapRegistration(updated), Boolean(headers));
  }

  /** The roster entry's player code ("ABCD-EFGH"), which links it to a player account with a different email (PD-2). */
  async function fetchPlayerLinkCode(tournamentId: string, playerId: string): Promise<string> {
    const result = await call(
      api.POST('/tournaments/{tournamentId}/players/{playerId}/link-code', { params: { path: { tournamentId, playerId } } }),
      { toast: 'Could not get the player code' },
    );
    return result.displayCode;
  }

  async function undoCheckInRegistration(tournamentId: string, registrationId: string): Promise<void> {
    const headers = volunteerHeaders(tournamentId);
    const updated = await call(
      api.DELETE('/tournaments/{tournamentId}/registrations/{registrationId}/check-in', {
        params: { path: { tournamentId, registrationId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        headers,
      }),
      { toast: false },
    );
    rememberCheckIn(mapRegistration(updated), Boolean(headers));
  }

  async function markNoShowRegistration(tournamentId: string, registrationId: string): Promise<void> {
    const updated = await call(
      api.PUT('/tournaments/{tournamentId}/registrations/{registrationId}/no-show', {
        params: { path: { tournamentId, registrationId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
      }),
      { toast: 'Failed to mark no-show' },
    );
    remember(mapRegistration(updated));
  }

  async function undoNoShowRegistration(tournamentId: string, registrationId: string): Promise<void> {
    const updated = await call(
      api.DELETE('/tournaments/{tournamentId}/registrations/{registrationId}/no-show', {
        params: { path: { tournamentId, registrationId } },
      }),
      { toast: 'Failed to undo no-show' },
    );
    remember(mapRegistration(updated));
  }

  const patchRegistration = async (
    tournamentId: string,
    registrationId: string,
    body: Schema<'RegistrationUpdate'>,
    toast: string,
  ): Promise<void> => {
    const updated = await call(
      api.PATCH('/tournaments/{tournamentId}/registrations/{registrationId}', {
        params: { path: { tournamentId, registrationId } },
        body,
        headers: volunteerHeaders(tournamentId),
      }),
      { toast },
    );
    remember(mapRegistration(updated));
  };

  /**
   * Gives the player's person a bib, decided on the server (slice 2a): the bib they already hold, else the smallest free
   * number at or above `from`. One bib per person per tournament, so every registration of the player shows it.
   */
  async function claimPlayerBib(tournamentId: string, playerId: string, from?: number): Promise<number> {
    try {
      const result = await call(
        api.POST('/tournaments/{tournamentId}/players/{playerId}/bib', {
          params: { path: { tournamentId, playerId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: from ? { from } : {},
          headers: volunteerHeaders(tournamentId),
        }),
        { toast: 'Failed to assign bib number' },
      );
      const bib = result.bib;
      if (bib === null) throw new Error('The server issued no bib number.');
      registrations.value = registrations.value.map((r) =>
        r.playerId === playerId || r.partnerPlayerId === playerId
          ? { ...r, participantBibs: { ...r.participantBibs, [playerId]: bib }, ...(r.playerId === playerId ? { bibNumber: bib } : {}) }
          : r,
      );
      return bib;
    } catch (err) {
      logger.error('Error assigning bib number:', err);
      throw err;
    }
  }

  async function setSeed(tournamentId: string, registrationId: string, seed: number): Promise<void> {
    await updateSeed(tournamentId, registrationId, seed);
  }

  async function updateSeed(tournamentId: string, registrationId: string, seed: number | null): Promise<void> {
    await batchUpdateSeeds(tournamentId, [{ registrationId, seed }]);
  }

  /** Seeds are set per category (PUT .../categories/{id}/seeds); updates for several categories are grouped. */
  async function batchUpdateSeeds(
    tournamentId: string,
    updates: { registrationId: string; seed: number | null }[]
  ): Promise<void> {
    if (!updates.length) return;
    try {
      const byCategory = new Map<string, { registrationId: string; seed: number | null }[]>();
      for (const update of updates) {
        const categoryId = registrations.value.find((r) => r.id === update.registrationId)?.categoryId;
        if (!categoryId) throw new Error(`Registration ${update.registrationId} is not loaded`);
        byCategory.set(categoryId, [...(byCategory.get(categoryId) ?? []), update]);
      }
      for (const [categoryId, seeds] of byCategory) {
        await call(
          api.PUT('/tournaments/{tournamentId}/categories/{categoryId}/seeds', {
            params: { path: { tournamentId, categoryId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
            body: { seeds },
          }),
          { toast: 'Failed to update seeds' },
        );
      }
      const seedById = new Map(updates.map((u) => [u.registrationId, u.seed]));
      registrations.value = registrations.value.map((r) =>
        seedById.has(r.id) ? { ...r, seed: seedById.get(r.id) ?? undefined } : r,
      );
    } catch (err) {
      logger.error('Error batch updating seeds:', err);
      throw err;
    }
  }

  async function updatePaymentStatus(
    tournamentId: string,
    registrationId: string,
    paymentStatus: PaymentStatus,
    paymentNote?: string
  ): Promise<void> {
    await patchRegistration(
      tournamentId,
      registrationId,
      { paymentStatus, ...(paymentNote !== undefined ? { paymentNote } : {}) },
      'Failed to update payment status',
    );
  }

  async function deleteRegistration(tournamentId: string, registrationId: string): Promise<void> {
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}/registrations/{registrationId}', { params: { path: { tournamentId, registrationId } } }),
        { toast: false },
      );
      registrations.value = registrations.value.filter((r) => r.id !== registrationId);
    } catch (err) {
      logger.error('Error deleting registration:', err);
      throw err;
    }
  }

  // Players ------------------------------------------------------------------------------------------------------

  async function fetchPlayers(tournamentId: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      if (volunteerHeaders(tournamentId)) {
        players.value = [];
        return;
      }
      const items = await collectPages((cursor) =>
        call(api.GET('/tournaments/{tournamentId}/players', { params: { path: { tournamentId }, query: { cursor, limit: 100 } } }), {
          toast: 'Failed to load players',
          quietStatuses: QUIET_REFUSALS,
        }),
      );
      loadedTournamentId.value = tournamentId;
      players.value = items
        .map(mapPlayer)
        .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));
    } catch (err) {
      if (isQuietRefusal(err)) {
        players.value = [];
        return;
      }
      logger.error('Error fetching players:', err);
      error.value = 'Failed to load players';
    } finally {
      loading.value = false;
    }
  }

  function subscribePlayers(tournamentId: string): void {
    void fetchPlayers(tournamentId);
  }

  /**
   * Adds a tournament player. The server links it to the platform identity (by `chosenPlayerId` when the organizer
   * picked an existing player, otherwise by email) and returns the tournament player id.
   */
  async function addPlayer(
    tournamentId: string,
    playerData: Omit<Player, 'id' | 'createdAt' | 'updatedAt'>,
    chosenPlayerId?: string | null,
  ): Promise<string> {
    try {
      const created = await call(
        api.POST('/tournaments/{tournamentId}/players', {
          params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
          body: {
            firstName: playerData.firstName.trim(),
            lastName: playerData.lastName.trim(),
            email: playerData.email?.trim() || undefined,
            phone: playerData.phone?.trim() || undefined,
            skillLevel: playerData.skillLevel ?? undefined,
            globalPlayerId: chosenPlayerId || undefined,
          },
        }),
        { toast: false },
      );
      return rememberPlayer(mapPlayer(created)).id;
    } catch (err) {
      logger.error('Error adding player:', err);
      throw err;
    }
  }

  /** Updates the player and keeps doubles team names in step with the new name. */
  async function updatePlayer(
    tournamentId: string,
    playerId: string,
    updates: Partial<Player>
  ): Promise<void> {
    try {
      const body: Schema<'PlayerUpdate'> = {};
      if (updates.firstName !== undefined) body.firstName = updates.firstName;
      if (updates.lastName !== undefined) body.lastName = updates.lastName;
      if (updates.email !== undefined) body.email = updates.email?.trim() || null;
      if (updates.phone !== undefined) body.phone = updates.phone?.trim() || null;
      if (updates.skillLevel !== undefined) body.skillLevel = updates.skillLevel ?? null;
      const updated = await call(
        api.PATCH('/tournaments/{tournamentId}/players/{playerId}', { params: { path: { tournamentId, playerId } }, body }),
        { toast: false },
      );
      rememberPlayer(mapPlayer(updated));

      if (updates.firstName !== undefined || updates.lastName !== undefined) {
        const affected = registrations.value.filter(
          (r) => r.teamName && (r.playerId === playerId || r.partnerPlayerId === playerId)
        );
        for (const reg of affected) {
          const teamName = teamNameOf(
            players.value.find((p) => p.id === reg.playerId),
            players.value.find((p) => p.id === reg.partnerPlayerId),
          );
          if (teamName && teamName !== reg.teamName) {
            await patchRegistration(tournamentId, reg.id, { teamName }, 'Failed to update team name');
          }
        }
      }
    } catch (err) {
      logger.error('Error updating player:', err);
      throw err;
    }
  }

  async function reassignRegistrationPlayer(
    tournamentId: string,
    registrationId: string,
    slot: 'player' | 'partner',
    newPlayerId: string
  ): Promise<void> {
    try {
      const reg = registrations.value.find((r) => r.id === registrationId);
      if (!reg) throw new Error(`Registration ${registrationId} not found`);
      const updatedPlayerId = slot === 'player' ? newPlayerId : reg.playerId;
      const updatedPartnerId = slot === 'partner' ? newPlayerId : reg.partnerPlayerId;
      const teamName = teamNameOf(
        players.value.find((p) => p.id === updatedPlayerId),
        players.value.find((p) => p.id === updatedPartnerId),
      ) ?? reg.teamName;
      await patchRegistration(
        tournamentId,
        registrationId,
        {
          ...(slot === 'player' ? { playerId: newPlayerId } : { partnerPlayerId: newPlayerId }),
          ...(teamName !== undefined ? { teamName } : {}),
        },
        'Failed to reassign player',
      );
    } catch (err) {
      logger.error('Error reassigning registration player:', err);
      throw err;
    }
  }

  async function deletePlayer(playerId: string, tournamentId?: string): Promise<void> {
    const scopedTournamentId = tournamentId ?? loadedTournamentId.value;
    if (!scopedTournamentId) throw new Error('No tournament loaded');
    try {
      await call(
        api.DELETE('/tournaments/{tournamentId}/players/{playerId}', { params: { path: { tournamentId: scopedTournamentId, playerId } } }),
        { toast: false },
      );
      players.value = players.value.filter((p) => p.id !== playerId);
    } catch (err) {
      logger.error('Error deleting player:', err);
      throw err;
    }
  }

  async function bulkImportPlayers(
    tournamentId: string,
    playersData: Omit<Player, 'id' | 'createdAt' | 'updatedAt'>[]
  ): Promise<string[]> {
    const playerIds: string[] = [];
    for (const playerData of playersData) {
      try {
        playerIds.push(await addPlayer(tournamentId, playerData));
      } catch (err) {
        logger.error('Error importing player:', playerData, err);
      }
    }
    return playerIds;
  }

  /** Server-side bulk import of registration rows (players are created or linked as needed). */
  async function importRegistrations(
    tournamentId: string,
    request: Schema<'RegistrationImportRequest'>,
  ): Promise<Schema<'RegistrationImportResult'>> {
    const result = (await call(
      api.POST('/tournaments/{tournamentId}/registrations/imports', {
        params: { path: { tournamentId }, header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: request,
      }),
      { toast: 'Import failed' },
    )) as Schema<'RegistrationImportResult'>;
    if (!request.dryRun) {
      await Promise.all([fetchPlayers(tournamentId), fetchRegistrations(tournamentId)]);
    }
    return result;
  }

  function getPlayerById(playerId: string): Player | undefined {
    return players.value.find((p) => p.id === playerId);
  }

  function unsubscribeAll(): void {
    // Nothing to tear down: registrations and players are fetched, not streamed.
    checkInSummary.value = null;
  }

  return {
    // State
    registrations,
    players,
    loading,
    error,
    checkInSummary,
    // Getters
    pendingRegistrations,
    approvedRegistrations,
    checkedInRegistrations,
    registrationsByCategory,
    // Actions
    fetchRegistrations,
    subscribeRegistrations,
    fetchPlayers,
    subscribePlayers,
    addPlayer,
    updatePlayer,
    reassignRegistrationPlayer,
    deletePlayer,
    bulkImportPlayers,
    importRegistrations,
    createRegistration,
    selfRegister,
    updateRegistrationStatus,
    approveRegistration,
    rejectRegistration,
    checkInRegistration,
    undoCheckInRegistration,
    fetchPlayerLinkCode,
    searchCheckInCandidates,
    fetchCheckInSummary,
    withdrawRegistration,
    reinstateRegistration,
    setSeed,
    updateSeed,
    batchUpdateSeeds,
    updatePaymentStatus,
    deleteRegistration,
    getPlayerById,
    markNoShowRegistration,
    undoNoShowRegistration,
    claimPlayerBib,
    unsubscribeAll,
  };
});

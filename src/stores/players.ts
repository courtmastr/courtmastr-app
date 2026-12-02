// Global Player Store — the platform player directory on the CourtMastr API (GET/POST /players, org rosters,
// GET/PATCH /players/{id}). The server owns identity matching (find-or-create by email).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, call, collectPages, newIdempotencyKey } from '@/services/api';
import { mapGlobalPlayer, mapPlayerSummary } from '@/services/apiMappers';
import { useAuthStore } from '@/stores/auth';
import type { GlobalPlayer } from '@/types';
import { logger } from '@/utils/logger';

const PUBLIC_SEARCH_MIN_LENGTH = 2;

const splitDisplayName = (displayName: string): Pick<GlobalPlayer, 'firstName' | 'lastName'> => {
  const [firstName = '', ...rest] = displayName.trim().split(/\s+/);
  return { firstName, lastName: rest.join(' ') };
};

/** GET /orgs/{orgId}/players page size: the list is rebuilt from every roster per request, so one large page beats many small ones. */
export const ORG_PLAYERS_PAGE = 2000;
/** Platform admin: org rosters requested at once (each one reads every tournament of that org). */
export const ORG_PLAYERS_CONCURRENCY = 4;

export const usePlayersStore = defineStore('players', () => {
  const players = ref<GlobalPlayer[]>([]);
  /** Player id -> the org rosters it was loaded from (fetchPlayersOfOrgs only; empty otherwise). */
  const playerOrgIds = ref<Record<string, string[]>>({});
  const loading = ref(false);
  const error = ref<string | null>(null);

  const sortByName = (list: GlobalPlayer[]): GlobalPlayer[] =>
    [...list].sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));

  /** Returns the platform player id for this email, creating the player when none exists. */
  const findOrCreateByEmail = async (
    email: string,
    data: Pick<GlobalPlayer, 'firstName' | 'lastName' | 'phone' | 'skillLevel'>
  ): Promise<string> => {
    const player = await call(
      api.POST('/players', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          firstName: data.firstName,
          lastName: data.lastName,
          email: email.trim(),
          phone: data.phone ?? undefined,
          skillLevel: data.skillLevel ?? undefined,
        },
      }),
      { toast: 'Failed to save player' },
    );
    return player.id;
  };

  /**
   * Signed-in staff search the directory; the public page searches the public projection (q required).
   * `publicOnly` searches the public projection for everyone (the /find page lists players of public tournaments).
   */
  const fetchPlayers = async (q?: string, options?: { publicOnly?: boolean }): Promise<void> => {
    loading.value = true;
    error.value = null;
    try {
      const authStore = useAuthStore();
      if (authStore.isAuthenticated && !options?.publicOnly) {
        // GET /players answers 400 QUERY_REQUIRED without a name prefix or email: nothing to list yet.
        if (!q?.trim()) {
          players.value = [];
          return;
        }
        const items = await collectPages(
          (cursor) => call(api.GET('/players', { params: { query: { cursor, limit: 100, q: q || undefined } } }), { toast: false }),
          10,
        );
        players.value = sortByName(items.map(mapPlayerSummary));
        return;
      }
      const term = q?.trim() ?? '';
      if (term.length < PUBLIC_SEARCH_MIN_LENGTH) {
        players.value = [];
        return;
      }
      const page = await call(api.GET('/public/players', { params: { query: { q: term, limit: 100 } } }), { toast: false });
      players.value = sortByName(
        page.items.map((p) => ({
          ...mapPlayerSummary({ id: p.id, ...splitDisplayName(p.displayName), isVerified: p.isVerified }),
        })),
      );
    } catch (err) {
      error.value = 'Failed to fetch players';
      logger.error('Error fetching players:', err);
    } finally {
      loading.value = false;
    }
  };

  /** Lists are REST with refetch on navigation (ADR-001 4.5). */
  const subscribePlayers = (): void => {
    void fetchPlayers();
  };

  const getPlayerById = (id: string): GlobalPlayer | undefined =>
    players.value.find((p) => p.id === id);

  const updatePlayer = async (id: string, updates: Partial<GlobalPlayer>): Promise<void> => {
    try {
      const updated = await call(
        api.PATCH('/players/{playerId}', {
          params: { path: { playerId: id } },
          body: {
            firstName: updates.firstName,
            lastName: updates.lastName,
            email: updates.email === undefined ? undefined : updates.email || null,
            phone: updates.phone === undefined ? undefined : updates.phone || null,
            skillLevel: updates.skillLevel === undefined ? undefined : updates.skillLevel ?? null,
          },
        }),
        { toast: false },
      );
      const mapped = mapGlobalPlayer(updated);
      const index = players.value.findIndex((p) => p.id === id);
      if (index !== -1) players.value.splice(index, 1, mapped);
    } catch (err) {
      logger.error('Error updating player:', err);
      throw err;
    }
  };

  const fetchPlayerById = async (id: string): Promise<GlobalPlayer | null> => {
    try {
      return mapGlobalPlayer(
        await call(api.GET('/players/{playerId}', { params: { path: { playerId: id } } }), { toast: false, quietStatuses: [404] }),
      );
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      logger.error('Error fetching player:', err);
      throw err;
    }
  };

  /** Players who took part in the org's tournaments (GET /orgs/{orgId}/players). */
  const fetchOrgPlayers = async (orgId: string): Promise<void> => {
    loading.value = true;
    error.value = null;
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/orgs/{orgId}/players', { params: { path: { orgId }, query: { cursor, limit: ORG_PLAYERS_PAGE } } }), { toast: false }),
      );
      players.value = sortByName(items.map(mapPlayerSummary));
      playerOrgIds.value = Object.fromEntries(players.value.map((p) => [p.id, [orgId]]));
    } catch (err) {
      error.value = 'Failed to fetch org players';
      logger.error('Error fetching org players:', err);
    } finally {
      loading.value = false;
    }
  };

  /**
   * Platform admins: the rosters of several orgs in one list, each player tagged with its orgs (T-32). Orgs load a few
   * at a time and the list fills in as each one answers, so a slow or failing org neither blanks the page nor holds
   * back the others.
   */
  const fetchPlayersOfOrgs = async (orgIds: readonly string[]): Promise<void> => {
    loading.value = true;
    error.value = null;
    const byId = new Map<string, GlobalPlayer>();
    const orgsById: Record<string, string[]> = {};
    players.value = [];
    playerOrgIds.value = {};
    const failed: string[] = [];
    const merge = (orgId: string, items: readonly Parameters<typeof mapPlayerSummary>[0][]): void => {
      for (const item of items) {
        const player = mapPlayerSummary(item);
        const seen = byId.get(player.id)?.stats?.overall;
        // Entries add up across orgs: each roster counts that org's tournaments only.
        if (seen && player.stats?.overall) player.stats.overall.tournamentsPlayed += seen.tournamentsPlayed;
        byId.set(player.id, player);
        orgsById[player.id] = [...(orgsById[player.id] ?? []), orgId];
      }
      players.value = sortByName([...byId.values()]);
      playerOrgIds.value = { ...orgsById };
    };
    const queue = [...orgIds];
    const worker = async (): Promise<void> => {
      for (let orgId = queue.shift(); orgId !== undefined; orgId = queue.shift()) {
        try {
          const items = await collectPages((cursor) =>
            call(api.GET('/orgs/{orgId}/players', { params: { path: { orgId }, query: { cursor, limit: ORG_PLAYERS_PAGE } } }), { toast: false }),
          );
          merge(orgId, items);
        } catch (err) {
          failed.push(orgId);
          logger.error(`Error fetching players of org ${orgId}:`, err);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(ORG_PLAYERS_CONCURRENCY, orgIds.length) }, worker));
      if (failed.length > 0) error.value = `Could not load players for ${failed.length} of ${orgIds.length} organizations`;
    } finally {
      loading.value = false;
    }
  };

  const unsubscribe = (): void => {
    // Nothing to tear down: players are fetched, not streamed.
  };

  return {
    players,
    playerOrgIds,
    loading,
    error,
    findOrCreateByEmail,
    fetchPlayers,
    fetchOrgPlayers,
    fetchPlayersOfOrgs,
    subscribePlayers,
    getPlayerById,
    updatePlayer,
    fetchPlayerById,
    unsubscribe,
  };
});

import { ref, type Ref } from 'vue';
import { api, call, collectPages } from '@/services/api';
import { fetchPublicTournament, resolveSlugForTournamentId } from '@/services/publicReadModels';
import { logger } from '@/utils/logger';
import type { RegistrationStatus } from '@/types';

/** One of the caller's entries, with the names from the tournament's public read model. */
export interface MyEntry {
  id: string;
  categoryName: string;
  status: RegistrationStatus;
}

/** The caller's registrations grouped by tournament (#248: what a player sees on the dashboard). */
export interface MyTournamentEntries {
  tournamentId: string;
  tournamentName: string;
  slug: string | null;
  state: string | null;
  entries: MyEntry[];
}

export interface UseMyRegistrations {
  items: Ref<MyTournamentEntries[]>;
  loading: Ref<boolean>;
  load: () => Promise<void>;
}

export const useMyRegistrations = (): UseMyRegistrations => {
  const items = ref<MyTournamentEntries[]>([]);
  const loading = ref(false);

  const describe = async (tournamentId: string): Promise<Omit<MyTournamentEntries, 'entries'> & { categories: Map<string, string> }> => {
    const fallback = { tournamentId, tournamentName: 'Tournament', slug: null, state: null, categories: new Map<string, string>() };
    try {
      const slug = await resolveSlugForTournamentId(tournamentId);
      if (!slug) return fallback;
      const result = await fetchPublicTournament(slug);
      if (result.kind !== 'fresh') return { ...fallback, slug };
      return {
        tournamentId,
        tournamentName: result.data.name,
        slug,
        state: result.data.status ?? null,
        categories: new Map(result.data.categories.map((c) => [c.id, c.name])),
      };
    } catch (err) {
      // A tournament that is not published yet keeps its entries under a plain label.
      logger.warn('Could not load the public view of a registered tournament', err);
      return fallback;
    }
  };

  const load = async (): Promise<void> => {
    loading.value = true;
    try {
      const registrations = await collectPages((cursor) =>
        call(api.GET('/me/registrations', { params: { query: { cursor, limit: 100 } } }), { toast: 'Failed to load your registrations' }),
      );
      const byTournament = new Map<string, typeof registrations>();
      for (const r of registrations) byTournament.set(r.tournamentId, [...(byTournament.get(r.tournamentId) ?? []), r]);
      items.value = await Promise.all(
        [...byTournament.entries()].map(async ([tournamentId, regs]) => {
          const { categories, ...tournament } = await describe(tournamentId);
          return {
            ...tournament,
            entries: regs.map((r) => ({ id: r.id, categoryName: categories.get(r.categoryId) ?? 'Event', status: r.status })),
          };
        }),
      );
    } catch (err) {
      logger.error('Error loading my registrations:', err);
      items.value = [];
    } finally {
      loading.value = false;
    }
  };

  return { items, loading, load };
};
